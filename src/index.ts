import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { cors } from 'hono/cors';
import { adminRoute, reportAdminCronConfig } from './api/admin';
import { analyticsRoute } from './api/analytics';
import { batchRoute } from './api/batch';
import { billingRoute } from './api/billing';
import { checkoutClaimRedemption } from './api/checkout-claim';
import { healthRoute } from './api/health';
import { registerRoute } from './api/register';
import { renderRoute } from './api/render';
import { renderFromUrlRoute } from './api/render-from-url';
import { templatesRoute } from './api/templates';
import { triggersRoute } from './api/triggers';
import { upgradeRoute } from './api/upgrade';
import { usageRoute } from './api/usage';
import { validateRoute } from './api/validate';
import { webhooksRoute } from './api/webhooks';
import { warnIfBaseUrlUnset } from './auth/base-url';
import { csrfMiddleware, sessionMiddleware } from './auth/middleware';
import { authRoutes } from './auth/routes';
import { reportStripePriceConfig } from './billing/prices';
import { dashboardRoutes } from './dashboard/routes';
import { registerFonts } from './engine/fonts';
import { pageViewTracking } from './middleware/analytics';
import { authMiddleware, optionalAuthMiddleware, planGate, quotaGate, usageTracking } from './middleware/auth';
import { errorHandler } from './middleware/error-handler';
import { rateLimit } from './middleware/rate-limit';
import { permanentRedirects } from './middleware/redirects';
import { openapiRoutes } from './openapi/swagger';

const app = new Hono();

// CORS — allow playground and external clients
app.use(
  '*',
  cors({
    origin: '*',
    allowHeaders: ['Content-Type', 'Authorization'],
    exposeHeaders: [
      'X-Render-Time-Ms',
      'X-Title-Lines',
      'X-Desc-Lines',
      'X-Layout-Overflow',
      'X-Batch-Count',
      'X-Cache',
      'X-Source-URL',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
  }),
);

// Rate limiting on render endpoints. These four deliberately share the
// 'public' bucket: the documented quota is one 100/minute budget per IP across
// the public render+validate surface, not 100 per route.
app.use('/render', rateLimit({ namespace: 'public' }));
app.use('/render/batch', rateLimit({ namespace: 'public' }));
app.use('/render/from-url', rateLimit({ namespace: 'public' }));
app.use('/validate', rateLimit({ namespace: 'public' }));

// Rate limiting on the unauthenticated auth endpoints. Keyed per IP — on a
// proxy-attested header in production, falling back to x-forwarded-for /
// x-real-ip only outside it (see src/middleware/client-ip.ts) — and
// deliberately loose at 20/hour: signups can share a corporate NAT, so this
// bounds abuse without throttling the activation path. /auth/send-link needs
// it too — its own limit is per-email (3 per 10 min, src/auth/magic-link.ts)
// and so does not bound an attacker walking a list of addresses.
//
// The 'auth' namespace keeps these two on one shared 20/hour signup budget and
// — the point of ATY-220 — keeps them out of the 'public' bucket. Sharing a
// bucket across different windows let one free /validate call re-window the
// hour-long auth cap down to 60 seconds.
//
// Both halves are load-bearing and neither substitutes for the other: the
// attested key decides *whose* bucket this is, the namespace decides *which*
// bucket. Drop the namespace and a /validate call re-windows the signup cap;
// drop the attestation and the caller picks a fresh bucket per request. See
// tests/middleware/rate-limit.test.ts, 'attested key and namespace together'.
app.use('/auth/register', rateLimit({ windowMs: 3_600_000, max: 20, namespace: 'auth' }));
app.use('/auth/send-link', rateLimit({ windowMs: 3_600_000, max: 20, namespace: 'auth' }));

// Auth middleware — conditionally applied based on AUTH_ENABLED env var
// This allows running without a database in development
const authEnabled = process.env.AUTH_ENABLED !== 'false';

if (authEnabled) {
  // Metered endpoints — require API key, enforce quota, track usage.
  // quotaGate() is deliberately explicit here rather than folded into
  // authMiddleware(): it belongs to routes that *consume* renders, not to
  // authentication (ATY-298). Adding a new render endpoint means adding both.
  app.use('/render', authMiddleware(), quotaGate(), usageTracking('/render'));
  app.use('/render/batch', authMiddleware(), quotaGate(), planGate('batch'), usageTracking('/render/batch'));
  app.use('/render/from-url', authMiddleware(), quotaGate(), usageTracking('/render/from-url'));

  // Optional auth for /validate (per DECISIONS.md Decision 3)
  app.use('/validate', optionalAuthMiddleware());

  // Usage endpoint — requires auth, and NO quota gate. GET /usage is the only
  // way to read your remaining quota (no response header reports it), so it has
  // to answer when you are at quota — that is the moment it matters (ATY-298).
  // Do not add quotaGate() here — tests/middleware/quota-gate-mounts.test.ts
  // reads this file and fails if you do.
  app.use('/usage', authMiddleware());

  // Custom templates — both authMiddleware() and planGate('custom_templates')
  // are applied per-route in src/api/templates.ts, in that order. Neither may
  // move back up here: a path-wide `app.use('/templates/*')` would shadow the
  // /templates/gallery/ docs page, and a path-wide planGate runs *before* the
  // per-route auth, so it reads no user and gates nothing (ATY-252).
  // No quotaGate() on either mount: template CRUD renders nothing (ATY-298).

  // Webhook triggers — requires auth. Creating, listing and deleting a trigger
  // consumes no renders, so those are not quota-gated. Firing one does: it runs
  // a real renderCard(), so /triggers/:id/fire keeps the gate (ATY-298).
  app.use('/triggers', authMiddleware());
  app.use('/triggers/*', authMiddleware());
  app.use('/triggers/:id/fire', quotaGate());

  // Billing portal — requires auth, and NO quota gate: this is the Stripe
  // portal link, i.e. the upgrade path a user at quota is being sent to.
  app.use('/billing/*', authMiddleware());
}

// ─── Static files (htmx, dashboard CSS) ─────────────────────
const STATIC_DIR = join(import.meta.dir, 'static');
const MIME_TYPES: Record<string, string> = {
  js: 'application/javascript',
  css: 'text/css',
  png: 'image/png',
  svg: 'image/svg+xml',
  json: 'application/json',
};

app.get('/static/:file', (c) => {
  const file = c.req.param('file');
  const filePath = join(STATIC_DIR, file);
  if (!existsSync(filePath)) {
    return c.json({ error: 'not_found', message: 'Static file not found' }, 404);
  }
  const ext = file.split('.').pop() ?? '';
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const content = readFileSync(filePath);
  c.header('Content-Type', contentType);
  c.header('Cache-Control', 'public, immutable, max-age=31536000');
  return c.body(content);
});

// ─── Dashboard (session-protected) ──────────────────────────
app.use('/dashboard', sessionMiddleware());
app.use('/dashboard', csrfMiddleware());
app.use('/dashboard/*', sessionMiddleware());
app.use('/dashboard/*', csrfMiddleware());
app.route('/', dashboardRoutes);

// ─── OpenAPI / Swagger ──────────────────────────────────────
app.route('/', openapiRoutes);

// ─── Public routes ───────────────────────────────────────────
app.route('/', authRoutes);
app.route('/', healthRoute);
app.route('/', registerRoute);
app.route('/', webhooksRoute);
app.route('/', adminRoute);
app.route('/', analyticsRoute);
// Must stay above the `serveStatic('*')` mount below: /upgrade/:plan is the
// identity-carrying hop behind every purchase CTA on the static docs site.
app.route('/', upgradeRoute);

// The other half of that hop (ATY-562). /checkout-success/ is a static Astro
// page served by the serveStatic('*') mount below, and where a Stripe Payment
// Link returns the buyer is Dashboard configuration we cannot change from here
// — so redemption has to happen on the URL Stripe already uses. Registering
// above the static mount gives this first refusal on that URL; it `next()`s
// through to the page itself whenever there is no claim to spend, which is
// every request except an anonymous buyer's first return from Stripe.
// Both spellings: Astro builds the trailing-slash form, and a buyer may arrive
// at either.
app.use('/checkout-success', checkoutClaimRedemption());
app.use('/checkout-success/', checkoutClaimRedemption());

// ─── API routes ──────────────────────────────────────────────
app.route('/', validateRoute);
app.route('/', renderRoute);
app.route('/', renderFromUrlRoute);
app.route('/', batchRoute);
app.route('/', usageRoute);
app.route('/', templatesRoute);
app.route('/', triggersRoute);
app.route('/', billingRoute);

// ─── Static docs site (Astro build output) ─────────────────
const DOCS_DIR = join(import.meta.dir, '..', 'docs-dist');

// Retired docs URLs answer a real 301 here, above both the tracker and the
// static handler — Astro's own `redirects` only emits a 200 meta-refresh stub,
// and that stub is a file inside ./docs-dist.
app.use('*', permanentRedirects());

// Page-view tracking sits here on purpose: every API route above has already
// claimed its requests, so this only ever wraps the docs handler. It records
// successful HTML GETs only. ANALYTICS_ENABLED=false turns it off.
app.use('*', pageViewTracking());

app.use(
  '*',
  serveStatic({
    root: './docs-dist',
    onFound: (_path, c) => {
      if (_path.includes('/_astro/')) {
        c.header('Cache-Control', 'public, immutable, max-age=31536000');
      } else {
        c.header('Cache-Control', 'public, max-age=3600');
      }
    },
  }),
);

// 404 fallback — serve docs 404 page for browsers, JSON for API clients
app.notFound(async (c) => {
  const accepts = c.req.header('Accept') ?? '';
  if (accepts.includes('text/html')) {
    const notFoundPage = Bun.file(join(DOCS_DIR, '404.html'));
    if (await notFoundPage.exists()) {
      return c.html(await notFoundPage.text(), 404);
    }
  }
  return c.json(
    {
      error: 'not_found',
      message: `No route matches ${c.req.method} ${c.req.path}`,
      docs: 'https://og-engine.com/api-reference/overview',
    },
    404,
  );
});

// Global error handler — persists to error_log and returns a correlation id.
app.onError(errorHandler);

// Start
const PORT = Number(process.env.PORT ?? 3000);
const FONTS_DIR = join(import.meta.dir, '..', 'fonts');

async function start() {
  await registerFonts(FONTS_DIR);
  reportStripePriceConfig();
  reportAdminCronConfig();
  warnIfBaseUrlUnset();
  console.log(`OG Engine listening on http://localhost:${PORT}`);
  if (authEnabled) {
    console.log('Auth: enabled (set AUTH_ENABLED=false to disable)');
  } else {
    console.log('Auth: disabled (development mode)');
  }
}

start();

export { app };

export default {
  port: PORT,
  fetch: app.fetch,
};
