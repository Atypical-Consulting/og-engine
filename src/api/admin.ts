import type { Context } from 'hono';
import { Hono } from 'hono';
import Stripe from 'stripe';
import { configuredPriceId, PAID_PLAN_SPECS, PAID_PLANS } from '../billing/prices';
import {
  countErrors,
  ERROR_LOG_MAX_ROWS,
  getFunnelStats,
  listErrors,
  purgeExpiredMagicLinks,
  purgeExpiredSessions,
  resetFreeQuotas,
} from '../db';
import { resolvePaymentLink } from '../utils/checkout-link';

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
 * Whether the Payment Link a buyer is actually sent to charges the Price this
 * app will provision from.
 *
 * `PriceCheck` above answers "is `STRIPE_PRICE_<PLAN>` a real, correctly-priced
 * Price?". That is a different fact from "does the link on the pricing page
 * charge *that* Price?", and only the second one rules out ATY-40: the buyer is
 * charged, `checkout.session.completed` arrives with a price id
 * `getPlanFromPriceId()` does not recognise, the webhook takes its `break`,
 * answers 200, and nobody is provisioned and nobody retries.
 *
 * Two Prices at the same amount in the same currency are indistinguishable from
 * the pricing page and fatal to the webhook, so the comparison has to be on the
 * Price id — which means it has to run here, next to the Stripe key, and not in
 * a CI job holding a credential it should not hold.
 *
 * Deliberately carries no Price id. The caller is a world-readable Actions log
 * (`.github/workflows/stripe-price-probe.yml`); booleans and the already-public
 * `buy.stripe.com` URL are the whole answer, so nothing else is offered.
 */
type PaymentLinkCheck = {
  plan: string;
  /** Where `GET /upgrade/:plan` sends a buyer. Published in pricing.mdx; public by design. */
  checkoutUrl: string | null;
  /** A Payment Link on this Stripe account serves `checkoutUrl`. */
  paymentLinkFound: boolean;
  /** That link is live. `false` means a buyer lands on Stripe's "no longer available" page. */
  linkActive: boolean | null;
  /** Every line item on that link is `STRIPE_PRICE_<PLAN>`. `false` is the ATY-40 failure mode. */
  linkedPriceMatchesConfigured: boolean | null;
  lineItemCount: number | null;
  /** Never contains the substring `price_`: see the type doc above. */
  status: 'ok' | 'no_checkout_url' | 'link_not_found' | 'link_inactive' | 'env_var_unset' | 'wrong_price' | 'error';
  problems: string[];
};

/**
 * Compares two checkout URLs the way Stripe serves them.
 *
 * Query and fragment are dropped on purpose: `withAccountIdentity` appends
 * `client_reference_id` and `prefilled_email` to the same link, and a link that
 * differs only by those is the same link.
 */
function sameCheckoutUrl(a: string, b: string): boolean {
  const normalise = (value: string) => {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
      return value.trim().replace(/\/+$/, '');
    }
  };
  return normalise(a) === normalise(b);
}

/** Per-tier linkage plus how much of the account was searched, so "not found" is never a guess. */
type PaymentLinkReport = {
  ok: boolean;
  /** How many Payment Links were examined. */
  searchedLinks: number;
  /** The account has more links than one page; a `link_not_found` here is inconclusive. */
  truncated: boolean;
  checks: PaymentLinkCheck[];
};

/** A `PaymentLinkCheck` with nothing known yet beyond the URL we would send a buyer to. */
function unresolvedLinkCheck(plan: string, checkoutUrl: string | null): Omit<PaymentLinkCheck, 'status' | 'problems'> {
  return {
    plan,
    checkoutUrl,
    paymentLinkFound: false,
    linkActive: null,
    linkedPriceMatchesConfigured: null,
    lineItemCount: null,
  };
}

/** The error's code/type only — Stripe's auth errors quote the key back. */
function stripeFailureCode(err: unknown): string {
  const stripeErr = err instanceof Stripe.errors.StripeError ? err : null;
  return stripeErr ? (stripeErr.code ?? stripeErr.type) : 'request failed';
}

async function checkPaymentLinkPriceLinkage(stripe: Stripe): Promise<PaymentLinkReport> {
  // One page is enough for this account and bounds the call count; `has_more`
  // is reported rather than paged through, so a "not found" that might be on
  // page two is never presented as a finding.
  let links: Stripe.PaymentLink[];
  let truncated: boolean;
  try {
    const page = await stripe.paymentLinks.list({ limit: 100 });
    links = page.data;
    truncated = page.has_more;
  } catch (err) {
    const code = stripeFailureCode(err);
    return {
      ok: false,
      searchedLinks: 0,
      truncated: false,
      checks: PAID_PLANS.map((plan) => ({
        ...unresolvedLinkCheck(plan, resolvePaymentLink(plan)),
        status: 'error' as const,
        problems: [`Could not list Payment Links (${code}), so the linkage is unproven, not broken.`],
      })),
    };
  }

  const checks: PaymentLinkCheck[] = [];
  for (const plan of PAID_PLANS) {
    const spec = PAID_PLAN_SPECS[plan];
    const checkoutUrl = resolvePaymentLink(plan);

    if (!checkoutUrl) {
      checks.push({
        ...unresolvedLinkCheck(plan, null),
        status: 'no_checkout_url',
        problems: [`GET /upgrade/${plan} has no Payment Link, so no ${plan} purchase can be started at all.`],
      });
      continue;
    }

    const link = links.find((candidate) => sameCheckoutUrl(candidate.url, checkoutUrl));
    if (!link) {
      checks.push({
        ...unresolvedLinkCheck(plan, checkoutUrl),
        status: 'link_not_found',
        problems: [
          truncated
            ? 'No Payment Link among the first 100 on this account serves this URL, and the account has more — inconclusive.'
            : 'No Payment Link on this account serves this URL, so a buyer sent here cannot pay.',
        ],
      });
      continue;
    }

    let lineItemCount: number;
    let linkedPriceIds: (string | null)[];
    try {
      const items = await stripe.paymentLinks.listLineItems(link.id, { limit: 20 });
      lineItemCount = items.data.length;
      linkedPriceIds = items.data.map((item) => item.price?.id ?? null);
    } catch (err) {
      checks.push({
        ...unresolvedLinkCheck(plan, checkoutUrl),
        paymentLinkFound: true,
        linkActive: link.active,
        status: 'error',
        problems: [`Could not read this link's line items (${stripeFailureCode(err)}), so the linkage is unproven.`],
      });
      continue;
    }

    const configured = configuredPriceId(plan);
    // `every` on an empty list is vacuously true, so the count is checked too:
    // a link with no line items charges nothing our webhook could map.
    const matches =
      configured !== null && lineItemCount > 0 && linkedPriceIds.every((priceId) => priceId === configured);

    const problems: string[] = [];
    if (!link.active) problems.push('The Payment Link is deactivated in Stripe; a buyer sent here cannot pay.');
    if (configured === null) {
      problems.push(`${spec.envVar} is not set, so whatever this link charges cannot be provisioned.`);
    } else if (!matches) {
      problems.push(
        `This link does not charge ${spec.envVar}; a completed checkout here maps to no plan, ` +
          'so the card is charged and nothing is provisioned (ATY-40).',
      );
    }

    checks.push({
      plan,
      checkoutUrl,
      paymentLinkFound: true,
      linkActive: link.active,
      linkedPriceMatchesConfigured: configured === null ? null : matches,
      lineItemCount,
      status:
        problems.length === 0
          ? 'ok'
          : !link.active
            ? 'link_inactive'
            : configured === null
              ? 'env_var_unset'
              : 'wrong_price',
      problems,
    });
  }

  return { ok: checks.every((check) => check.status === 'ok'), searchedLinks: links.length, truncated, checks };
}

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

  const paymentLinks = await checkPaymentLinkPriceLinkage(stripe);

  // `ok` and the HTTP status stay the Price-config verdict alone, deliberately.
  // They are the contract the existing caller reads, and widening them would
  // make a Payment Link finding look like "the Price config is unproven" to a
  // job that cannot tell the two apart. The linkage verdict rides in
  // `paymentLinks.ok`, which that caller now reads separately.
  const ok = checks.every((check) => check.status === 'ok');
  return c.json(
    {
      ok,
      checks,
      paymentLinks,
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
