import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  classifySource,
  identifyVisitor,
  isAutomatedClient,
  isPrefetch,
  normalisePath,
  referrerHost,
} from '../analytics/identity';
import { recordUpgradeClickDrop } from '../analytics/write-failures';
import { getCookie } from '../auth/middleware';
import { getDailySalt, recordUpgradeClick, type UpgradeClickOutcome } from '../db/analytics';
import { findSessionByToken, findUserById } from '../db/index';
import { analyticsEnabled } from '../middleware/analytics';
import {
  buildCheckoutUrl,
  type CheckoutIdentity,
  isUpgradePlan,
  resolvePaymentLink,
  type UpgradePlan,
} from '../utils/checkout-link';
import { mintCheckoutClaim } from './checkout-claim';

export const upgradeRoute = new Hono();

/** Where every unbuyable `/upgrade/...` lands. Trailing slash matches the Astro build. */
const PRICING_PAGE = '/pricing/';

/**
 * The pricing page scrolled to one tier's card (ATY-412, carrying ATY-464).
 *
 * This bounce is the last place on the upgrade path that still discarded the
 * plan. A 402 now names the tier that unlocks the refused call and sends the
 * caller to `/upgrade/<tier>`; when that tier has no Payment Link — `scale`
 * today — this route has to fall back, and a bare `/pricing/` throws away the
 * one fact the refusal had just established. The fragment keeps it: a buyer
 * refused for Scale lands on the Scale card rather than on four cards.
 *
 * The anchors are `id` attributes on `.pricing-card` in `pricing.mdx`, with
 * `scroll-margin-top` in `custom.css` so the fixed header does not cover the
 * card the browser just scrolled to. Keep the ids and this function in step: a
 * fragment matching no element is harmless — the browser stays at the top,
 * which is exactly the old behaviour — but it is also worth nothing.
 *
 * Only for a *known* plan. An unknown `:plan` has no card to point at, so it
 * keeps bouncing to the bare page.
 */
function pricingPageForPlan(plan: UpgradePlan): string {
  return `${PRICING_PAGE}#${plan}`;
}

/**
 * Shape an unknown plan segment has to match before it is stored.
 *
 * `:plan` is arbitrary caller input on a public URL, so an unknown value is
 * recorded only when it looks like a slug someone typo'd into a CTA. Anything
 * else is collapsed to `other` rather than stuffing free text — potentially
 * carrying PII — into an analytics table.
 */
const PLAN_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * `GET /upgrade/:plan` — the one identity-carrying hop in front of Stripe.
 *
 * Every purchase CTA on the marketing site and in the dashboard points here
 * instead of at `buy.stripe.com` directly. The docs site and this API are the
 * same origin in the same Fly app, so a logged-in visitor reading `/pricing/`
 * is already sending us `oge_session` — this route is what stops us throwing
 * that away at the exact moment they click Buy.
 *
 * Deliberate choices:
 *  - **302, not 301.** Payment Links change; a cached permanent redirect to a
 *    retired link would be unfixable from our side.
 *  - **No session required.** Anonymous checkout keeps working untouched.
 *    Forcing login first would add a step to the one funnel step that converts.
 *  - **Never 500 and never 404.** These URLs end up in published content, so an
 *    unknown plan or a plan with no Payment Link yet bounces to `/pricing/` —
 *    a known plan to its own card, via {@link pricingPageForPlan}.
 *
 * Because of that last choice the two bounce branches are indistinguishable from
 * the outside: a lost `STRIPE_PAYMENT_LINK_SCALE` returns every €99 buyer to the
 * marketing page with no error and no log line. That is why each branch records
 * its own outcome before it returns (ATY-497) — the counter is the only thing
 * that can tell a healthy funnel from a silent revenue outage.
 */
upgradeRoute.get('/upgrade/:plan', (c) => {
  const plan = c.req.param('plan').toLowerCase();
  const user = resolveOptionalUser(c);

  if (!isUpgradePlan(plan)) {
    recordClick(c, PLAN_SLUG.test(plan) ? plan : 'other', 'bounced_unknown_plan', user);
    return c.redirect(PRICING_PAGE, 302);
  }

  const paymentLink = resolvePaymentLink(plan);
  if (!paymentLink) {
    recordClick(c, plan, 'bounced_no_link', user);
    return c.redirect(pricingPageForPlan(plan), 302);
  }

  recordClick(c, plan, 'to_stripe', user);

  // Anonymous buyers only (ATY-562). A signed-in buyer already carries
  // `users.id` into the session and has a dashboard to come back to; minting
  // them a claim would put a second session-minting credential on the money
  // path for no gain. `mintCheckoutClaim` returns null if anything goes wrong,
  // and `buildCheckoutUrl` then emits the bare link exactly as before.
  //
  // After `recordClick` on purpose: the claim is a side effect with a cookie,
  // and the two bounce branches above must not plant one.
  const claimReferenceId = user ? null : mintCheckoutClaim(c);
  return c.redirect(buildCheckoutUrl(paymentLink, user, claimReferenceId), 302);
});

/**
 * Records one upgrade click — or deliberately records nothing.
 *
 * Wrapped end to end because this runs on the purchase path: a sick database, a
 * missing salt or a schema that has not converged yet must cost us the row, never
 * the sale. Same posture as {@link resolveOptionalUser} below.
 *
 * Bots and prefetches are dropped using the same helpers the page-view tracker
 * uses. A prefetched `/upgrade/pro` is not intent, and counting it would make the
 * free→paid rate in the weekly report noise rather than a number.
 *
 * The swallow is *observable*: a dropped write is counted in
 * `src/analytics/write-failures.ts` and reported by `GET /admin/analytics/funnel`
 * next to the click counts, under its own log prefix. Otherwise a dropped insert
 * and a click that never happened would read identically — and dropped writes
 * correlate with traffic, so the counter would be wrong hardest exactly when the
 * number matters most.
 *
 * `ANALYTICS_ENABLED=false` turns this off along with page views. That is the
 * deliberate choice and it has a cost: the flag now also switches off the
 * free→paid measurement. It is the privacy switch, and this route hashes the
 * client IP via `identifyVisitor()`, so the flag has to reach it — see the note
 * on `analyticsEnabled()`.
 */
function recordClick(c: Context, plan: string, outcome: UpgradeClickOutcome, user: CheckoutIdentity | null): void {
  if (!analyticsEnabled()) return;
  if (isPrefetch(c)) return;
  if (isAutomatedClient(c.req.header('User-Agent'))) return;

  try {
    const url = new URL(c.req.url);
    const selfHost = url.hostname.replace(/^www\./, '');
    const referrer = c.req.header('Referer') ?? c.req.header('Referrer');
    const refHost = referrerHost(referrer);
    const utmSource = url.searchParams.get('utm_source');

    recordUpgradeClick({
      plan,
      outcome,
      userId: user?.id ?? null,
      visitorHash: identifyVisitor(c, getDailySalt()).visitorHash,
      source: classifySource({ referrerHost: refHost, utmSource, selfHost }),
      referrerHost: refHost,
      // Which of the nine priced CTAs fired.
      referrerPath: sameOriginPath(referrer, refHost, selfHost),
    });
  } catch (err) {
    // Its own prefix, not the page-view tracker's: these two failures have very
    // different consequences and must be greppable apart in the Fly logs.
    console.error('[upgrade-click] dropped the click row — the redirect still stands', err);
    recordUpgradeClickDrop(err);
  }
}

/**
 * The CTA surface: the normalised path of the referring page, but only when that
 * page is ours.
 *
 * Attribution is the whole point of the row — `/`, `/pricing/` and
 * `/dashboard/billing` are three different surfaces carrying the same priced
 * CTAs, and the host alone cannot tell them apart. A third-party referrer
 * contributes its host (already recorded) and nothing more: we do not store
 * someone else's URL, and `normalisePath` drops the query string either way.
 */
function sameOriginPath(referrer: string | undefined, refHost: string | null, selfHost: string): string | null {
  if (!referrer || refHost === null) return null;
  if (refHost !== selfHost && !refHost.endsWith(`.${selfHost}`)) return null;
  try {
    return normalisePath(new URL(referrer).pathname);
  } catch {
    return null;
  }
}

/**
 * Resolves `oge_session` to a user, or `null` for an anonymous visitor.
 *
 * Unlike `sessionMiddleware` this never redirects to login — a missing or
 * expired session is the normal case here, not an error. It also swallows
 * lookup failures on purpose: a sick database must degrade this route to
 * anonymous checkout, not break the purchase.
 */
function resolveOptionalUser(c: Context): CheckoutIdentity | null {
  const token = getCookie(c, 'oge_session');
  if (!token) return null;

  try {
    const session = findSessionByToken(token);
    if (!session) return null;
    return findUserById(session.user_id);
  } catch (err) {
    console.warn('[upgrade] session lookup failed — continuing as anonymous', err);
    return null;
  }
}
