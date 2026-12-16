/**
 * Subscription cancellation for account deletion (ATY-549).
 *
 * The delete-account confirm dialog promises "this will cancel your
 * subscription". The invariant that makes the promise true: we never set
 * `users.active = 0` while a live Stripe subscription is left behind. A
 * deactivated user cannot log in, so they cannot reach the billing portal
 * either — a silently-skipped cancellation leaves a customer being billed
 * with a chargeback as their only remaining move.
 *
 * So cancellation is a precondition of deletion, not a best-effort side
 * effect: `failed` means the account stays exactly as it was.
 */

import type { UserRecord } from '../db/index';
import { logError } from '../db/index';

/** Where a user is sent when we cannot cancel for them. */
export const SUPPORT_EMAIL = 'support@og-engine.com';

export type CancellationOutcome =
  /** Nothing to cancel: no subscription, or Stripe already reports it canceled. */
  | { kind: 'not_needed' }
  /** Stripe accepted the cancellation. */
  | { kind: 'cancelled' }
  /** The subscription may still be live. Deletion must not proceed. */
  | { kind: 'failed'; reason: 'stripe_not_configured' | 'stripe_error' };

/**
 * `canceled` is the only Stripe status that guarantees no further invoice.
 * `unpaid` and `paused` end entitlement but stay recoverable — and a
 * recoverable subscription is still a billing relationship we must not
 * abandon, so they are deliberately *not* treated as "nothing to cancel".
 */
const NO_LIVE_SUBSCRIPTION_STATUS = 'canceled';

/**
 * The error's code or type only.
 *
 * Deliberately not `err.message`: Stripe's authentication errors quote the
 * offending key back in the message, and `/admin/errors` is readable by
 * anyone holding ERROR_LOG_TOKEN. Stripe is imported dynamically by the
 * caller, so this cannot use `instanceof Stripe.errors.StripeError`.
 */
function failureCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; type?: unknown };
    if (typeof e.code === 'string') return e.code;
    if (typeof e.type === 'string') return e.type;
  }
  return 'request failed';
}

/**
 * Record a cancellation that did not happen, so it is findable without
 * production log access.
 *
 * Ids only — the user id and the subscription id. No email, no customer id,
 * no card data, no Stripe error message.
 */
function recordFailure(user: UserRecord, detail: string): void {
  logError({
    method: 'DELETE',
    path: '/dashboard/account',
    status: 503,
    message: `subscription cancellation failed, account not deleted: ${detail} (user_id=${user.id} subscription_id=${user.stripe_subscription_id})`,
    stack: null,
  });
}

/**
 * Attempt to cancel `user`'s subscription in Stripe.
 *
 * Never throws: every failure path returns `failed` so the caller can decline
 * the deletion rather than discover the problem as a 500.
 */
export async function cancelSubscriptionForDeletion(user: UserRecord): Promise<CancellationOutcome> {
  if (!user.stripe_subscription_id) return { kind: 'not_needed' };
  if (user.stripe_subscription_status === NO_LIVE_SUBSCRIPTION_STATUS) return { kind: 'not_needed' };

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    recordFailure(user, 'STRIPE_SECRET_KEY is not configured');
    return { kind: 'failed', reason: 'stripe_not_configured' };
  }

  try {
    const Stripe = (await import('stripe')).default;
    const stripe = new Stripe(secretKey);
    await stripe.subscriptions.cancel(user.stripe_subscription_id);
    return { kind: 'cancelled' };
  } catch (err) {
    recordFailure(user, failureCode(err));
    return { kind: 'failed', reason: 'stripe_error' };
  }
}
