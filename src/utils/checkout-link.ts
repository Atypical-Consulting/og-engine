import type { Plan, UserRecord } from '../db/index';

/**
 * Building a checkout link for an authenticated user.
 *
 * Checkout is started by static Stripe Payment Links, so the only identity that
 * crosses into `checkout.session.completed` is whatever we put on the URL. A
 * bare link means the webhook can only join on the email the buyer typed into
 * Stripe's form — and a developer who signed up as `dev@acme.com` but pays with
 * the company card on `billing@acme.com` then gets a *second* account on the
 * paid plan while the key already deployed in their production stays on `free`.
 *
 * Every authenticated upgrade surface must therefore go through this module.
 * `client_reference_id` comes back verbatim as `session.client_reference_id`,
 * which `src/api/webhooks.ts` prefers over the email join.
 */

/** Plans that can be bought self-serve through a Stripe Payment Link. */
export type PurchasablePlan = Exclude<Plan, 'free'>;

/**
 * Payment Link per purchasable plan. Read from the environment rather than
 * hard-coded so a link can be rotated (or a surface turned off) without a
 * deploy of new code, and so test mode and live mode can differ.
 */
export const PAYMENT_LINK_ENV_KEYS: Record<PurchasablePlan, string> = {
  starter: 'STRIPE_PAYMENT_LINK_STARTER',
  pro: 'STRIPE_PAYMENT_LINK_PRO',
  scale: 'STRIPE_PAYMENT_LINK_SCALE',
};

/**
 * Stripe rejects a `client_reference_id` that is not alphanumeric plus `-`/`_`,
 * or that is longer than 200 characters. Our ids are `crypto.randomUUID()` and
 * always fit; the guard stops a hand-written or migrated id from producing a
 * link Stripe refuses to open — better to lose the attribution than the sale.
 */
const CLIENT_REFERENCE_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** The fields of a user that checkout needs. */
export type CheckoutIdentity = Pick<UserRecord, 'id' | 'email'>;

/**
 * Appends our account identity to a Stripe Payment Link.
 *
 * Throws on a URL that cannot be parsed — callers reading operator-supplied
 * configuration should use {@link checkoutLinkForPlan}, which reports instead.
 */
export function withAccountIdentity(paymentLink: string, user: CheckoutIdentity): string {
  const url = new URL(paymentLink);
  if (CLIENT_REFERENCE_ID.test(user.id)) {
    url.searchParams.set('client_reference_id', user.id);
  }
  url.searchParams.set('prefilled_email', user.email);
  return url.toString();
}

/**
 * The checkout link to show an authenticated user for `plan`, or `null` when no
 * usable Payment Link is configured.
 *
 * `null` is a normal state, not an error: the caller renders no upgrade CTA. An
 * unset env var is how a surface stays off, so it is intentionally quiet; a set
 * but unusable value is logged, because that one is a misconfiguration.
 */
export function checkoutLinkForPlan(plan: PurchasablePlan, user: CheckoutIdentity): string | null {
  const envVar = PAYMENT_LINK_ENV_KEYS[plan];
  const configured = process.env[envVar];
  if (!configured) return null;

  let link: string;
  try {
    link = withAccountIdentity(configured, user);
  } catch {
    console.error(`[checkout-link] ${envVar} is not a valid URL; no ${plan} checkout link will be shown.`);
    return null;
  }

  // An in-product payment link is a phishing surface if the env var is wrong, so
  // refuse anything that is not plain HTTPS.
  if (!link.startsWith('https://')) {
    console.error(`[checkout-link] ${envVar} is not an https URL; no ${plan} checkout link will be shown.`);
    return null;
  }

  return link;
}

// ─── Marketing CTAs: GET /upgrade/:plan ─────────────────────────
//
// `pricing.mdx` is static Astro markdown rendered at image build time, so a
// markdown href can never carry identity. Every marketing CTA therefore points at
// `GET /upgrade/:plan` (src/api/upgrade.ts), which runs per request on the same
// origin and still has the `oge_session` cookie in hand. Unlike
// checkoutLinkForPlan above, these links fall back to built-in Payment Links.

/** The plans a visitor can buy without talking to sales. */
export const UPGRADE_PLANS = ['starter', 'pro', 'scale'] as const;

export type UpgradePlan = (typeof UPGRADE_PLANS)[number];

/**
 * Built-in Payment Link per plan, overridable by env (see `PAYMENT_LINK_ENV_KEYS`).
 *
 * `scale` is deliberately `null`: the €99 Payment Link does not exist yet, it
 * arrives with the Scale tier work. A `null` link makes `/upgrade/scale` bounce
 * to the pricing page instead of shipping a dead checkout, and flipping it on
 * later needs a config value — `STRIPE_PAYMENT_LINK_SCALE` — not a code change.
 */
const DEFAULT_PAYMENT_LINKS: Record<UpgradePlan, string | null> = {
  starter: 'https://buy.stripe.com/8x2cN56iE9EU9bQ0F5fAc00',
  pro: 'https://buy.stripe.com/7sY5kDcH26sI73IafFfAc01',
  scale: null,
};

/** Narrows an arbitrary path segment to a known plan. */
export function isUpgradePlan(value: string): value is UpgradePlan {
  return (UPGRADE_PLANS as readonly string[]).includes(value);
}

/**
 * Returns the Payment Link for a plan, or `null` when none is configured.
 *
 * A malformed override is ignored rather than honoured: redirecting a buyer to
 * a typo'd env value is worse than redirecting them to the built-in link.
 */
export function resolvePaymentLink(plan: UpgradePlan): string | null {
  const envKey = PAYMENT_LINK_ENV_KEYS[plan];
  const override = process.env[envKey]?.trim();

  if (override) {
    if (isUsableCheckoutUrl(override)) return override;
    console.warn(`[checkout] ${envKey} is not a valid http(s) URL (${override}) — ignoring it`);
  }

  return DEFAULT_PAYMENT_LINKS[plan];
}

function isUsableCheckoutUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Attaches a signed-in user's identity to a Payment Link, or returns the link
 * untouched, byte for byte, when there is no user: anonymous purchase keeps
 * working and falls back to the email join on the webhook side.
 */
export function buildCheckoutUrl(paymentLink: string, user?: CheckoutIdentity | null): string {
  return user ? withAccountIdentity(paymentLink, user) : paymentLink;
}
