import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import Stripe from 'stripe';
import { configuredPriceId, PAID_PLAN_SPECS, PAID_PLANS, type PaidPlan } from '../billing/prices';
import {
  countErrors,
  countOrphanedStripeEvents,
  ERROR_LOG_MAX_ROWS,
  getFunnelStats,
  getTemplateUsage,
  listErrors,
  listOrphanedStripeEvents,
  logError,
  purgeExpiredCheckoutClaims,
  purgeExpiredMagicLinks,
  purgeExpiredSessions,
  resetFreeQuotas,
} from '../db';
import { requireAdminBearer } from '../middleware/admin-auth';
import { PAYMENT_LINK_ENV_KEYS, resolvePaymentLink } from '../utils/checkout-link';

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
  // Checkout claims are the same kind of row as a magic link — a short-lived,
  // single-use credential — so they are swept by the same job (ATY-562). An
  // unswept table would hold spent token hashes indefinitely for no purpose.
  const checkoutClaimsPurged = purgeExpiredCheckoutClaims();

  return c.json({
    reset,
    sessionsPurged,
    magicLinksPurged,
    checkoutClaimsPurged,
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

/** Widest window the template aggregate will scan, to keep one query bounded. */
const TEMPLATE_USAGE_MAX_DAYS = 365;

// Read-only per-template render share across every key (ATY-233).
//
// `render_history.template` has been populated since the column shipped but was
// never aggregated, so template-priority calls were being made blind. This is
// the company-wide view; `GET /usage` carries the same breakdown per key.
//
// Same read-only credential as /admin/stats: it returns counts only — no
// emails, keys, or request payloads.
adminRoute.get('/admin/template-usage', async (c) => {
  const denied = requireAdminBearer(c, ['ADMIN_STATS_TOKEN', 'ADMIN_CRON_SECRET']);
  if (denied) return denied;

  const requested = Number(c.req.query('days') ?? 30);
  const days = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), TEMPLATE_USAGE_MAX_DAYS) : 30;

  return c.json({ max_window_days: TEMPLATE_USAGE_MAX_DAYS, ...getTemplateUsage(days) });
});

type PriceCheck = {
  plan: string;
  envVar: string;
  /** The configured id. A Stripe Price id is not a secret — printing it is the point. */
  priceId: string | null;
  status: 'ok' | 'not_configured' | 'not_found' | 'mismatch' | 'error';
  problems: string[];
  stripe: {
    active: boolean;
    recurring: boolean;
    unitAmount: number | null;
    currency: string | null;
    /**
     * Whether `unitAmount` is the total a buyer pays or a base VAT is added to.
     *
     * `exclusive` means €99 is a base and destination VAT lands on top, so the
     * EU B2C total is up to €119.79; `inclusive` means €99 is the total and the
     * VAT comes out of our margin; `unspecified` means Stripe has no answer and
     * will refuse to compute tax on this Price at all. The amount and the
     * currency do not distinguish those three, and ATY-456 turns on which one
     * it is (ATY-457).
     */
    taxBehavior: string;
  } | null;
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
  /**
   * What this link invoices, as opposed to what it charges.
   *
   * `linkedPriceMatchesConfigured` proves the right Price is attached; it says
   * nothing about whether VAT is added, whether a VAT id is collected, or
   * whether an address is taken — and on a EUR subscription sold to EU
   * businesses those three decide the total and whether the sale can be reverse
   * charged. Until ATY-457 the only way to read them was to infer them from the
   * `settingsMirroredFrom` block of a Payment Link *create*, which is a write.
   * This makes them readable from the read-only route instead.
   *
   * `null` whenever no link was resolved, for the same reason the other
   * link-derived fields are: an unproven setting must not read as a default.
   */
  taxSettings: { automaticTax: boolean; taxIdCollection: string; billingAddressCollection: string } | null;
  /** Never contains the substring `price_`: see the type doc above. */
  status: 'ok' | 'no_checkout_url' | 'link_not_found' | 'link_inactive' | 'env_var_unset' | 'wrong_price' | 'error';
  problems: string[];
};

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
    taxSettings: null,
  };
}

/** The three invoice-deciding settings of {@link LinkSettings}, for a link we did resolve. */
function readTaxSettings(link: Stripe.PaymentLink): NonNullable<PaymentLinkCheck['taxSettings']> {
  const { automaticTax, taxIdCollection, billingAddressCollection } = readLinkSettings(link);
  return { automaticTax, taxIdCollection, billingAddressCollection };
}

/**
 * Replace Stripe object ids with a fixed placeholder, prefix included.
 *
 * The prefix goes with the id rather than being left behind as
 * `price_[redacted]`, because ATY-402 requires `grep -cE 'price_[A-Za-z0-9]{8,}'`
 * over every published log to stay `0` and a stored row may later be read out.
 *
 * Matched by an explicit prefix list rather than a generic `word_word` shape:
 * Stripe writes parameter names the same way (`tax_id_collection`,
 * `automatic_tax[enabled]`), and a shape rule would redact the half of the
 * message that is the diagnosis.
 */
export function maskStripeObjectIds(text: string): string {
  return text.replace(/\b(?:price|prod|plink|sub|cus|in|pi|seti|cs|txr)_[A-Za-z0-9]{6,}/g, '[redacted-stripe-id]');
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

    const link = links.find((candidate) => isSameCheckoutUrl(candidate.url, checkoutUrl));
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
        // The link object is in hand even though its line items are not, so the
        // tax settings are known here. Reported rather than dropped: a failed
        // line-item read says nothing about them.
        taxSettings: readTaxSettings(link),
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
      taxSettings: readTaxSettings(link),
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
          // Stripe types this `'inclusive' | 'exclusive' | 'unspecified' | null`,
          // and documents the null as `unspecified`. Reported, never asserted
          // on: which of the three is correct is a tax question for the board
          // (ATY-456), not a config fault this route gets to call a `problem`.
          taxBehavior: price.tax_behavior ?? 'unspecified',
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
 * The Payment Link settings that decide what a buyer is actually charged and
 * what we are able to invoice, flattened so two tiers can be compared.
 *
 * A link created from Stripe's defaults collects no VAT, no tax id and no
 * billing address. On a €99/mo EUR subscription sold to EU businesses that is
 * not a cosmetic difference from the hand-made `starter` and `pro` links — it
 * is a different price and a different invoice. The amount matches and the
 * total does not.
 */
interface LinkSettings {
  allowPromotionCodes: boolean;
  automaticTax: boolean;
  /** `disabled`, or the `required` mode when collection is on. */
  taxIdCollection: string;
  billingAddressCollection: string;
  customerCreation: string;
  phoneNumberCollection: boolean;
  afterCompletion: string;
}

/** Reads {@link LinkSettings} off a link, defaulting each field the way Stripe documents it. */
function readLinkSettings(link: Stripe.PaymentLink): LinkSettings {
  return {
    allowPromotionCodes: link.allow_promotion_codes ?? false,
    automaticTax: link.automatic_tax?.enabled ?? false,
    taxIdCollection: link.tax_id_collection?.enabled ? (link.tax_id_collection.required ?? 'never') : 'disabled',
    billingAddressCollection: link.billing_address_collection ?? 'auto',
    customerCreation: link.customer_creation ?? 'if_required',
    phoneNumberCollection: link.phone_number_collection?.enabled ?? false,
    afterCompletion: link.after_completion?.type ?? 'hosted_confirmation',
  };
}

/**
 * The create params that reproduce a reference link's settings on a new tier.
 *
 * Deliberately excludes `subscription_data`. A trial period or subscription
 * metadata is a commercial term of the tier it was set on, not a presentation
 * setting, and silently copying Pro's trial onto Scale would change what we
 * sell. Tax, promotion codes, address and tax-id collection are the opposite:
 * they must match or the tiers invoice differently.
 *
 * Also excludes `customer_creation`, for a harder reason: Stripe rejects it.
 * It "can only be set in `payment` and `setup` mode", and a link whose line
 * item is a recurring price runs in `subscription` mode. Stripe still *reports*
 * `customer_creation: 'always'` on such a link, so reading it off the Pro link
 * and sending it back is a guaranteed `StripeInvalidRequestError` — which is
 * what production returned on the first live run (Actions run 49492792312,
 * `502 stripe_error`). The SDK types do not encode the mode restriction, so
 * `tsc` passed and the fake Stripe in the tests accepted it; only the real API
 * says no. Nothing reachable from this route sells a one-off price, so there is
 * no mode in which copying this field would be correct.
 *
 * `tax_id_collection.required` is the same class, found the same way and worth
 * naming as a pattern rather than a second coincidence: Stripe reports a field
 * on a link that does not use it, and refuses it back. Here the sub-field is
 * sendable only when its sibling `enabled` is true. Read a mirrored sub-field
 * as conditional on whatever gates it, not as "present, therefore sendable" —
 * `required` is an enum whose off value (`'never'`) is a truthy string, so a
 * truthiness test passes it straight through.
 */
function settingsCreateParams(link: Stripe.PaymentLink): Partial<Stripe.PaymentLinkCreateParams> {
  const params: Partial<Stripe.PaymentLinkCreateParams> = {};

  if (typeof link.allow_promotion_codes === 'boolean') params.allow_promotion_codes = link.allow_promotion_codes;
  if (link.automatic_tax) params.automatic_tax = { enabled: link.automatic_tax.enabled };
  if (link.billing_address_collection) params.billing_address_collection = link.billing_address_collection;
  if (link.phone_number_collection) params.phone_number_collection = { enabled: link.phone_number_collection.enabled };
  if (link.tax_id_collection) {
    // `required` is sendable only when `enabled` is true. Stripe: "You cannot
    // pass `tax_id_collection[required]` when `tax_id_collection[enabled]:
    // true` is not set." — the refusal on Actions run 49517591102
    // (`req_D1y0FIfzrwEahq`), read out of the error log by the
    // `read-stripe-refusal` job.
    //
    // The guard this replaces tested `required` for truthiness, which is the
    // same bug `customer_creation` was: Stripe *reports* the field on a link
    // that does not use it. `required` is an enum, not a boolean, and on a link
    // with collection off it reads `'never'` — truthy — so the old guard sent
    // `{ enabled: false, required: 'never' }` and Stripe refused the whole
    // call. `'never'` carries no information when collection is off, so
    // dropping it changes nothing we sell: `readLinkSettings` already folds
    // that state to `taxIdCollection: 'disabled'`, which is why this cannot
    // register as drift and trip the create job's warning hard stop.
    params.tax_id_collection = link.tax_id_collection.enabled
      ? {
          enabled: true,
          ...(link.tax_id_collection.required ? { required: link.tax_id_collection.required } : {}),
        }
      : { enabled: false };
  }

  const after = link.after_completion;
  if (after?.type === 'redirect' && after.redirect?.url) {
    params.after_completion = { type: 'redirect', redirect: { url: after.redirect.url } };
  } else if (after?.type === 'hosted_confirmation' && after.hosted_confirmation?.custom_message) {
    params.after_completion = {
      type: 'hosted_confirmation',
      hosted_confirmation: { custom_message: after.hosted_confirmation.custom_message },
    };
  }

  return params;
}

/**
 * A short, stable digest of a create body, for the idempotency key.
 *
 * Key ordering is normalised recursively because `settingsCreateParams` builds
 * its object with conditional spreads: the same settings can arrive in a
 * different property order between two calls, and an order-sensitive digest
 * would then invent a difference Stripe does not see. Array order is preserved
 * — `line_items` order is meaningful.
 */
function paramsFingerprint(params: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, canonical(v)]),
      );
    }
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(params)))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Same checkout URL ignoring host case, trailing slash and any query we append
 * for attribution.
 *
 * Query and fragment are dropped on purpose: `withAccountIdentity` appends
 * `client_reference_id` and `prefilled_email` to the same link, and a link that
 * differs only by those is the same link.
 *
 * The unparseable-value branch deliberately does *not* lowercase: a Payment
 * Link's path is a case-sensitive id (`.../8x2cN56iE9EU9bQ0F5fAc00`), so
 * folding case there would call two different links the same one. The parsed
 * branch lowercases the host only, and this mirrors it.
 */
function isSameCheckoutUrl(a: string, b: string): boolean {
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

/**
 * The live link of a tier we already sell, to copy settings from.
 *
 * Matched by the URL a buyer is actually sent to (`resolvePaymentLink`), not by
 * price: the point is to copy the settings of the link that has been taking
 * real money, whichever Price it happens to carry. Highest configured tier
 * first — it is the closest commercial analogue to the tier being added.
 */
function findReferenceLink(
  links: Stripe.PaymentLink[],
  target: PaidPlan,
): { plan: PaidPlan; link: Stripe.PaymentLink } | null {
  for (const plan of [...PAID_PLANS].reverse()) {
    if (plan === target) continue;
    const url = resolvePaymentLink(plan);
    if (!url) continue;
    const link = links.find((candidate) => candidate.url && isSameCheckoutUrl(candidate.url, url));
    if (link) return { plan, link };
  }
  return null;
}

/**
 * The settings a drift report may name.
 *
 * `customerCreation` is reported in `settings` but deliberately not compared:
 * it is not settable on a subscription-mode link (see {@link settingsCreateParams}),
 * so naming it would hand an operator a difference they cannot close — and the
 * create job treats any warning as a hard stop, so an unfixable one wedges the
 * sequence instead of informing it.
 */
const COMPARABLE_SETTINGS = [
  'allowPromotionCodes',
  'automaticTax',
  'taxIdCollection',
  'billingAddressCollection',
  'phoneNumberCollection',
  'afterCompletion',
] as const satisfies readonly (keyof LinkSettings)[];

/**
 * The Stripe calls `POST /admin/payment-links/:plan` makes, in words that fit
 * the sentence "Stripe refused the call to …".
 *
 * A union rather than a free string so a new Stripe call cannot be added to the
 * handler without naming itself in the failure path.
 */
type StripeOperation = 'list Payment Links' | "read a Payment Link's line items" | 'create the Payment Link';

/** Which settings differ between a link and the tier it should match, in words an operator can act on. */
function settingsDrift(actual: LinkSettings, reference: LinkSettings, referencePlan: PaidPlan): string[] {
  return COMPARABLE_SETTINGS.filter((key) => actual[key] !== reference[key]).map(
    (key) => `${key} is ${JSON.stringify(actual[key])} here and ${JSON.stringify(reference[key])} on ${referencePlan}.`,
  );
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
 * The second way to get this wrong is quieter and this route closes it too: a
 * link created from Stripe's defaults collects no VAT, no tax id and no billing
 * address, so a €99/mo EUR subscription would invoice differently from the
 * hand-made `starter` and `pro` links even though the amount matches. The new
 * link therefore copies its tax, promotion-code, address and after-completion
 * settings from the highest tier we already sell, and the response names where
 * they came from. When a link already exists, the same comparison runs the
 * other way and any difference comes back in `warnings`.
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

  // Which call we are inside, so a refusal names the operation rather than the
  // route. Three Stripe calls share one catch, and the 502 was identical for
  // all three: the fourth live dispatch (Actions run 49504283727) reported only
  // `StripeInvalidRequestError`, which read as "the create was rejected" when
  // the create had not been reached.
  let operation: StripeOperation = 'list Payment Links';

  try {
    // Deliberately *not* `expand: ['data.line_items']`. Stripe documents the
    // includable `line_items` property on *retrieve* only — the SDK's own doc
    // string says "when retrieving a payment link" — and asking a list call to
    // expand it is refused with an `invalid_request_error` that names no
    // parameter, because the objection is to the endpoint and not to a field.
    // That is exactly the shape production returned.
    //
    // The read-only linkage probe above has been making the supported version
    // of this call against the same account and key all along
    // (`list({ limit: 100 })`, then `listLineItems` per link) and Stripe
    // answers it: Actions run 49498805440 returned `lineItems=1` for `starter`
    // and `pro`. The two call sites differed by this one parameter, and only
    // the one carrying it had never succeeded.
    //
    // Dropping it costs one `listLineItems` call per active link and loses
    // nothing: `paymentLinkPriceIds` already falls back to that call for any
    // link whose items did not arrive expanded, which — since Stripe drops the
    // expansion on large pages — was always the path that had to work anyway.
    const existing = await stripe.paymentLinks.list({ active: true, limit: 100 });

    // Matched by URL, so this costs no extra round trip and no line-item read.
    const reference = findReferenceLink(existing.data, plan);
    const referenceSettings = reference ? readLinkSettings(reference.link) : null;

    operation = "read a Payment Link's line items";
    for (const link of existing.data) {
      const priceIds = await paymentLinkPriceIds(stripe, link);
      if (priceIds.includes(priceId)) {
        // Already bought-from; nothing to create. Still report how its settings
        // compare, because an existing link is exactly where drift hides.
        const settings = readLinkSettings(link);
        return c.json({
          plan,
          priceId,
          envVar: PAYMENT_LINK_ENV_KEYS[plan],
          paymentLinkId: link.id,
          url: link.url,
          created: false,
          settings,
          settingsMirroredFrom: null,
          warnings:
            reference && referenceSettings
              ? settingsDrift(settings, referenceSettings, reference.plan)
              : [`No live Payment Link for another tier was found, so these settings were not compared to anything.`],
          timestamp: new Date().toISOString(),
        });
      }
    }

    const createParams: Stripe.PaymentLinkCreateParams = {
      ...(reference ? settingsCreateParams(reference.link) : {}),
      line_items: [{ price: priceId, quantity: 1 }],
    };

    operation = 'create the Payment Link';
    const link = await stripe.paymentLinks.create(createParams, {
      // Keyed on the request body itself, because that is the thing Stripe
      // actually constrains: a reused key whose params changed is rejected with
      // `StripeIdempotencyError`, and the whole call fails.
      //
      // Naming the reference link was not enough. A *code* change to
      // `settingsCreateParams` changes the params while plan, price and
      // reference link all stay the same — which is exactly what happened here:
      // the first live dispatch sent `customer_creation` and was refused by
      // Stripe, the field was removed, and the retry hit a 24h-cached key with
      // a different body. Two live dispatches, neither of which created a link.
      // Fingerprinting the body makes the key vary precisely when Stripe cares
      // and never otherwise, so retrying a failed create is always safe.
      //
      // Creating two links for one tier is still prevented, by the
      // existing-active-link scan above rather than by this key.
      idempotencyKey: `og-engine:payment-link:${plan}:${priceId}:${paramsFingerprint(createParams)}`,
    });

    return c.json(
      {
        plan,
        priceId,
        envVar: PAYMENT_LINK_ENV_KEYS[plan],
        paymentLinkId: link.id,
        url: link.url,
        created: true,
        settings: readLinkSettings(link),
        settingsMirroredFrom: reference ? { plan: reference.plan, paymentLinkId: reference.link.id } : null,
        warnings: reference
          ? []
          : [
              'No live Payment Link for another tier was found to copy settings from, so Stripe defaults were used: no automatic tax, no tax id, no promotion codes. Check that against how the other tiers sell before publishing this URL.',
            ],
        timestamp: new Date().toISOString(),
      },
      201,
    );
  } catch (err) {
    // Same disclosure rule as the price check above: echo Stripe's code or
    // type, never its message — the authentication error quotes the key back.
    //
    // `param` is echoed as well, and that is a deliberate widening. A rejected
    // create is almost always a bad field, and `StripeInvalidRequestError` with
    // no `code` says only "something was wrong" — the first live run cost a
    // whole dispatch to learn nothing more than that. `param` is a fixed
    // parameter name from Stripe's own schema (`customer_creation`), carries no
    // key material and no customer data, and turns the next failure into a
    // one-line diagnosis instead of a second run.
    // `requestId` is echoed for the same reason and on the same terms. It is
    // Stripe's own `req_…` handle for the exact call, so whoever holds the key
    // can read the full error — message included — in Stripe's API logs without
    // that message ever passing through this response or a public Actions log.
    // Like `param` it is drawn from Stripe's schema, not from anything a
    // merchant typed, so it carries no key material and no customer data.
    //
    // `operation` is the cheapest of the three: it is our own string, and it is
    // what turns "Stripe refused something" into "Stripe refused the list".
    const stripeErr = err instanceof Stripe.errors.StripeError ? err : null;
    const reason = stripeErr ? (stripeErr.code ?? stripeErr.type) : 'request failed';
    const param = stripeErr?.param;
    const requestId = stripeErr?.requestId;
    console.error(
      `[admin] could not ${operation} for the ${plan} tier on price ${priceId} ` +
        `(${reason}${param ? ` on param ${param}` : ''}${requestId ? `, request ${requestId}` : ''}).`,
    );
    // Keep Stripe's own message, in the one place it is already safe to keep.
    //
    // Five live dispatches have been refused and not one of them named a field.
    // `param` was added for exactly that and Stripe sets it only when the error
    // is parameter-specific; this class of refusal is not. Stripe puts the
    // diagnosis in `message`, and the rule above — rightly — keeps `message` out
    // of the response and therefore out of a world-readable Actions log.
    //
    // So it goes to the ERROR_LOG_TOKEN-gated ring buffer instead: not public,
    // and already the destination for every unhandled exception's message via
    // `src/middleware/error-handler.ts`. `logError` runs every string through
    // `redactSensitive`, which strips API keys, Stripe keys, webhook secrets,
    // bearer tokens and customer emails — the whole reason the no-message rule
    // exists. Object ids are masked here as well, prefix included, because
    // `redactSensitive` does not cover them and an invalid-request message
    // quotes the value it objected to ("No such price: …").
    //
    // The response is unchanged. Nothing public gains a byte, and the next
    // refusal is diagnosable without a sixth guess.
    if (stripeErr) {
      try {
        logError({
          method: 'POST',
          path: `/admin/payment-links/${plan}`,
          status: 502,
          message: `Stripe refused to ${operation} (${reason}): ${maskStripeObjectIds(stripeErr.message)}`,
          requestId: requestId ?? null,
        });
      } catch (logErr) {
        // A diagnostic must never be able to change the money path's answer.
        console.error('[admin] could not persist the Stripe refusal to the error log.', logErr);
      }
    }
    return c.json(
      {
        error: 'stripe_error',
        message: `Stripe refused the call to ${operation} (${reason}${param ? ` — parameter "${param}"` : ''}).`,
        operation,
        ...(param ? { param } : {}),
        ...(requestId ? { requestId } : {}),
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
