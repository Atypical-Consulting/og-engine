import { Hono } from 'hono';
import Stripe from 'stripe';
import { getPlanFromPriceId, isPaidPlan, planRank } from '../billing/prices';
import {
  applySubscriptionTransition,
  bindCheckoutClaim,
  claimStripeEvent,
  createApiKey,
  createUser,
  findApiKeyByEmail,
  findUserByEmail,
  findUserById,
  findUserByStripeCustomer,
  findUserByStripeSubscription,
  listApiKeysByUserId,
  type OrphanedStripeEventReason,
  recordOrphanedStripeEvent,
  releaseStripeEvent,
  resetUsage,
  updateStripeInfo,
} from '../db';
import { sendDowngradeEmail, sendTierDowngradeEmail, sendUpgradeEmail, sendWelcomeEmail } from '../email/send';
import { parseClaimReference } from '../utils/checkout-link';
import { normalizeEmail } from '../utils/email';

export const webhooksRoute = new Hono();

// Run a best-effort side-effect (e.g. sending an email) off the webhook's
// critical path. Stripe only needs a 2xx and gives up / retries if we're slow,
// so a slow or failing provider must never delay or fail the response. Billing
// state is always persisted synchronously before we defer. Errors are logged,
// never thrown.
function defer(promise: Promise<unknown>, context: string): void {
  promise.catch((err) => {
    console.error(`[webhooks] deferred side-effect failed (${context}):`, err);
  });
}

// A transition we refused to apply because a newer event already landed. Like a
// silent 200, this is invisible to Stripe, so name the event that was ignored.
function stale(event: Stripe.Event, detail: Record<string, unknown>): void {
  console.warn(`[webhooks] ignored stale ${event.type} (${event.id}): a newer event was already applied`, detail);
}

// A branch that answers 200 without provisioning anything, for a reason a retry
// cannot fix (a payload shape we do not handle, a subscription no account is
// linked to). Stripe treats the 2xx as delivered and never retries, so the only
// trace left is this log — name the event id so it is findable afterwards.
// Unmapped price ids are *not* dropped here; they fail the delivery via
// UnprocessableEvent below, because that one is fixable and worth retrying.
function dropped(event: Stripe.Event, reason: string, detail: Record<string, unknown> = {}): void {
  console.error(
    `[webhooks] dropped ${event.type} (${event.id}): ${reason}`,
    Object.keys(detail).length > 0 ? detail : '',
  );
}

// An event type with no `case` at all. This is the gap the other three helpers
// could not describe: `stale()` and `dropped()` are only ever reached from
// inside a handled case, so a type we never wrote a branch for fell straight out
// of the switch, answered 200, wrote nothing and logged nothing — and Stripe,
// seeing a 2xx, never retried it. `invoice.payment_failed` went unhandled that
// way. Warn rather than error: unlike a drop, nothing was charged and nothing
// was refused, the endpoint simply has no opinion yet. The line's whole job is
// to make the next missing branch findable by type and event id.
function unhandled(event: Stripe.Event): void {
  console.warn(`[webhooks] no handler for ${event.type} (${event.id}) — answered 200 without acting`);
}

/**
 * Record an event that cost the customer money and provisioned nothing, so it
 * survives the log retention window.
 *
 * A log line is a notification, not a recovery path: Fly's retention is shorter
 * than the lag between "card charged" and "customer notices they have no key",
 * so by the time anyone looks, the only evidence is gone. The row carries the
 * ids needed to replay provisioning against Stripe and deliberately carries no
 * email.
 *
 * Writing is best-effort on purpose. This is called from branches that are
 * already failing, and a SQLite error here must not convert a logged drop into
 * an unhandled 500 — the log line is still emitted by the caller either way.
 */
function orphan(
  event: Stripe.Event,
  reason: OrphanedStripeEventReason,
  ids: { customerId?: string | null; subscriptionId?: string | null; priceId?: string | null } = {},
): void {
  try {
    recordOrphanedStripeEvent({
      eventId: event.id,
      eventType: event.type,
      reason,
      customerId: ids.customerId ?? null,
      subscriptionId: ids.subscriptionId ?? null,
      priceId: ids.priceId ?? null,
    });
  } catch (err) {
    console.error(`[webhooks] could not persist orphaned ${event.type} (${event.id}) as "${reason}":`, err);
  }
}

/**
 * An event we could not act on, answered with a non-2xx.
 *
 * Stripe treats any 2xx as "delivered" and never retries, so a silent `break`
 * turned a charged card with no account into an event nobody would ever see
 * again. A 500 instead gets retried with backoff and shows up as a failed
 * delivery in the Stripe dashboard. The route releases the event's claim first,
 * so the retry is processed rather than swallowed as a duplicate; every handler
 * below converges when replayed, so a retry can only help.
 */
class UnprocessableEvent extends Error {}

webhooksRoute.post('/webhooks/stripe', async (c) => {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripeSecretKey || !webhookSecret) {
    return c.json({ error: 'server_error', message: 'Stripe is not configured.' }, 500);
  }

  const signature = c.req.header('stripe-signature');
  if (!signature) {
    return c.json({ error: 'invalid_request', message: 'Missing stripe-signature header.' }, 400);
  }

  const body = await c.req.text();
  const stripe = new Stripe(stripeSecretKey);

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, signature, webhookSecret);
  } catch (_err) {
    return c.json({ error: 'invalid_request', message: 'Invalid webhook signature.' }, 400);
  }

  // Idempotency at the boundary. Stripe retries deliveries, so the same event id
  // can arrive more than once; provisioning must be safe to run twice. Claim the
  // id first — a second delivery is a no-op that still answers 200, because a
  // non-2xx would only make Stripe retry the duplicate again.
  const eventCreated = typeof event.created === 'number' ? event.created : 0;
  if (event.id) {
    if (!claimStripeEvent(event.id, event.type, eventCreated)) {
      console.warn(`[webhooks] duplicate delivery ignored: ${event.type} (${event.id})`);
      return c.text('ok');
    }
  } else {
    // Every real Stripe event carries an id; without one we cannot deduplicate.
    console.error(`[webhooks] event has no id — processed without replay protection (${event.type})`);
  }

  try {
    await handleEvent(stripe, event, eventCreated);
  } catch (err) {
    // Processing failed, so this event was not applied. Release the claim or the
    // Stripe retry would be swallowed as a duplicate and the customer would
    // never be provisioned.
    if (event.id) releaseStripeEvent(event.id);
    if (err instanceof UnprocessableEvent) {
      return c.json({ error: 'server_error', message: err.message }, 500);
    }
    throw err;
  }

  return c.text('ok');
});

async function handleEvent(stripe: Stripe, event: Stripe.Event, eventCreated: number): Promise<void> {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object as Stripe.Checkout.Session;
      // Canonicalise the email Stripe reports before it touches the database, or
      // `Dev@Example.com` provisions a second account and the developer stays on
      // `free` holding a key that was never upgraded. It is the join key whenever
      // the purchase carries no client_reference_id (anonymous pricing-page buy,
      // stale link).
      const rawEmail = session.customer_email ?? session.customer_details?.email ?? null;
      const stripeEmail = rawEmail ? normalizeEmail(rawEmail) : null;
      const customerId = session.customer as string;
      const subscriptionId = session.subscription as string;

      // The identity we carried into checkout ourselves beats the email the
      // buyer typed into Stripe's form. Someone who signed up as dev@acme.com
      // and pays with the company card on billing@acme.com must be upgraded in
      // place: joining on email alone provisions them a second account on the
      // paid plan and leaves the key in their production rate-limited on free,
      // with every signal we observe still reporting success. An unknown id
      // (stale link, deleted account) falls through to the email join, which is
      // also the path an anonymous purchase from the pricing page takes.
      // See src/utils/checkout-link.ts for the outbound half.
      //
      // `client_reference_id` now carries one of two things, and they must never
      // be confused (ATY-562). A checkout claim is not an account id: handing it
      // to findUserById returns null, which would silently fall through to the
      // email join and undo the guarantee above. `parseClaimReference` is the
      // single place that tells them apart.
      const claimId = parseClaimReference(session.client_reference_id);
      const referencedUser = !claimId && session.client_reference_id ? findUserById(session.client_reference_id) : null;

      // A session without a subscription, or with neither an account reference
      // nor an email, is not something a retry can fix (a one-off payment, say),
      // so this stays a 2xx — but it must never be silent: a card was charged
      // against a session shape we do not provision for.
      if (!subscriptionId || (!referencedUser && !stripeEmail)) {
        console.error(
          `[webhooks] ${event.type} (${event.id}) is missing fields we provision from — ` +
            `account=${referencedUser ? 'present' : 'absent'} email=${stripeEmail ? 'present' : 'absent'} ` +
            `subscription=${subscriptionId ? 'present' : 'absent'}. No account was created.`,
        );
        // Which field was missing decides how it is recovered: no subscription
        // means there is nothing to entitle, whereas a subscription with no
        // identity can be replayed once the buyer is matched in Stripe.
        orphan(event, subscriptionId ? 'missing_email' : 'missing_subscription', {
          customerId,
          subscriptionId,
        });
        break;
      }

      let sub: Stripe.Subscription;
      try {
        sub = await stripe.subscriptions.retrieve(subscriptionId);
      } catch (err) {
        // Money has already changed hands here. The route releases the event
        // claim and answers non-2xx, so Stripe will retry — but who we failed to
        // provision is only recoverable from this log.
        // Identify the buyer by id, never by email. These lines land in Fly's
        // log stream, which is not a place customer addresses belong; the
        // account id and the Stripe customer id resolve to the same person for
        // anyone who is allowed to look.
        console.error(
          `[webhooks] ${event.type} (${event.id}): could not retrieve ${subscriptionId} for ` +
            `${referencedUser ? `account ${referencedUser.id}` : `customer ${customerId ?? '<none>'}`} — ` +
            `provisioning deferred to Stripe's retry.`,
          err,
        );
        throw err;
      }

      const priceId = sub.items.data[0]?.price?.id;
      const plan = priceId ? getPlanFromPriceId(priceId) : null;
      if (!plan) {
        console.error(
          `[webhooks] ${event.type} (${event.id}) carried price id "${priceId ?? '<none>'}", which maps to no plan — ` +
            `the customer has been charged and cannot be provisioned. ` +
            `Check STRIPE_PRICE_STARTER / STRIPE_PRICE_PRO / STRIPE_PRICE_SCALE against Stripe ` +
            `(GET /admin/stripe-price-check).`,
        );
        // Answering non-2xx means Stripe retries, so this is not lost yet — but
        // every retry hits the same unmapped id and Stripe eventually stops. The
        // row is what outlives both the retries and the log.
        orphan(event, 'unknown_price_id', { customerId, subscriptionId, priceId: priceId ?? null });
        throw new UnprocessableEvent('Price id is not mapped to a plan.');
      }

      let user = referencedUser;
      // Whether *this* checkout brought the account into existence. It decides
      // whether a claim may be bound below, so it is tracked here rather than
      // re-derived from timestamps.
      let accountWasCreated = false;
      if (!user && stripeEmail) {
        const existing = findUserByEmail(stripeEmail);
        user = existing ?? createUser(stripeEmail, plan);
        accountWasCreated = !existing;
      }
      if (!user) {
        // Not reachable today: the guard above guarantees an account reference
        // or an email, and createUser() always returns a row. It is instrumented
        // anyway because the cost is one log line and the failure it would
        // represent — a charged card falling out of the only provisioning path
        // we have — is the exact shape this whole handler exists to make visible.
        console.error(
          `[webhooks] ${event.type} (${event.id}): resolved no account to provision for ` +
            `customer ${customerId ?? '<none>'} on subscription ${subscriptionId}. No account was created.`,
        );
        orphan(event, 'unresolved_account', { customerId, subscriptionId, priceId: priceId ?? null });
        break;
      }

      updateStripeInfo(user.id, customerId, subscriptionId);
      if (!applySubscriptionTransition(user.id, { plan, status: sub.status ?? 'active', eventCreated })) {
        stale(event, { userId: user.id, plan, subscriptionId });
      }

      // Look the key up against the resolved account, not against the email
      // Stripe reports — that email may belong to the payer rather than the
      // account. The email fallback catches a legacy key minted before keys
      // carried a user_id.
      let apiKey = listApiKeysByUserId(user.id)[0] ?? findApiKeyByEmail(user.email);
      if (!apiKey) {
        apiKey = createApiKey(user.id);
      }

      // Hand the account back to the browser that bought it (ATY-562). Only now
      // — after the key exists — because redemption lands the buyer on the page
      // that lists it.
      //
      // `accountWasCreated` is the security gate, not an optimisation. A claim
      // may only ever point at an account this checkout brought into existence.
      // If the payment landed on a pre-existing account, that owner already has
      // a login path, and minting a session for whichever browser happens to
      // hold the claim cookie would be an account-takeover vector. The claim
      // simply stays unbound and expires unspent.
      //
      // The bind is idempotent at the SQL level (`user_id IS NULL` in the WHERE
      // clause), so a Stripe retry of this delivery changes no rows and can
      // never re-point a claim at a second account.
      if (claimId && accountWasCreated) {
        // The claim id is not logged: the public half is useless alone, but
        // there is no reason to put either half in the Fly log stream.
        bindCheckoutClaim(claimId, user.id);
      }

      // Always the account address: this email carries a live API key, so it
      // must not go to a billing address that never signed up.
      defer(sendWelcomeEmail(user.email, apiKey.key, plan), 'sendWelcomeEmail');
      break;
    }

    case 'customer.subscription.updated': {
      const sub = event.data.object as Stripe.Subscription;
      const subId = sub.id;
      const priceId = sub.items?.data?.[0]?.price?.id;

      if (!subId || !priceId) {
        dropped(event, 'subscription carries no id or no price', { subId, priceId });
        break;
      }

      // Same mapping, same failure, different blast radius: this guard also
      // covers upgrades and downgrades, so a drifted price id silently freezes
      // an existing paying subscriber on their old entitlement.
      const plan = getPlanFromPriceId(priceId);
      if (!plan) {
        console.error(
          `[webhooks] ${event.type} (${event.id}) carried price id "${priceId}" for subscription ${subId}, ` +
            `which maps to no plan — the subscriber's entitlement was NOT changed. ` +
            `Check STRIPE_PRICE_STARTER / STRIPE_PRICE_PRO / STRIPE_PRICE_SCALE against Stripe ` +
            `(GET /admin/stripe-price-check).`,
        );
        orphan(event, 'unknown_price_id', { subscriptionId: subId, priceId });
        throw new UnprocessableEvent('Price id is not mapped to a plan.');
      }

      const user = findUserByStripeSubscription(subId);
      if (!user) {
        console.error(
          `[webhooks] ${event.type} (${event.id}): no user matches subscription ${subId} — ` +
            `plan change to "${plan}" was dropped.`,
        );
        break;
      }

      // Read the entitlement we are about to replace before the transition
      // writes the new one: it is the only thing that tells an upgrade from a
      // mid-period downgrade.
      const previousPlan = user.plan;

      if (!applySubscriptionTransition(user.id, { plan, status: sub.status ?? 'active', eventCreated })) {
        // Stale or out of order: nothing was written, so there is nothing to
        // announce either. Replaying this delivery must not mail the customer.
        stale(event, { subId, plan });
        break;
      }

      // Only congratulate an actual upgrade. A mid-period downgrade (Pro →
      // Starter) also arrives as customer.subscription.updated, and telling that
      // customer "Plan upgraded!" is simply false — nor is the cancellation
      // email reusable, since this subscriber is still paying us.
      if (planRank(plan) > planRank(previousPlan)) {
        defer(sendUpgradeEmail(user.email, plan), 'sendUpgradeEmail');
      } else if (planRank(plan) < planRank(previousPlan)) {
        // A step-down to a cheaper paid tier. Its whole message is the deferral:
        // "your current quota is not cut today". That is only true on the path
        // where the ceiling was actually held, so check the stored limit rather
        // than assume it — at a renewal boundary where invoice.paid has already
        // opened the new period, deferredCallsLimit applies the drop at once
        // (the period is billed at the new price) and this email would be false.
        // On that path the email has nothing useful to say either: the quota did
        // change immediately and the renewal has already happened. So: log it,
        // send nothing. ATY-332 §7, option 1.
        const after = findUserById(user.id);
        const deferred = after !== null && after.calls_limit === user.calls_limit;

        // `plan` comes from a Price id and `previousPlan` outranks it, so both
        // are paid here; the guards are what let the types say so.
        if (!deferred) {
          console.info(
            `[webhooks] ${event.type} (${event.id}): stepped ${user.id} down ${previousPlan} -> ${plan} ` +
              `into a period already billed at the new price — quota applied immediately, no email sent`,
          );
        } else if (isPaidPlan(plan) && isPaidPlan(previousPlan)) {
          defer(
            sendTierDowngradeEmail(user.email, plan, previousPlan, user.calls_used, user.calls_limit),
            'sendTierDowngradeEmail',
          );
        } else {
          console.error(
            `[webhooks] ${event.type} (${event.id}): stepped ${user.id} down ${previousPlan} -> ${plan}, ` +
              `which is not a paid-to-paid switch — no email sent. A Price id mapped to "${plan}" should be impossible.`,
          );
        }
      }
      break;
    }

    case 'customer.subscription.deleted': {
      const sub = event.data.object as Stripe.Subscription;
      const subId = sub.id;
      if (!subId) {
        dropped(event, 'subscription carries no id');
        break;
      }

      const user = findUserByStripeSubscription(subId);
      if (!user) {
        dropped(event, 'no local account is linked to this subscription', { subId });
        break;
      }

      if (applySubscriptionTransition(user.id, { plan: 'free', status: 'canceled', eventCreated })) {
        defer(sendDowngradeEmail(user.email), 'sendDowngradeEmail');
      } else {
        stale(event, { subId });
      }
      break;
    }

    case 'invoice.paid': {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = (invoice.parent?.subscription_details?.subscription as string) ?? null;
      if (!subId) {
        dropped(event, 'invoice is not tied to a subscription', { invoiceId: invoice.id });
        break;
      }

      const user = findUserByStripeSubscription(subId);
      if (!user) {
        // A paid invoice whose quota period nobody receives. Not fixable by a
        // retry, but it is exactly the drop worth finding in the logs.
        dropped(event, 'no local account is linked to this subscription', { subId });
        break;
      }

      // One reset per invoice, enforced by the event ledger above: replaying
      // the same invoice.paid would otherwise hand out a second quota period
      // after the customer had already spent the first one.
      //
      // The timestamp is the renewal boundary. resetUsage also re-derives
      // calls_limit from the live plan, which is where a deferred downgrade
      // lands (ATY-337), and records this invoice so a plan switch delivered
      // after it is not deferred into a period that is already billed.
      resetUsage(user.id, eventCreated);
      break;
    }

    /**
     * A renewal was declined.
     *
     * The dunning policy, ruled by the Growth Lead on ATY-23, turns on exactly
     * one field: `next_payment_attempt`.
     *
     * While it is set, Stripe is still retrying, and a card that merely expired
     * recovers on its own a meaningful share of the time — dropping entitlement
     * on the first decline churns those customers for nothing, so the paid tier
     * is kept. Once it is null, Stripe has exhausted its retry schedule: that is
     * the point at which the money is definitively not coming, and serving paid
     * volume past it is the leak this branch closes. Before it existed we served
     * the full paid tier for free for Stripe's entire dunning window — weeks by
     * default — and told the customer nothing.
     *
     * No email is sent from either arm yet. Both owe the customer copy that is
     * the Product Marketer's to write (ATY-23); the `customer.subscription.updated`
     * downgrade arm above already sets the precedent of logging the send we owe
     * rather than improvising the words.
     */
    case 'invoice.payment_failed': {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = (invoice.parent?.subscription_details?.subscription as string) ?? null;
      if (!subId) {
        // A declined one-off payment entitles nobody, so there is nothing to
        // withdraw — but it is still a failed charge and worth finding.
        dropped(event, 'invoice is not tied to a subscription', { invoiceId: invoice.id });
        break;
      }

      const user = findUserByStripeSubscription(subId);
      if (!user) {
        dropped(event, 'no local account is linked to this subscription', { subId });
        break;
      }

      // Stripe sends a unix timestamp here, or null. Treat *only* null as
      // exhausted: a missing field on a hand-built payload must not be read as
      // "stop serving this customer".
      const retrying = invoice.next_payment_attempt !== null && invoice.next_payment_attempt !== undefined;
      if (retrying) {
        console.warn(
          `[webhooks] ${event.type} (${event.id}): card declined for ${user.id} on ${subId}; ` +
            `Stripe retries at ${new Date(invoice.next_payment_attempt! * 1000).toISOString()} — ` +
            `entitlement kept on "${user.plan}". Warning email owed (no copy yet, ATY-23).`,
        );
        break;
      }

      if (applySubscriptionTransition(user.id, { plan: 'free', status: 'unpaid', eventCreated })) {
        console.warn(
          `[webhooks] ${event.type} (${event.id}): Stripe has exhausted its retries for ${user.id} on ${subId} — ` +
            `entitlement dropped "${user.plan}" -> "free". Final notice owed (no copy yet, ATY-23).`,
        );
      } else {
        stale(event, { subId, userId: user.id });
      }
      break;
    }

    /**
     * The customer asked for the subscription to be paused, so entitlement
     * follows it down for the duration and comes back on `resumed`. No email:
     * they asked for this, and telling them what they just did is noise.
     *
     * The pause is not stored anywhere. It does not need to be — the resume
     * event carries the price id, so the plan to restore is derived from the
     * same mapping every other arm uses rather than from a remembered value
     * that could go stale while the pause lasts.
     */
    case 'customer.subscription.paused': {
      const sub = event.data.object as Stripe.Subscription;
      const subId = sub.id;
      if (!subId) {
        dropped(event, 'subscription carries no id');
        break;
      }

      const user = findUserByStripeSubscription(subId);
      if (!user) {
        dropped(event, 'no local account is linked to this subscription', { subId });
        break;
      }

      if (applySubscriptionTransition(user.id, { plan: 'free', status: 'paused', eventCreated })) {
        console.info(
          `[webhooks] ${event.type} (${event.id}): paused ${user.id} on ${subId}; ` +
            `entitlement "${user.plan}" -> "free" until it resumes. No email (the customer asked for this).`,
        );
      } else {
        stale(event, { subId, userId: user.id });
      }
      break;
    }

    case 'customer.subscription.resumed': {
      const sub = event.data.object as Stripe.Subscription;
      const subId = sub.id;
      const priceId = sub.items?.data?.[0]?.price?.id;
      if (!subId || !priceId) {
        dropped(event, 'subscription carries no id or no price', { subId, priceId });
        break;
      }

      // Same failure as the `updated` arm and the same reason to retry rather
      // than swallow: an unmapped price here leaves a customer who is paying
      // again stuck on free.
      const plan = getPlanFromPriceId(priceId);
      if (!plan) {
        console.error(
          `[webhooks] ${event.type} (${event.id}) carried price id "${priceId}" for subscription ${subId}, ` +
            `which maps to no plan — the subscriber resumed paying and was NOT restored to their tier. ` +
            `Check STRIPE_PRICE_STARTER / STRIPE_PRICE_PRO / STRIPE_PRICE_SCALE against Stripe ` +
            `(GET /admin/stripe-price-check).`,
        );
        orphan(event, 'unknown_price_id', { subscriptionId: subId, priceId });
        throw new UnprocessableEvent('Price id is not mapped to a plan.');
      }

      const user = findUserByStripeSubscription(subId);
      if (!user) {
        dropped(event, 'no local account is linked to this subscription', { subId });
        break;
      }

      if (applySubscriptionTransition(user.id, { plan, status: sub.status ?? 'active', eventCreated })) {
        console.info(`[webhooks] ${event.type} (${event.id}): resumed ${user.id} on ${subId}; restored "${plan}".`);
      } else {
        stale(event, { subId, plan });
      }
      break;
    }

    /**
     * A refund. Entitlement goes with the money, immediately and without grace —
     * a refund is already a conversation, so nothing is emailed automatically.
     *
     * Only a *full* refund drops the tier. A partial one is an adjustment, not a
     * withdrawal, and nuking a paying customer's access over a €3 proration
     * credit would be a worse bug than the one this arm fixes.
     *
     * The join is by customer id, not subscription: `Stripe.Charge` no longer
     * carries an `invoice`, so there is no subscription id anywhere in this
     * payload.
     */
    case 'charge.refunded': {
      const charge = event.data.object as Stripe.Charge;
      const customerId = typeof charge.customer === 'string' ? charge.customer : (charge.customer?.id ?? null);
      if (!customerId) {
        dropped(event, 'charge is not tied to a customer', { chargeId: charge.id });
        break;
      }

      if (charge.amount <= 0 || charge.amount_refunded < charge.amount) {
        console.info(
          `[webhooks] ${event.type} (${event.id}): partial refund on ${charge.id} ` +
            `(${charge.amount_refunded}/${charge.amount}) — entitlement unchanged.`,
        );
        break;
      }

      const user = findUserByStripeCustomer(customerId);
      if (!user) {
        dropped(event, 'no local account is linked to this customer', { customerId, chargeId: charge.id });
        break;
      }

      if (applySubscriptionTransition(user.id, { plan: 'free', status: 'refunded', eventCreated })) {
        console.warn(
          `[webhooks] ${event.type} (${event.id}): full refund for ${user.id} on charge ${charge.id} — ` +
            `entitlement dropped "${user.plan}" -> "free". No email (a refund is already a conversation).`,
        );
      } else {
        stale(event, { customerId, userId: user.id });
      }
      break;
    }

    /**
     * The other half of a refund. A credit note that covers the whole invoice is
     * the same economic event as a full `charge.refunded` and must land on the
     * same entitlement, which is why it is handled rather than left to the
     * `default:` arm — a dashboard refund can emit either, or both, and the
     * event ledger makes the overlap a no-op.
     *
     * "Covers the whole invoice" is not decidable from the credit note alone, so
     * the invoice is retrieved. A failed retrieval throws, exactly as it does on
     * checkout: Stripe retries, and until it succeeds the customer keeps access
     * they have been refunded for — the safe direction of that error, since the
     * alternative is revoking a paying customer's access on a transport failure.
     */
    case 'credit_note.created': {
      const note = event.data.object as Stripe.CreditNote;
      const customerId = typeof note.customer === 'string' ? note.customer : (note.customer?.id ?? null);
      const invoiceId = typeof note.invoice === 'string' ? note.invoice : (note.invoice?.id ?? null);
      if (!customerId || !invoiceId) {
        dropped(event, 'credit note carries no customer or no invoice', { customerId, invoiceId });
        break;
      }

      let invoiceTotal: number;
      try {
        const invoice = await stripe.invoices.retrieve(invoiceId);
        invoiceTotal = invoice.total;
      } catch (err) {
        console.error(
          `[webhooks] ${event.type} (${event.id}): could not retrieve invoice ${invoiceId} for ` +
            `customer ${customerId} — cannot tell a full credit from a partial one, so entitlement was ` +
            `left alone and the delivery failed for Stripe to retry.`,
          err,
        );
        throw new UnprocessableEvent('Could not retrieve the credited invoice.');
      }

      if (invoiceTotal <= 0 || note.total < invoiceTotal) {
        console.info(
          `[webhooks] ${event.type} (${event.id}): partial credit on invoice ${invoiceId} ` +
            `(${note.total}/${invoiceTotal}) — entitlement unchanged.`,
        );
        break;
      }

      const user = findUserByStripeCustomer(customerId);
      if (!user) {
        dropped(event, 'no local account is linked to this customer', { customerId, invoiceId });
        break;
      }

      if (applySubscriptionTransition(user.id, { plan: 'free', status: 'refunded', eventCreated })) {
        console.warn(
          `[webhooks] ${event.type} (${event.id}): invoice ${invoiceId} credited in full for ${user.id} — ` +
            `entitlement dropped "${user.plan}" -> "free". No email (a refund is already a conversation).`,
        );
      } else {
        stale(event, { customerId, userId: user.id });
      }
      break;
    }

    default:
      unhandled(event);
      break;
  }
}
