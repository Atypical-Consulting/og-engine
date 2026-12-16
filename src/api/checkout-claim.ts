import type { Context, Next } from 'hono';
import { clearSessionCookie, getCookie, setSessionCookie } from '../auth/middleware';
import { createCheckoutClaim, createSession, findUserById, redeemCheckoutClaim } from '../db/index';

/**
 * Handing an anonymous buyer back the account they just paid for (ATY-562).
 *
 * The gap this closes: every priced CTA passes through `GET /upgrade/:plan`,
 * which attaches identity only when an `oge_session` cookie is present. A
 * visitor who was *not* logged in therefore opens a bare Payment Link; the
 * webhook creates an account and mints an API key from the Stripe email, and
 * the buyer's only published route to either is the magic-link sender. With an
 * unverified sending domain that route does not exist, so a paying customer got
 * nothing. No email appears anywhere in the path below.
 *
 * ## The credential, and why it is two halves
 *
 * A value that mints a session is a credential, so this one is split:
 *
 * | half | lives in | reaches | grants alone |
 * |---|---|---|---|
 * | claim **id** (public) | `client_reference_id` | Stripe, our webhook | nothing |
 * | claim **token** (secret) | `oge_claim` cookie | this browser only | nothing |
 *
 * Redemption needs both, plus a `user_id` that only a paid
 * `checkout.session.completed` can write. So the public half can sit in a Stripe
 * dashboard and a webhook payload without being worth anything, and the secret
 * half cannot be spent without a real payment behind it.
 *
 * Single use and short lived are enforced in SQL, not here — see
 * `redeemCheckoutClaim` in src/db/index.ts, where `used = 0` is part of the
 * UPDATE's WHERE clause rather than a preceding SELECT.
 *
 * ## What it deliberately does not do
 *
 * It does not bind to a pre-existing account. The webhook binds a claim only
 * when the checkout *created* the user (src/api/webhooks.ts), so a payment that
 * lands on somebody's existing account leaves the claim unbound and unspendable.
 * That owner already has a login path; handing a browser a session on an account
 * it did not create would be an account-takeover vector, and this is the guard
 * that removes it.
 */

/** The claim secret's cookie. Never read by JavaScript, never logged. */
export const CLAIM_COOKIE = 'oge_claim';

/**
 * Where a redeemed claim lands: the page holding the thing they bought.
 *
 * Not `/dashboard` — that is one more click away from the key, and every step
 * between paying and the first successful call is attrition.
 */
const CLAIM_DESTINATION = '/dashboard/api-keys';

/**
 * Mints a claim and plants its secret on the response, returning the public id
 * for `client_reference_id` — or null, in which case checkout proceeds bare.
 *
 * Called from `GET /upgrade/:plan` for anonymous visitors only. Wrapped end to
 * end for the same reason the click recorder there is: this runs on the purchase
 * path, and a sick database must cost us the claim, never the sale. A bare link
 * still provisions the account through the email join; the buyer just falls back
 * to the slow recovery route instead of the fast one.
 */
export function mintCheckoutClaim(c: Context): string | null {
  try {
    const token = crypto.randomUUID();
    const claim = createCheckoutClaim(token);
    setClaimCookie(c, token);
    // The id, not the token: the caller puts this on a URL that goes to Stripe.
    return claim.id;
  } catch (err) {
    // The claim id and token are absent from this line on purpose — the error is
    // what we need, and the secret must not reach the Fly log stream.
    console.error('[checkout-claim] could not mint a claim — checkout continues without one', err);
    return null;
  }
}

/**
 * `SameSite=Lax` is load-bearing, not boilerplate: the buyer returns from
 * `stripe.com` by top-level navigation, which `Lax` sends the cookie on and
 * `Strict` does not. `HttpOnly` keeps it away from page scripts, and the
 * lifetime matches the claim row's own TTL so a stale cookie expires with the
 * claim rather than outliving it.
 */
function setClaimCookie(c: Context, token: string): void {
  const maxAge = 120 * 60; // Keep in step with CHECKOUT_CLAIM_TTL_MINUTES.
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  c.header('Set-Cookie', `${CLAIM_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`, {
    append: true,
  });
}

/** Drops a spent claim cookie. Appended so it cannot clobber the session cookie. */
function clearClaimCookie(c: Context): void {
  c.header('Set-Cookie', `${CLAIM_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`, { append: true });
}

/**
 * Redeems a claim on the way into the post-purchase page.
 *
 * **Why a middleware over `/checkout-success` and not a new URL.** Where a
 * Stripe Payment Link sends the buyer afterwards is Payment Link configuration
 * in the Stripe Dashboard — nobody here can read it, and changing it is an
 * approval rather than a code change (ATY-562). So the redemption has to happen
 * on the URL Stripe already returns to. `docs/site/.../checkout-success.mdx` is
 * a static Astro page and cannot redeem anything itself, but it is served by the
 * `serveStatic('*')` mount at the bottom of src/index.ts — so a middleware
 * registered *above* that mount gets first refusal on the same URL and
 * `next()`s through to the page when it has nothing to do.
 *
 * Every non-redeeming case falls through to the static page unchanged, and
 * critically **without spending the claim**:
 *
 *  - no cookie — the ordinary case, a logged-in buyer or a plain page view;
 *  - cookie but the claim is expired, already spent, or unknown;
 *  - cookie and a live claim that the webhook has **not bound yet**. This is the
 *    race worth naming: the buyer can outrun their own webhook. Leaving the
 *    claim unspent means a reload redeems it, rather than burning the one shot
 *    on a delivery that had not landed.
 */
export function checkoutClaimRedemption() {
  return async (c: Context, next: Next) => {
    if (c.req.method !== 'GET') return next();

    const token = getCookie(c, CLAIM_COOKIE);
    if (!token) return next();

    let userId: string | null = null;
    try {
      userId = redeemCheckoutClaim(token);
    } catch (err) {
      console.error('[checkout-claim] redemption failed — serving the static page instead', err);
      return next();
    }

    // Unbound, expired or already spent: the page itself is still the right
    // answer, and the claim survives for a reload in the unbound case.
    if (!userId) return next();

    // A claim is bound to a row the webhook created, so this is belt and braces
    // — but a deleted account must not produce a session pointing at nothing.
    const user = findUserById(userId);
    if (!user) {
      clearSessionCookie(c);
      clearClaimCookie(c);
      return next();
    }

    const sessionToken = crypto.randomUUID();
    createSession(user.id, sessionToken);
    setSessionCookie(c, sessionToken);
    clearClaimCookie(c);

    // Identify by account id, never by email: this lands in Fly's log stream.
    console.log(`[checkout-claim] redeemed a checkout claim for account ${user.id}`);

    return c.redirect(CLAIM_DESTINATION, 302);
  };
}
