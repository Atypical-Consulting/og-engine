import type { Context } from 'hono';
import { Hono } from 'hono';
import Stripe from 'stripe';
import { configuredPriceId, PAID_PLAN_SPECS, PAID_PLANS } from '../billing/prices';
import {
  countErrors,
  countOrphanedStripeEvents,
  ERROR_LOG_MAX_ROWS,
  getFunnelStats,
  listErrors,
  listOrphanedStripeEvents,
  purgeExpiredMagicLinks,
  purgeExpiredSessions,
  resetFreeQuotas,
} from '../db';

export const adminRoute = new Hono();

/**
 * Bearer gate for an admin route, scoped to the credentials that route accepts.
 *
 * Each route names its own env vars so holding one admin token never carries the
 * authority of another: `/admin/stats` is read-only and takes a stats-only token,
 * while `/admin/reset-free-quotas` mutates quotas and purges sessions and takes the
 * cron secret alone.
 *
 * Returns `null` when the caller is authorised, otherwise the response to send.
 */
function requireAdminBearer(c: Context, acceptedEnvVars: string[]): Response | null {
  // An unset or empty-string env var must never authenticate a caller.
  const accepted = acceptedEnvVars.map((name) => process.env[name]).filter((value) => !!value);
  if (accepted.length === 0) {
    return c.json({ error: 'server_error', message: 'Admin cron secret not configured.' }, 500);
  }

  const auth = c.req.header('Authorization');
  const presented = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!presented || !accepted.includes(presented)) {
    return c.json({ error: 'unauthorized', message: 'Invalid admin secret.' }, 401);
  }

  return null;
}

/**
 * Logs a loud startup error when the monthly quota cron cannot authenticate.
 *
 * `requireAdminBearer` answers `500` for an unset `ADMIN_CRON_SECRET`, which is
 * indistinguishable from any other server error to the GitHub Action calling it
 * — and that is exactly how six consecutive monthly resets failed in 2026
 * without anyone learning why (ATY-271). The secret's absence is knowable at
 * boot, so say so at boot, in the same shape as `reportStripePriceConfig`.
 *
 * A warning rather than a hard exit, for the same reason: refusing to boot would
 * turn a cron misconfiguration into a total outage of the render API.
 *
 * Returns true when the secret is missing, so callers can assert on it.
 */
export function reportAdminCronConfig(): boolean {
  if (process.env.ADMIN_CRON_SECRET?.trim()) return false;
  console.error(
    '[admin] ADMIN_CRON_SECRET is not set — POST /admin/reset-free-quotas will answer 500 to every ' +
      'caller, so the monthly reset-free-quotas.yml run fails and expired sessions and magic links ' +
      'are never purged. Set it: fly secrets set ADMIN_CRON_SECRET=... (it must match the ' +
      'repository Actions secret of the same name).',
  );
  return true;
}

adminRoute.post('/admin/reset-free-quotas', async (c) => {
  // Destructive: resets every free user's quota and logs out every active session.
  // The stats token must not reach this route.
  const denied = requireAdminBearer(c, ['ADMIN_CRON_SECRET']);
  if (denied) return denied;

  const reset = resetFreeQuotas();
  const sessionsPurged = purgeExpiredSessions();
  const magicLinksPurged = purgeExpiredMagicLinks();

  return c.json({
    reset,
    sessionsPurged,
    magicLinksPurged,
    timestamp: new Date().toISOString(),
  });
});

// Read-only funnel counters: signups, activation, plan mix, time to first value,
// plus the plan x output-format breakdown and its attribution cross-check.
adminRoute.get('/admin/stats', async (c) => {
  // Accepts the cron secret too, so the existing caller keeps working while
  // ADMIN_STATS_TOKEN is rolled out.
  const denied = requireAdminBearer(c, ['ADMIN_STATS_TOKEN', 'ADMIN_CRON_SECRET']);
  if (denied) return denied;

  return c.json(getFunnelStats());
});

type PriceCheck = {
  plan: string;
  envVar: string;
  /** The configured id. A Stripe Price id is not a secret — printing it is the point. */
  priceId: string | null;
  status: 'ok' | 'not_configured' | 'not_found' | 'mismatch' | 'error';
  problems: string[];
  stripe: { active: boolean; recurring: boolean; unitAmount: number | null; currency: string | null } | null;
};

/**
 * Resolves each configured `STRIPE_PRICE_*` against Stripe and reports whether
 * it is a real, active, recurring Price at the amount the tier is sold for.
 *
 * This is the check nobody could run during the ATY-29 audit without handing
 * out a credential. It needs only the live secret key already on the box, and
 * it discloses no secret: the response contains Price ids and amounts, never
 * the key. It covers Scale, which has no Payment Link and therefore cannot be
 * verified from the pricing page at all.
 */
adminRoute.get('/admin/stripe-price-check', async (c) => {
  // Read-only, but it lists live Price ids: same credential as the cron.
  const denied = requireAdminBearer(c, ['ADMIN_CRON_SECRET']);
  if (denied) return denied;

  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeSecretKey) {
    return c.json({ error: 'server_error', message: 'Stripe is not configured.' }, 500);
  }
  const stripe = new Stripe(stripeSecretKey);

  const checks: PriceCheck[] = [];
  for (const plan of PAID_PLANS) {
    const spec = PAID_PLAN_SPECS[plan];
    const priceId = configuredPriceId(plan);

    if (!priceId) {
      checks.push({
        plan,
        envVar: spec.envVar,
        priceId: null,
        status: 'not_configured',
        problems: [`${spec.envVar} is not set, so no checkout for this tier can ever be provisioned.`],
        stripe: null,
      });
      continue;
    }

    try {
      const price = await stripe.prices.retrieve(priceId);
      const problems: string[] = [];
      if (!price.active) problems.push('Price is archived in Stripe.');
      if (price.type !== 'recurring') problems.push(`Price is ${price.type}, not recurring.`);
      if (price.unit_amount !== spec.unitAmount) {
        problems.push(`Price is ${price.unit_amount} minor units, expected ${spec.unitAmount}.`);
      }
      if (price.currency !== spec.currency) {
        problems.push(`Price is in ${price.currency}, expected ${spec.currency}.`);
      }

      checks.push({
        plan,
        envVar: spec.envVar,
        priceId,
        status: problems.length === 0 ? 'ok' : 'mismatch',
        problems,
        stripe: {
          active: price.active,
          recurring: price.type === 'recurring',
          unitAmount: price.unit_amount,
          currency: price.currency,
        },
      });
    } catch (err) {
      // Stripe returns 404 `resource_missing` for an id that does not exist on
      // this account — the drift we are actually hunting. Anything else (auth,
      // network) is reported separately so a bad key is not read as bad config.
      //
      // Only the error's type/code is echoed, never its message: Stripe's
      // authentication error quotes the key back (partially masked, but the
      // last four characters are real) and this response does not need it.
      const stripeErr = err instanceof Stripe.errors.StripeError ? err : null;
      const missing = stripeErr?.code === 'resource_missing';
      checks.push({
        plan,
        envVar: spec.envVar,
        priceId,
        status: missing ? 'not_found' : 'error',
        problems: [
          missing
            ? 'Stripe has no Price with this id on this account.'
            : `Could not resolve this Price (${stripeErr ? (stripeErr.code ?? stripeErr.type) : 'request failed'}).`,
        ],
        stripe: null,
      });
    }
  }

  const ok = checks.every((check) => check.status === 'ok');
  return c.json(
    {
      ok,
      checks,
      timestamp: new Date().toISOString(),
    },
    ok ? 200 : 503,
  );
});

// Read-only tail of unhandled exceptions (ATY-128).
//
// Authed by ERROR_LOG_TOKEN rather than ADMIN_CRON_SECRET on purpose: the point
// of this endpoint is to be reachable while ADMIN_CRON_SECRET is still
// unresolved (ATY-90 / ATY-15), and the blast radius of the two tokens differs.
adminRoute.get('/admin/errors', async (c) => {
  const errorLogToken = process.env.ERROR_LOG_TOKEN;
  if (!errorLogToken) {
    return c.json({ error: 'server_error', message: 'Error log token not configured.' }, 500);
  }

  const auth = c.req.header('Authorization');
  if (!auth?.startsWith('Bearer ') || auth.slice(7) !== errorLogToken) {
    return c.json({ error: 'unauthorized', message: 'Invalid error log token.' }, 401);
  }

  const requested = Number(c.req.query('limit') ?? 20);
  const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), ERROR_LOG_MAX_ROWS) : 20;

  return c.json({
    limit,
    stored: countErrors(),
    max_stored: ERROR_LOG_MAX_ROWS,
    errors: listErrors(limit),
    generated_at: new Date().toISOString(),
  });
});

/**
 * Read-only tail of paid Stripe events that provisioned nobody (ATY-30).
 *
 * A persisted orphan with no read path is a log line with extra steps, so this
 * is the half that makes the row actionable: each entry carries the ids needed
 * to replay provisioning against Stripe and the reason naming which branch of
 * `src/api/webhooks.ts` dropped it.
 *
 * Gated on `ERROR_LOG_TOKEN` rather than `ADMIN_CRON_SECRET` on purpose, same
 * as `/admin/errors` above: this is the same class of read — diagnostic, no
 * mutation, no customer email in the payload — and it has to be reachable while
 * ADMIN_CRON_SECRET is still unresolved (ATY-90 / ATY-15), which is exactly the
 * window in which an unprovisioned paying customer would be discovered.
 */
adminRoute.get('/admin/orphaned-events', async (c) => {
  const errorLogToken = process.env.ERROR_LOG_TOKEN;
  if (!errorLogToken) {
    return c.json({ error: 'server_error', message: 'Error log token not configured.' }, 500);
  }

  const auth = c.req.header('Authorization');
  if (!auth?.startsWith('Bearer ') || auth.slice(7) !== errorLogToken) {
    return c.json({ error: 'unauthorized', message: 'Invalid error log token.' }, 401);
  }

  const requested = Number(c.req.query('limit') ?? 20);
  const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 200) : 20;

  return c.json({
    limit,
    stored: countOrphanedStripeEvents(),
    events: listOrphanedStripeEvents(limit),
    generated_at: new Date().toISOString(),
  });
});
