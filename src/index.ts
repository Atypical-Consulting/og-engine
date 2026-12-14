import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { cors } from 'hono/cors';
import { adminRoute } from './api/admin';
import { analyticsRoute } from './api/analytics';
import { batchRoute } from './api/batch';
import { billingRoute } from './api/billing';
import { healthRoute } from './api/health';
import { registerRoute } from './api/register';
import { renderRoute } from './api/render';
import { renderFromUrlRoute } from './api/render-from-url';
import { signupRoute } from './api/signup';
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
import { authMiddleware, optionalAuthMiddleware, planGate, usageTracking } from './middleware/auth';
import { errorHandler } from './middleware/error-handler';
import { rateLimit } from './middleware/rate-limit';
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
      // Not CORS-safelisted, so a browser client cannot read the 429's reset
      // without this — the other three are already exposed for the same reason.
      'Retry-After',
    ],
  }),
);

// Rate limiting. Counters are keyed on `${routeKey}:${ip}`, so routeKey — not
// the path the middleware is mounted on — is what decides who shares an
// allowance. Registrations passing the same key share one counter on purpose;
// different keys cannot starve each other.
//
// The render family shares 'render': it is one expensive resource behind four
// URLs, and sharing is the behaviour these four have always had.
app.use('/render', rateLimit({ routeKey: 'render' }));
app.use('/render/batch', rateLimit({ routeKey: 'render' }));
app.use('/render/from-url', rateLimit({ routeKey: 'render' }));
app.use('/validate', rateLimit({ routeKey: 'render' }));

// Rate limiting on the unauthenticated auth endpoints. Keyed per IP (the
// middleware reads x-forwarded-for / x-real-ip), deliberately loose at 20/hour:
// signups can share a corporate NAT, so this bounds abuse without throttling
// the activation path. /auth/send-link needs it too — its own limit is
// per-email (3 per 10 min, src/auth/magic-link.ts) and so does not bound an
// attacker walking a list of addresses.
//
// Each gets its own key, which is what #69 asked for: 20/hour *each*, not 20
// shared between the two of them and every render.
app.use('/auth/register', rateLimit({ windowMs: 3_600_000, max: 20, routeKey: 'auth-register' }));
app.use('/auth/send-link', rateLimit({ windowMs: 3_600_000, max: 20, routeKey: 'auth-send-link' }));

// POST /signup carries the same 20/hour/IP, but its registration lives in
// src/api/signup.ts: a path-wide mount here would also count GET page views,
// and its 429 renders the signup page rather than the JSON error body.

// Auth middleware — conditionally applied based on AUTH_ENABLED env var
// This allows running without a database in development
const authEnabled = process.env.AUTH_ENABLED !== 'false';

if (authEnabled) {
  // Protected endpoints — require API key + track usage
  app.use('/render', authMiddleware(), usageTracking('/render'));
  app.use('/render/batch', authMiddleware(), planGate('batch'), usageTracking('/render/batch'));
  app.use('/render/from-url', authMiddleware(), usageTracking('/render/from-url'));

  // Optional auth for /validate (per DECISIONS.md Decision 3)
  app.use('/validate', optionalAuthMiddleware());

  // Usage endpoint — requires auth
  app.use('/usage', authMiddleware());

  // Custom templates — auth is applied per-route in src/api/templates.ts
  // so it doesn't shadow the /templates/gallery/ docs page. planGate stays
  // path-wide: it no-ops when no apiKey is set in context, so docs requests
  // fall through to the static handler.
  app.use('/templates', planGate('custom_templates'));
  app.use('/templates/*', planGate('custom_templates'));

  // Webhook triggers — requires auth
  app.use('/triggers', authMiddleware());
  app.use('/triggers/*', authMiddleware());

  // Billing portal — requires auth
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
// Must stay ahead of the docs-site static handler below, which would otherwise
// swallow /signup into the Astro 404 page.
app.route('/', signupRoute);
app.route('/', webhooksRoute);
app.route('/', adminRoute);
app.route('/', analyticsRoute);
// Must stay above the `serveStatic('*')` mount below: /upgrade/:plan is the
// identity-carrying hop behind every purchase CTA on the static docs site.
app.route('/', upgradeRoute);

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
