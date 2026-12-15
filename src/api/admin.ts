import { Hono } from 'hono';
import Stripe from 'stripe';
import { configuredPriceId, PAID_PLAN_SPECS, PAID_PLANS, type PaidPlan } from '../billing/prices';
import {
  countErrors,
  ERROR_LOG_MAX_ROWS,
  getFunnelStats,
  listErrors,
  purgeExpiredMagicLinks,
  purgeExpiredSessions,
  resetFreeQuotas,
} from '../db';
import { requireAdminBearer } from '../middleware/admin-auth';
import { PAYMENT_LINK_ENV_KEYS } from '../utils/checkout-link';

export const adminRoute = new Hono();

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

/** Narrows a path segment to a tier we sell. */
function isPaidPlan(value: string): value is PaidPlan {
  return (PAID_PLANS as readonly string[]).includes(value);
}

/**
 * The line items of a Payment Link, whether or not the list call expanded them.
 *
 * `paymentLinks.list` only returns `line_items` when asked to expand them, and
 * Stripe silently drops the expansion once a page is large enough. Falling back
 * to the per-link call matters: an unexpanded link is a link we cannot match,
 * and an unmatched link is a *second* Payment Link for a price that already has
 * one.
 */
async function paymentLinkPriceIds(stripe: Stripe, link: Stripe.PaymentLink): Promise<string[]> {
  const expanded = link.line_items?.data;
  const items = expanded ?? (await stripe.paymentLinks.listLineItems(link.id, { limit: 10 })).data;
  return items.map((item) => item.price?.id).filter((id): id is string => !!id);
}

/**
 * `POST /admin/payment-links/:plan` — creates the Payment Link for a tier
 * against the Price id that tier is already configured to provision.
 *
 * Both halves of the money path already existed for Scale and neither one
 * reached the other: `STRIPE_PRICE_SCALE` names a live €99 Price that
 * `getPlanFromPriceId` maps to the `scale` entitlement, and no URL anywhere
 * pointed at it, so `GET /upgrade/scale` bounced every buyer to `/pricing/`
 * (ATY-400). The missing artifact was one Payment Link.
 *
 * Creating it by hand in the dashboard has exactly one way to go wrong, and it
 * is the expensive one: Stripe's flow offers to make a *new* price inline, and a
 * second €99/mo price charges the card and maps to no plan — the "charged card
 * and no account" failure `src/billing/prices.ts` was written to prevent. This
 * route cannot make that mistake. It reads `configuredPriceId(plan)` and sends
 * that id; there is no field through which a different price could arrive.
 *
 * Idempotent in the way that matters. Stripe has no unique constraint on
 * Payment Links, so a retry would happily make a second one and leave two live
 * URLs for the same tier. The route therefore looks for an existing active link
 * on the same price first and returns it with `created: false`; the
 * `Idempotency-Key` on the create call only covers Stripe's own 24h retry
 * window, which is the narrower problem.
 *
 * Deliberately *not* a deploy: the response hands back the URL and the env var
 * to put it in. Charging stays one reversible config value
 * (`STRIPE_PAYMENT_LINK_SCALE`), so turning a tier off is `fly secrets unset`
 * rather than a rollback.
 */
adminRoute.post('/admin/payment-links/:plan', async (c) => {
  // Mutates live Stripe. Same credential as the other write route here.
  const denied = requireAdminBearer(c, ['ADMIN_CRON_SECRET']);
  if (denied) return denied;

  const plan = c.req.param('plan').toLowerCase();
  if (!isPaidPlan(plan)) {
    return c.json({ error: 'unknown_plan', message: `No paid tier named "${plan}".` }, 400);
  }

  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeSecretKey) {
    return c.json({ error: 'server_error', message: 'Stripe is not configured.' }, 500);
  }

  const spec = PAID_PLAN_SPECS[plan];
  const priceId = configuredPriceId(plan);
  if (!priceId) {
    // Refusing here is the whole point: creating a link without a configured
    // price id is how you end up charging for an entitlement nothing grants.
    return c.json(
      {
        error: 'price_not_configured',
        message: `${spec.envVar} is not set, so there is no Price to point a Payment Link at.`,
      },
      409,
    );
  }

  const stripe = new Stripe(stripeSecretKey);

  try {
    const existing = await stripe.paymentLinks.list({ active: true, limit: 100, expand: ['data.line_items'] });
    for (const link of existing.data) {
      const priceIds = await paymentLinkPriceIds(stripe, link);
      if (priceIds.includes(priceId)) {
        return c.json({
          plan,
          priceId,
          envVar: PAYMENT_LINK_ENV_KEYS[plan],
          paymentLinkId: link.id,
          url: link.url,
          created: false,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const link = await stripe.paymentLinks.create(
      { line_items: [{ price: priceId, quantity: 1 }] },
      // Scoped to the price, not just the plan: repointing a tier at a new
      // Price must be allowed to create a new link.
      { idempotencyKey: `og-engine:payment-link:${plan}:${priceId}` },
    );

    return c.json(
      {
        plan,
        priceId,
        envVar: PAYMENT_LINK_ENV_KEYS[plan],
        paymentLinkId: link.id,
        url: link.url,
        created: true,
        timestamp: new Date().toISOString(),
      },
      201,
    );
  } catch (err) {
    // Same disclosure rule as the price check above: echo Stripe's code or
    // type, never its message — the authentication error quotes the key back.
    const stripeErr = err instanceof Stripe.errors.StripeError ? err : null;
    console.error(
      `[admin] could not create the ${plan} Payment Link for price ${priceId} ` +
        `(${stripeErr ? (stripeErr.code ?? stripeErr.type) : 'request failed'}).`,
    );
    return c.json(
      {
        error: 'stripe_error',
        message: `Stripe refused the request (${stripeErr ? (stripeErr.code ?? stripeErr.type) : 'request failed'}).`,
      },
      502,
    );
  }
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
