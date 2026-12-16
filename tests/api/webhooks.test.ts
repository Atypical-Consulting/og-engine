import { Hono } from 'hono';
import { afterAll, afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  closeDb,
  countOrphanedStripeEvents,
  createApiKey,
  createUser,
  findApiKeyByEmail,
  findOrphanedStripeEvent,
  findUserByEmail,
  incrementUsage,
  listOrphanedStripeEvents,
  PLAN_LIMITS,
  type Plan,
  updateStripeInfo,
} from '../../src/db';

// Mock stripe. The call mocks live outside the constructor so a single test can
// make one delivery fail (`mockRejectedValueOnce`) without rebuilding the double.
const stripeMocks = vi.hoisted(() => ({
  constructEventAsync: vi.fn(),
  retrieve: vi.fn(),
  invoiceRetrieve: vi.fn(),
}));

// The price id the mocked Stripe API reports for a retrieved subscription.
// Tests override it to exercise a specific tier's checkout.
const stripeSubscription = vi.hoisted(() => ({ priceId: 'price_pro_monthly' }));

vi.mock('stripe', () => {
  return {
    // biome-ignore lint/complexity/useArrowFunction: function keyword required for `new Stripe()` constructor mock
    default: vi.fn().mockImplementation(function () {
      return {
        webhooks: { constructEventAsync: stripeMocks.constructEventAsync },
        subscriptions: { retrieve: stripeMocks.retrieve },
        invoices: { retrieve: stripeMocks.invoiceRetrieve },
      };
    }),
  };
});

// Mock email
vi.mock('../../src/email/send', () => ({
  sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
  sendUpgradeEmail: vi.fn().mockResolvedValue(undefined),
  sendDowngradeEmail: vi.fn().mockResolvedValue(undefined),
  sendTierDowngradeEmail: vi.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
  stripeMocks.constructEventAsync.mockReset();
  stripeMocks.constructEventAsync.mockImplementation(async (body: string) => JSON.parse(body));
  stripeMocks.retrieve.mockReset();
  stripeMocks.invoiceRetrieve.mockReset();
  stripeSubscription.priceId = 'price_pro_monthly';
  // Read at call time so a test can select the tier under test.
  stripeMocks.retrieve.mockImplementation(async () => ({
    status: 'active',
    items: { data: [{ price: { id: stripeSubscription.priceId } }] },
  }));

  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.STRIPE_SECRET_KEY = 'sk_test_123';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_123';
  process.env.STRIPE_PRICE_PRO = 'price_pro_monthly';
  process.env.STRIPE_PRICE_STARTER = 'price_starter_monthly';
  process.env.STRIPE_PRICE_SCALE = 'price_scale_monthly';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_PRICE_PRO;
  delete process.env.STRIPE_PRICE_STARTER;
  delete process.env.STRIPE_PRICE_SCALE;
});

async function importWebhooksRoute() {
  const mod = await import('../../src/api/webhooks');
  const app = new Hono();
  app.route('/', mod.webhooksRoute);
  return app;
}

function postWebhook(app: Hono, event: object) {
  return app.request('/webhooks/stripe', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': 'test_sig',
    },
    body: JSON.stringify(event),
  });
}

describe('POST /webhooks/stripe', () => {
  it('returns 400 without stripe-signature header', async () => {
    const app = await importWebhooksRoute();
    const res = await app.request('/webhooks/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'test' }),
    });
    expect(res.status).toBe(400);
  });

  it('handles checkout.session.completed for new user', async () => {
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'newpaid@example.com',
          customer: 'cus_123',
          subscription: 'sub_123',
        },
      },
    });
    expect(res.status).toBe(200);
    const user = findUserByEmail('newpaid@example.com');
    expect(user).not.toBeNull();
    expect(user!.plan).toBe('pro');
    expect(user!.stripe_customer_id).toBe('cus_123');
    expect(user!.stripe_subscription_id).toBe('sub_123');
    // API key should also be created
    const apiKey = findApiKeyByEmail('newpaid@example.com');
    expect(apiKey).not.toBeNull();
  });

  it('upgrades existing free user on checkout', async () => {
    const user = createUser('existing@example.com', 'free');
    createApiKey(user.id);
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'existing@example.com',
          customer: 'cus_456',
          subscription: 'sub_456',
        },
      },
    });
    expect(res.status).toBe(200);
    const updated = findUserByEmail('existing@example.com');
    expect(updated!.plan).toBe('pro');
    expect(updated!.stripe_customer_id).toBe('cus_456');
  });

  it('returns 200 and still provisions the user when the welcome email fails', async () => {
    const { sendWelcomeEmail } = await import('../../src/email/send');
    vi.mocked(sendWelcomeEmail).mockRejectedValueOnce(new Error('resend unavailable'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'emailfail@example.com',
          customer: 'cus_ef',
          subscription: 'sub_ef',
        },
      },
    });

    // A failing email provider must NOT fail the webhook — Stripe only needs a 2xx.
    expect(res.status).toBe(200);
    // Billing state is persisted synchronously before the response.
    const user = findUserByEmail('emailfail@example.com');
    expect(user).not.toBeNull();
    expect(user!.plan).toBe('pro');
    expect(findApiKeyByEmail('emailfail@example.com')).not.toBeNull();

    // Let the deferred (fire-and-forget) email rejection settle, then assert it
    // was logged rather than thrown.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('handles customer.subscription.deleted — downgrades to free', async () => {
    const user = createUser('cancel@example.com', 'pro');
    createApiKey(user.id);
    updateStripeInfo(user.id, 'cus_789', 'sub_789');
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_789' } },
    });
    expect(res.status).toBe(200);
    const updated = findUserByEmail('cancel@example.com');
    expect(updated!.plan).toBe('free');
  });

  it('returns 200 and still downgrades when the downgrade email fails', async () => {
    const user = createUser('dgfail@example.com', 'pro');
    createApiKey(user.id);
    updateStripeInfo(user.id, 'cus_dgf', 'sub_dgf');

    const { sendDowngradeEmail } = await import('../../src/email/send');
    vi.mocked(sendDowngradeEmail).mockRejectedValueOnce(new Error('resend unavailable'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_dgf' } },
    });

    expect(res.status).toBe(200);
    expect(findUserByEmail('dgfail@example.com')!.plan).toBe('free');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('handles invoice.paid — resets usage', async () => {
    const user = createUser('invoice@example.com', 'pro');
    createApiKey(user.id);
    updateStripeInfo(user.id, 'cus_inv', 'sub_inv');
    const { getDb } = await import('../../src/db');
    getDb().prepare('UPDATE users SET calls_used = 100 WHERE id = ?').run(user.id);

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'invoice.paid',
      data: {
        object: {
          parent: {
            subscription_details: { subscription: 'sub_inv' },
          },
        },
      },
    });
    expect(res.status).toBe(200);
    const updated = findUserByEmail('invoice@example.com');
    expect(updated!.calls_used).toBe(0);
  });

  // Stripe retries deliveries and does not guarantee ordering. Both branches
  // below handed out paid entitlement for free before the event ledger and the
  // ordering watermark existed.
  describe('idempotency at the boundary', () => {
    it('resets usage exactly once when the same invoice.paid is delivered twice', async () => {
      const user = createUser('replay@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_replay', 'sub_replay');
      const { getDb } = await import('../../src/db');
      const db = getDb();
      const setUsed = (n: number) => db.prepare('UPDATE users SET calls_used = ? WHERE id = ?').run(n, user.id);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const invoicePaid = {
        id: 'evt_invoice_replay',
        type: 'invoice.paid',
        created: 1_700_000_000,
        data: { object: { parent: { subscription_details: { subscription: 'sub_replay' } } } },
      };

      const app = await importWebhooksRoute();

      setUsed(4321);
      const first = await postWebhook(app, invoicePaid);
      expect(first.status).toBe(200);
      expect(findUserByEmail('replay@example.com')!.calls_used).toBe(0);

      // The customer spends quota, then Stripe retries the same invoice.
      setUsed(4321);
      const replay = await postWebhook(app, invoicePaid);
      expect(replay.status).toBe(200);
      // Usage must be untouched: one invoice buys exactly one quota period.
      expect(findUserByEmail('replay@example.com')!.calls_used).toBe(4321);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('evt_invoice_replay'));
      warnSpy.mockRestore();
    });

    it('does not restore the paid plan when subscription.updated arrives after deleted', async () => {
      const user = createUser('ooo@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_ooo', 'sub_ooo');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();

      const deleted = await postWebhook(app, {
        id: 'evt_sub_deleted',
        type: 'customer.subscription.deleted',
        created: 1_700_000_500,
        data: { object: { id: 'sub_ooo', status: 'canceled' } },
      });
      expect(deleted.status).toBe(200);
      expect(findUserByEmail('ooo@example.com')!.plan).toBe('free');

      // Distinct event id, so the ledger lets it through — only the ordering
      // watermark can stop it. Stripe generated it *before* the cancellation.
      const updated = await postWebhook(app, {
        id: 'evt_sub_updated',
        type: 'customer.subscription.updated',
        created: 1_700_000_400,
        data: {
          object: { id: 'sub_ooo', status: 'active', items: { data: [{ price: { id: 'price_pro_monthly' } }] } },
        },
      });
      expect(updated.status).toBe(200);

      const after = findUserByEmail('ooo@example.com')!;
      expect(after.plan).toBe('free');
      expect(after.calls_limit).toBe(500);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('evt_sub_updated'), expect.anything());
      warnSpy.mockRestore();
    });

    it('treats the cancellation as final when the replayed updated carries no newer timestamp', async () => {
      const user = createUser('noclock@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_noclock', 'sub_noclock');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();

      // The payloads from the reproduction harness: neither carries `created`.
      await postWebhook(app, {
        id: 'evt_nc_deleted',
        type: 'customer.subscription.deleted',
        data: { object: { id: 'sub_noclock' } },
      });
      expect(findUserByEmail('noclock@example.com')!.plan).toBe('free');

      await postWebhook(app, {
        id: 'evt_nc_updated',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_noclock', items: { data: [{ price: { id: 'price_pro_monthly' } }] } } },
      });
      expect(findUserByEmail('noclock@example.com')!.plan).toBe('free');
      warnSpy.mockRestore();
    });

    it('still upgrades on a newer subscription.updated after a cancellation', async () => {
      const user = createUser('resub@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_resub', 'sub_resub');

      const app = await importWebhooksRoute();

      await postWebhook(app, {
        id: 'evt_resub_deleted',
        type: 'customer.subscription.deleted',
        created: 1_700_000_500,
        data: { object: { id: 'sub_resub', status: 'canceled' } },
      });
      expect(findUserByEmail('resub@example.com')!.plan).toBe('free');

      // Genuinely newer event: the guard must not freeze the account on free.
      await postWebhook(app, {
        id: 'evt_resub_updated',
        type: 'customer.subscription.updated',
        created: 1_700_000_900,
        data: {
          object: { id: 'sub_resub', status: 'active', items: { data: [{ price: { id: 'price_pro_monthly' } }] } },
        },
      });
      const after = findUserByEmail('resub@example.com')!;
      expect(after.plan).toBe('pro');
      expect(after.calls_limit).toBe(50_000);
    });

    it('releases the claim when processing throws so the Stripe retry is not swallowed', async () => {
      // Money has already changed hands: if the failed delivery kept its claim,
      // Stripe's retry would be dropped as a duplicate and the paying customer
      // would never be provisioned.
      stripeMocks.retrieve.mockRejectedValueOnce(new Error('stripe unavailable'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const event = {
        id: 'evt_retry_me',
        type: 'checkout.session.completed',
        created: 1_700_000_900,
        data: { object: { customer_email: 'retry@example.com', customer: 'cus_retry', subscription: 'sub_retry' } },
      };

      const app = await importWebhooksRoute();

      // Hono turns the thrown error into a 500, which is what makes Stripe retry.
      const failed = await postWebhook(app, event);
      expect(failed.status).toBe(500);
      expect(findUserByEmail('retry@example.com')).toBeNull();

      const { findStripeEvent } = await import('../../src/db');
      expect(findStripeEvent('evt_retry_me')).toBeNull();

      const retried = await postWebhook(app, event);
      expect(retried.status).toBe(200);
      expect(findUserByEmail('retry@example.com')!.plan).toBe('pro');
      expect(findStripeEvent('evt_retry_me')).not.toBeNull();
      errSpy.mockRestore();
    });
  });

  // A branch that answers 200 without provisioning is invisible to Stripe — it
  // never retries a 2xx. These assert the drop leaves a trace naming the event.
  // (An unmapped price id is covered separately below: it fails the delivery
  // rather than dropping it, because a retry can actually fix that one.)
  describe('silent-drop branches are logged', () => {
    it('logs when no local account is linked to a cancelled subscription', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_orphan',
        type: 'customer.subscription.deleted',
        data: { object: { id: 'sub_no_such_user' } },
      });

      expect(res.status).toBe(200);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('evt_orphan'),
        expect.objectContaining({ subId: 'sub_no_such_user' }),
      );
      errSpy.mockRestore();
    });

    it('logs when a paid invoice belongs to a subscription we have no account for', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_orphan_invoice',
        type: 'invoice.paid',
        data: { object: { parent: { subscription_details: { subscription: 'sub_unknown' } } } },
      });

      expect(res.status).toBe(200);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('evt_orphan_invoice'),
        expect.objectContaining({ subId: 'sub_unknown' }),
      );
      errSpy.mockRestore();
    });
  });

  // The switch answered 200 for a type it had no case for, and left no trace of
  // any kind: the drop helpers are only reachable from inside a handled case, so
  // the missing branch was invisible. Stripe reads the 2xx as delivered and
  // never retries, which is why the log line is the whole recovery path.
  describe('an event type with no handler is logged, not silently accepted', () => {
    // Deliberately types this endpoint still has no opinion on. The four that
    // motivated the arm — invoice.payment_failed, charge.refunded,
    // credit_note.created, customer.subscription.paused — are handled now, and
    // asserting the "no handler" line against a handled type would make this
    // test pass for the wrong reason the day someone deleted that handler.
    it('names the type and the event id', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_unhandled_trial',
        type: 'customer.subscription.trial_will_end',
        data: { object: { id: 'sub_trialing' } },
      });

      expect(res.status).toBe(200);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('no handler for customer.subscription.trial_will_end (evt_unhandled_trial)'),
      );
      warnSpy.mockRestore();
    });

    it('logs any other unhandled type the endpoint is subscribed to', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_unhandled_dispute',
        type: 'charge.dispute.created',
        data: { object: { id: 'dp_1' } },
      });

      expect(res.status).toBe(200);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('no handler for charge.dispute.created (evt_unhandled_dispute)'),
      );
      warnSpy.mockRestore();
    });

    it('does not log the unhandled line for a type that has a handler', async () => {
      const user = createUser('handled@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_handled', 'sub_handled');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_handled_invoice',
        type: 'invoice.paid',
        data: { object: { parent: { subscription_details: { subscription: 'sub_handled' } } } },
      });

      expect(res.status).toBe(200);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('no handler for'));
      warnSpy.mockRestore();
    });
  });

  describe('customer.subscription.updated — upgrade vs downgrade', () => {
    it('emails the customer when the plan actually goes up', async () => {
      const user = createUser('goingup@example.com', 'starter');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_up', 'sub_up');
      const { sendUpgradeEmail } = await import('../../src/email/send');
      vi.mocked(sendUpgradeEmail).mockClear();

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_up',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_up', items: { data: [{ price: { id: 'price_pro_monthly' } }] } } },
      });

      expect(res.status).toBe(200);
      expect(findUserByEmail('goingup@example.com')!.plan).toBe('pro');
      expect(sendUpgradeEmail).toHaveBeenCalledWith('goingup@example.com', 'pro');
    });

    it('does not congratulate a mid-period downgrade, and confirms the held ceiling instead', async () => {
      const user = createUser('goingdown@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_down', 'sub_down');
      incrementUsage(user.id, 31_402);
      const { sendDowngradeEmail, sendTierDowngradeEmail, sendUpgradeEmail } = await import('../../src/email/send');
      vi.mocked(sendUpgradeEmail).mockClear();
      vi.mocked(sendDowngradeEmail).mockClear();
      vi.mocked(sendTierDowngradeEmail).mockClear();

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_down',
        type: 'customer.subscription.updated',
        data: {
          object: { id: 'sub_down', items: { data: [{ price: { id: 'price_starter_monthly' } }] } },
        },
      });

      expect(res.status).toBe(200);
      // The plan label converges on the new plan…
      const updated = findUserByEmail('goingdown@example.com');
      expect(updated!.plan).toBe('starter');
      // …the quota ceiling does not, until the next invoice.paid: the customer
      // paid Pro for this period and must not be 429'd on it (ATY-337, pinned
      // end to end in tests/api/plan-downgrade-quota.test.ts).
      expect(updated!.calls_limit).toBe(PLAN_LIMITS.pro);
      // …the customer is not told they were upgraded, and the cancellation email
      // is not reused either: this subscriber is still paying us.
      expect(sendUpgradeEmail).not.toHaveBeenCalled();
      expect(sendDowngradeEmail).not.toHaveBeenCalled();
      // What they get is the step-down confirmation, carrying the ceiling that
      // was actually held (ATY-332). `heldLimit` is the stored column, read
      // before the transition — not PLAN_LIMITS[previousPlan].
      expect(sendTierDowngradeEmail).toHaveBeenCalledWith(
        'goingdown@example.com',
        'starter',
        'pro',
        31_402,
        PLAN_LIMITS.pro,
      );
    });

    // The held ceiling is not always the previous plan's catalogue limit. A
    // Scale subscriber who stepped down to Pro mid-period is labelled `pro`
    // while still holding 200,000; stepping down again in the same period,
    // PLAN_LIMITS[previousPlan] would say 50,000 and understate the customer's
    // own quota by 150,000 renders. The email must print the column.
    it('reports the real held ceiling on a second step-down inside one period', async () => {
      const user = createUser('doublestep@example.com', 'scale');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_ds', 'sub_ds');
      incrementUsage(user.id, 1_204);
      const { sendTierDowngradeEmail } = await import('../../src/email/send');
      vi.mocked(sendTierDowngradeEmail).mockClear();

      const app = await importWebhooksRoute();

      const toPro = await postWebhook(app, {
        id: 'evt_ds_pro',
        type: 'customer.subscription.updated',
        created: 1_700_001_000,
        data: {
          object: { id: 'sub_ds', status: 'active', items: { data: [{ price: { id: 'price_pro_monthly' } }] } },
        },
      });
      expect(toPro.status).toBe(200);
      expect(findUserByEmail('doublestep@example.com')!.calls_limit).toBe(PLAN_LIMITS.scale);

      const toStarter = await postWebhook(app, {
        id: 'evt_ds_starter',
        type: 'customer.subscription.updated',
        created: 1_700_001_100,
        data: {
          object: { id: 'sub_ds', status: 'active', items: { data: [{ price: { id: 'price_starter_monthly' } }] } },
        },
      });
      expect(toStarter.status).toBe(200);

      const after = findUserByEmail('doublestep@example.com');
      expect(after!.plan).toBe('starter');
      expect(after!.calls_limit).toBe(PLAN_LIMITS.scale);
      expect(sendTierDowngradeEmail).toHaveBeenLastCalledWith(
        'doublestep@example.com',
        'starter',
        'pro',
        1_204,
        PLAN_LIMITS.scale,
      );
    });

    // The one path where the "your current quota is not cut today" sentence
    // would be false: invoice.paid has already opened the new period, so
    // deferredCallsLimit applies the drop at once. The quota really did change,
    // the renewal really has happened, and the email has nothing true to say —
    // so it is not sent (ATY-332 §7, option 1).
    it('sends no step-down email when the period is already billed at the new price', async () => {
      const user = createUser('alreadybilled@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_ab', 'sub_ab');
      incrementUsage(user.id, 31_402);
      const { sendDowngradeEmail, sendTierDowngradeEmail, sendUpgradeEmail } = await import('../../src/email/send');
      vi.mocked(sendTierDowngradeEmail).mockClear();
      vi.mocked(sendUpgradeEmail).mockClear();
      vi.mocked(sendDowngradeEmail).mockClear();
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      const app = await importWebhooksRoute();

      // The renewal invoice lands first and opens the new period.
      const invoice = await postWebhook(app, {
        id: 'evt_ab_invoice',
        type: 'invoice.paid',
        created: 1_700_002_000,
        data: { object: { id: 'in_ab', parent: { subscription_details: { subscription: 'sub_ab' } } } },
      });
      expect(invoice.status).toBe(200);

      // The plan switch arrives after it, generated earlier by Stripe's clock.
      const switched = await postWebhook(app, {
        id: 'evt_ab_down',
        type: 'customer.subscription.updated',
        created: 1_700_001_900,
        data: {
          object: { id: 'sub_ab', status: 'active', items: { data: [{ price: { id: 'price_starter_monthly' } }] } },
        },
      });
      expect(switched.status).toBe(200);

      const after = findUserByEmail('alreadybilled@example.com');
      expect(after!.plan).toBe('starter');
      expect(after!.calls_limit).toBe(PLAN_LIMITS.starter);
      expect(after!.calls_used).toBe(0);
      expect(sendTierDowngradeEmail).not.toHaveBeenCalled();
      expect(sendUpgradeEmail).not.toHaveBeenCalled();
      // Kept from `dev`: the cancellation email is not reused here either.
      expect(sendDowngradeEmail).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('already billed at the new price'));
      infoSpy.mockRestore();
    });

    // The two fixes meet here. The event ledger and the ordering watermark
    // decide *whether* the transition applies; the plan comparison decides what
    // the customer is told about it. A downgrade that Stripe re-delivers, or
    // delivers late, must come out of both gates silent — neither a second
    // entitlement change nor a "Plan upgraded!".
    it('is idempotent and still silent when Stripe re-delivers the same downgrade', async () => {
      const user = createUser('replaydown@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_rd', 'sub_rd');
      const { sendUpgradeEmail } = await import('../../src/email/send');
      vi.mocked(sendUpgradeEmail).mockClear();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const downgrade = {
        id: 'evt_rd_down',
        type: 'customer.subscription.updated',
        created: 1_700_000_600,
        data: {
          object: { id: 'sub_rd', status: 'active', items: { data: [{ price: { id: 'price_starter_monthly' } }] } },
        },
      };

      const app = await importWebhooksRoute();

      const first = await postWebhook(app, downgrade);
      expect(first.status).toBe(200);
      expect(findUserByEmail('replaydown@example.com')!.plan).toBe('starter');

      const replay = await postWebhook(app, downgrade);
      expect(replay.status).toBe(200);
      // The ledger claimed the id on the first delivery, so the retry never
      // reaches the handler: same plan, same limit, still no congratulations.
      // The limit is still Pro's because the step-down defers it (ATY-337).
      const after = findUserByEmail('replaydown@example.com');
      expect(after!.plan).toBe('starter');
      expect(after!.calls_limit).toBe(PLAN_LIMITS.pro);
      expect(sendUpgradeEmail).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('evt_rd_down'));
      warnSpy.mockRestore();
    });

    it('neither applies nor announces a downgrade that arrives after a newer upgrade', async () => {
      const user = createUser('lateDown@example.com', 'starter');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_ld', 'sub_ld');
      const { sendUpgradeEmail } = await import('../../src/email/send');
      vi.mocked(sendUpgradeEmail).mockClear();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();

      const upgrade = await postWebhook(app, {
        id: 'evt_ld_up',
        type: 'customer.subscription.updated',
        created: 1_700_000_900,
        data: {
          object: { id: 'sub_ld', status: 'active', items: { data: [{ price: { id: 'price_pro_monthly' } }] } },
        },
      });
      expect(upgrade.status).toBe(200);
      expect(findUserByEmail('lateDown@example.com')!.plan).toBe('pro');
      expect(sendUpgradeEmail).toHaveBeenCalledTimes(1);

      // Distinct event id, so the ledger lets it through — only the watermark
      // can stop it. Stripe generated it *before* the upgrade.
      const late = await postWebhook(app, {
        id: 'evt_ld_down',
        type: 'customer.subscription.updated',
        created: 1_700_000_400,
        data: {
          object: { id: 'sub_ld', status: 'active', items: { data: [{ price: { id: 'price_starter_monthly' } }] } },
        },
      });
      expect(late.status).toBe(200);

      const after = findUserByEmail('lateDown@example.com')!;
      expect(after.plan).toBe('pro');
      expect(after.calls_limit).toBe(PLAN_LIMITS.pro);
      // Still exactly the one upgrade email from the event that really applied.
      expect(sendUpgradeEmail).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('evt_ld_down'), expect.anything());
      warnSpy.mockRestore();
    });
  });

  it('returns 500 when Stripe is not configured', async () => {
    // No vi.resetModules(): the handler reads STRIPE_SECRET_KEY per request, and
    // resetting would give the route a second `file::memory:` database.
    delete process.env.STRIPE_SECRET_KEY;
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, { type: 'test' });
    expect(res.status).toBe(500);
  });
});

// The Scale tier is the only self-serve price whose checkout was added after the
// entitlement side already shipped, so these lock down that the price id
// configured as STRIPE_PRICE_SCALE actually provisions the `scale` plan. If the
// env var and the Payment Link's price ever drift apart, these fail.
describe('POST /webhooks/stripe — Scale tier provisioning', () => {
  it('provisions a new Scale customer with the scale plan and its 200k limit', async () => {
    stripeSubscription.priceId = 'price_scale_monthly';
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'scale@example.com',
          customer: 'cus_scale',
          subscription: 'sub_scale',
        },
      },
    });

    expect(res.status).toBe(200);
    const user = findUserByEmail('scale@example.com');
    expect(user).not.toBeNull();
    expect(user!.plan).toBe('scale');
    expect(user!.stripe_subscription_id).toBe('sub_scale');
    // The entitlement the tier is sold on.
    expect(PLAN_LIMITS[user!.plan as Plan]).toBe(200_000);
    // A Scale customer must leave checkout with a usable key.
    expect(findApiKeyByEmail('scale@example.com')).not.toBeNull();
  });

  it('upgrades an existing Pro subscriber to scale on subscription.updated', async () => {
    const user = createUser('upgrade@example.com', 'pro');
    createApiKey(user.id);
    updateStripeInfo(user.id, 'cus_up', 'sub_up');

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_up',
          items: { data: [{ price: { id: 'price_scale_monthly' } }] },
        },
      },
    });

    expect(res.status).toBe(200);
    expect(findUserByEmail('upgrade@example.com')!.plan).toBe('scale');
  });

  it('does not provision when the price id is not one of the configured tiers', async () => {
    // Guards the failure mode behind a mis-set STRIPE_PRICE_SCALE: Stripe has
    // charged the card and getPlanFromPriceId returns null. We must not answer
    // 200 — see the unmapped-price-id suite below for the full contract.
    stripeSubscription.priceId = 'price_not_configured';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'unmapped@example.com',
          customer: 'cus_unmapped',
          subscription: 'sub_unmapped',
        },
      },
    });

    expect(res.status).toBe(500);
    expect(findUserByEmail('unmapped@example.com')).toBeNull();
    errSpy.mockRestore();
  });
});

// A 2xx tells Stripe the event was handled, so it never retries and the
// delivery looks green in the dashboard. Every branch that cannot provision
// must therefore be loud, and the ones a retry could fix must be non-2xx.
describe('POST /webhooks/stripe — an unmapped price id is never a silent 200', () => {
  it('fails the delivery and logs the price id on checkout.session.completed', async () => {
    stripeSubscription.priceId = 'price_archived_and_recreated';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_unmapped_checkout',
      data: {
        object: {
          customer_email: 'charged@example.com',
          customer: 'cus_charged',
          subscription: 'sub_charged',
        },
      },
    });

    // Non-2xx so Stripe retries with backoff and surfaces a failed delivery.
    expect(res.status).toBe(500);
    expect(findUserByEmail('charged@example.com')).toBeNull();

    const logged = errSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).toContain('checkout.session.completed');
    expect(logged).toContain('evt_unmapped_checkout');
    expect(logged).toContain('price_archived_and_recreated');
    errSpy.mockRestore();
  });

  it('fails the delivery and logs the price id on customer.subscription.updated', async () => {
    // The branch the original report missed: the same mapping guards plan
    // changes, so a drifted price id freezes an existing paying subscriber on
    // their old entitlement with nothing to show for it.
    const user = createUser('frozen@example.com', 'starter');
    createApiKey(user.id);
    updateStripeInfo(user.id, 'cus_frozen', 'sub_frozen');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'customer.subscription.updated',
      id: 'evt_unmapped_update',
      data: {
        object: {
          id: 'sub_frozen',
          items: { data: [{ price: { id: 'price_renamed_pro' } }] },
        },
      },
    });

    expect(res.status).toBe(500);
    // The entitlement is unchanged, which is exactly why this must be loud.
    expect(findUserByEmail('frozen@example.com')!.plan).toBe('starter');

    const logged = errSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).toContain('customer.subscription.updated');
    expect(logged).toContain('evt_unmapped_update');
    expect(logged).toContain('price_renamed_pro');
    expect(logged).toContain('sub_frozen');
    errSpy.mockRestore();
  });

  it('processes the retry after a 500 instead of swallowing it as a duplicate', async () => {
    // The 500 only helps if the event ledger lets the same event id through
    // again: the failed delivery must release its claim.
    const app = await importWebhooksRoute();
    const event = {
      type: 'checkout.session.completed',
      id: 'evt_unmapped_then_fixed',
      data: {
        object: {
          customer_email: 'fixed@example.com',
          customer: 'cus_fixed',
          subscription: 'sub_fixed',
        },
      },
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    stripeSubscription.priceId = 'price_not_configured';
    expect((await postWebhook(app, event)).status).toBe(500);
    expect(findUserByEmail('fixed@example.com')).toBeFalsy();

    // The operator fixes the env var; Stripe retries the same event id.
    stripeSubscription.priceId = 'price_pro_monthly';
    expect((await postWebhook(app, event)).status).toBe(200);
    expect(findUserByEmail('fixed@example.com')!.plan).toBe('pro');
    errSpy.mockRestore();
  });

  it('is idempotent on the retry Stripe will now send', async () => {
    // The whole premise of returning non-2xx is that replaying the event is
    // safe. Prove it: the same checkout delivered twice converges on one user,
    // one plan, one api key.
    const app = await importWebhooksRoute();
    const event = {
      type: 'checkout.session.completed',
      id: 'evt_retried',
      data: {
        object: {
          customer_email: 'retried@example.com',
          customer: 'cus_retried',
          subscription: 'sub_retried',
        },
      },
    };

    expect((await postWebhook(app, event)).status).toBe(200);
    const first = findUserByEmail('retried@example.com');
    const firstKey = findApiKeyByEmail('retried@example.com');

    expect((await postWebhook(app, event)).status).toBe(200);
    const second = findUserByEmail('retried@example.com');

    expect(second!.id).toBe(first!.id);
    expect(second!.plan).toBe('pro');
    expect(second!.stripe_subscription_id).toBe('sub_retried');
    // A second key would silently double the account's credentials.
    expect(findApiKeyByEmail('retried@example.com')!.key).toBe(firstKey!.key);
  });

  it('logs, but still answers 200, when the session has no subscription', async () => {
    // A retry cannot conjure a subscription out of a one-off payment session,
    // so this one stays 2xx — but it may never be silent.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_no_subscription',
      data: { object: { customer_email: 'oneoff@example.com', customer: 'cus_oneoff' } },
    });

    expect(res.status).toBe(200);
    expect(findUserByEmail('oneoff@example.com')).toBeNull();

    const logged = errSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).toContain('evt_no_subscription');
    expect(logged).toContain('subscription=absent');
    errSpy.mockRestore();
  });

  it('treats an unset STRIPE_PRICE_* as unmapped rather than matching the empty id', async () => {
    // The original mapping built its keys straight from the env vars, so an
    // unset var inserted a `''` key — indistinguishable from a wrong value.
    delete process.env.STRIPE_PRICE_SCALE;
    stripeSubscription.priceId = '';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_empty_price',
      data: {
        object: {
          customer_email: 'emptyprice@example.com',
          customer: 'cus_empty',
          subscription: 'sub_empty',
        },
      },
    });

    expect(res.status).toBe(500);
    expect(findUserByEmail('emptyprice@example.com')).toBeNull();
    errSpy.mockRestore();
  });
});

// A log line is a notification; it is not a recovery path. Fly's retention is
// shorter than the gap between a card being charged and the customer noticing
// they have no key, so a drop that exists only in the log is unrecoverable by
// the time anyone looks for it. These lock the row that outlives the log.
describe('POST /webhooks/stripe — a dropped paid event is persisted, not only logged', () => {
  let errSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errSpy.mockRestore();
  });

  it('records a checkout session that carries no subscription', async () => {
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_orphan_no_sub',
      data: { object: { customer_email: 'oneoff@example.com', customer: 'cus_oneoff' } },
    });

    // Still 2xx: no retry can turn a one-off payment into a subscription.
    expect(res.status).toBe(200);
    expect(findUserByEmail('oneoff@example.com')).toBeNull();

    const row = findOrphanedStripeEvent('evt_orphan_no_sub');
    expect(row).not.toBeNull();
    expect(row!.reason).toBe('missing_subscription');
    expect(row!.event_type).toBe('checkout.session.completed');
    expect(row!.stripe_customer_id).toBe('cus_oneoff');
    expect(row!.stripe_subscription_id).toBeNull();
  });

  it('records a subscription checkout that carries no identity to provision', async () => {
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_orphan_no_identity',
      data: { object: { customer: 'cus_anon', subscription: 'sub_anon' } },
    });

    expect(res.status).toBe(200);

    const row = findOrphanedStripeEvent('evt_orphan_no_identity');
    expect(row).not.toBeNull();
    // A subscription exists, so this one *is* replayable once the buyer is
    // matched in Stripe — which is the whole reason the reason is stored.
    expect(row!.reason).toBe('missing_email');
    expect(row!.stripe_subscription_id).toBe('sub_anon');
  });

  it('records an unmapped price id on checkout, with the id that did not map', async () => {
    stripeSubscription.priceId = 'price_archived_and_recreated';

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_orphan_unmapped',
      data: {
        object: {
          customer_email: 'charged@example.com',
          customer: 'cus_charged',
          subscription: 'sub_charged',
        },
      },
    });

    // Non-2xx on purpose (this drop *is* fixable, so Stripe should retry), but
    // the retries all hit the same unmapped id and Stripe eventually gives up.
    expect(res.status).toBe(500);
    expect(findUserByEmail('charged@example.com')).toBeNull();

    const row = findOrphanedStripeEvent('evt_orphan_unmapped');
    expect(row).not.toBeNull();
    expect(row!.reason).toBe('unknown_price_id');
    expect(row!.price_id).toBe('price_archived_and_recreated');
    expect(row!.stripe_subscription_id).toBe('sub_charged');
  });

  it('records an unmapped price id on a plan change, which freezes a paying subscriber', async () => {
    const user = createUser('frozen@example.com', 'starter');
    updateStripeInfo(user.id, 'cus_frozen', 'sub_frozen');

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'customer.subscription.updated',
      id: 'evt_orphan_frozen',
      data: { object: { id: 'sub_frozen', items: { data: [{ price: { id: 'price_renamed_pro' } }] } } },
    });

    expect(res.status).toBe(500);
    expect(findUserByEmail('frozen@example.com')!.plan).toBe('starter');

    const row = findOrphanedStripeEvent('evt_orphan_frozen');
    expect(row).not.toBeNull();
    expect(row!.reason).toBe('unknown_price_id');
    expect(row!.price_id).toBe('price_renamed_pro');
    expect(row!.stripe_subscription_id).toBe('sub_frozen');
  });

  it('converges on one row when Stripe retries the same failed delivery', async () => {
    stripeSubscription.priceId = 'price_archived_and_recreated';
    const app = await importWebhooksRoute();
    const event = {
      type: 'checkout.session.completed',
      id: 'evt_orphan_retried',
      data: {
        object: {
          customer_email: 'retried@example.com',
          customer: 'cus_retried',
          subscription: 'sub_retried',
        },
      },
    };

    // The 500 releases the event claim, so the retry is genuinely reprocessed
    // rather than short-circuited as a duplicate — which is exactly the path
    // that would double the row if the primary key were not doing its job.
    expect((await postWebhook(app, event)).status).toBe(500);
    expect((await postWebhook(app, event)).status).toBe(500);

    expect(countOrphanedStripeEvents()).toBe(1);
    expect(findOrphanedStripeEvent('evt_orphan_retried')!.reason).toBe('unknown_price_id');
  });

  it('stores no customer email, in the row or in the log', async () => {
    stripeSubscription.priceId = 'price_archived_and_recreated';
    const app = await importWebhooksRoute();
    await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_orphan_privacy',
      data: {
        object: {
          customer_email: 'private@example.com',
          customer: 'cus_private',
          subscription: 'sub_private',
        },
      },
    });

    // No PII in event properties: the customer id resolves to the same person
    // for anyone entitled to look, and does so without putting an address in
    // the log stream or in a table read by ops.
    const stored = JSON.stringify(listOrphanedStripeEvents());
    expect(stored).not.toContain('private@example.com');

    const logged = errSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).toContain('evt_orphan_privacy');
    expect(logged).not.toContain('private@example.com');
  });

  it('names the buyer by id, not by email, when the subscription cannot be retrieved', async () => {
    // This branch runs after the card is charged and is the one place the
    // handler used to print the buyer's address into the log stream. The ids it
    // prints instead resolve to the same person for anyone entitled to look.
    stripeMocks.retrieve.mockRejectedValueOnce(new Error('stripe is down'));

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_retrieve_failed',
      data: {
        object: {
          customer_email: 'leaked@example.com',
          customer: 'cus_leak',
          subscription: 'sub_leak',
        },
      },
    });

    // Still non-2xx: a Stripe outage is exactly what a retry fixes.
    expect(res.status).toBe(500);

    const logged = errSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).toContain('evt_retrieve_failed');
    expect(logged).toContain('cus_leak');
    expect(logged).not.toContain('leaked@example.com');
  });

  it('does not record an event it provisioned successfully', async () => {
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      id: 'evt_orphan_none',
      data: {
        object: {
          customer_email: 'happy@example.com',
          customer: 'cus_happy',
          subscription: 'sub_happy',
        },
      },
    });

    expect(res.status).toBe(200);
    expect(findUserByEmail('happy@example.com')!.plan).toBe('pro');
    expect(countOrphanedStripeEvents()).toBe(0);
  });
});

/**
 * The dunning, refund and pause branches (ATY-23).
 *
 * Before these arms existed every event below fell out of the switch and
 * answered `200 ok`, so a customer whose renewal was declined kept full paid
 * entitlement until Stripe's own dunning eventually cancelled the subscription —
 * weeks, by default — and a refunded customer kept it indefinitely.
 *
 * The policy these tests encode was ruled by the Growth Lead on ATY-23. The
 * load-bearing assertion in each case is the `plan` column, because that is what
 * the quota middleware reads.
 */
describe('POST /webhooks/stripe — payment failure, refund and pause', () => {
  // Stripe sends unix seconds. Fixed, increasing values keep the ordering
  // watermark in applySubscriptionTransition deterministic across the sequences
  // below, where two events land on the same user.
  const T0 = 1_780_000_000;

  describe('invoice.payment_failed — the dunning window', () => {
    it('keeps the paid tier while Stripe is still retrying, then recovers on payment', async () => {
      const user = createUser('declined@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_declined', 'sub_declined');
      const { findUserById, getDb } = await import('../../src/db');
      getDb().prepare('UPDATE users SET calls_used = 7000 WHERE id = ?').run(user.id);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const declined = await postWebhook(app, {
        id: 'evt_declined_retrying',
        type: 'invoice.payment_failed',
        created: T0,
        data: {
          object: {
            id: 'in_declined',
            next_payment_attempt: T0 + 86_400,
            parent: { subscription_details: { subscription: 'sub_declined' } },
          },
        },
      });

      // A card that merely expired recovers on Stripe's own retry a meaningful
      // share of the time. Dropping entitlement on the first decline churns
      // those customers for nothing.
      expect(declined.status).toBe(200);
      expect(findUserById(user.id)!.plan).toBe('pro');
      expect(findUserById(user.id)!.calls_limit).toBe(PLAN_LIMITS.pro);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('entitlement kept on "pro"'));

      // The retry succeeds: the customer is back, and invoice.paid gives them
      // the fresh quota period they have now paid for.
      const recovered = await postWebhook(app, {
        id: 'evt_declined_recovered',
        type: 'invoice.paid',
        created: T0 + 86_400,
        data: { object: { parent: { subscription_details: { subscription: 'sub_declined' } } } },
      });

      expect(recovered.status).toBe(200);
      const after = findUserById(user.id)!;
      expect(after.plan).toBe('pro');
      expect(after.calls_used).toBe(0);
      warnSpy.mockRestore();
    });

    it('drops to free once Stripe has exhausted its retries, and stays there when the subscription is cancelled', async () => {
      const user = createUser('exhausted@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_exhausted', 'sub_exhausted');
      const { findUserById } = await import('../../src/db');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const exhausted = await postWebhook(app, {
        id: 'evt_dunning_exhausted',
        type: 'invoice.payment_failed',
        created: T0,
        data: {
          object: {
            id: 'in_exhausted',
            next_payment_attempt: null,
            parent: { subscription_details: { subscription: 'sub_exhausted' } },
          },
        },
      });

      // next_payment_attempt === null is the exact point at which the money is
      // definitively not coming. Everything past it is paid volume served free.
      expect(exhausted.status).toBe(200);
      const dropped = findUserById(user.id)!;
      expect(dropped.plan).toBe('free');
      expect(dropped.calls_limit).toBe(PLAN_LIMITS.free);
      expect(dropped.stripe_subscription_status).toBe('unpaid');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('exhausted its retries'));

      // Stripe's own dunning finishes the job some days later. Entitlement must
      // converge, not bounce.
      const cancelled = await postWebhook(app, {
        id: 'evt_dunning_cancelled',
        type: 'customer.subscription.deleted',
        created: T0 + 604_800,
        data: { object: { id: 'sub_exhausted' } },
      });

      expect(cancelled.status).toBe(200);
      expect(findUserById(user.id)!.plan).toBe('free');
      expect(findUserById(user.id)!.stripe_subscription_status).toBe('canceled');
      warnSpy.mockRestore();
    });

    it('does not resurrect the paid plan if a stale decline arrives after the cancellation', async () => {
      const user = createUser('outoforder@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_ooo', 'sub_ooo');
      const { findUserById } = await import('../../src/db');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      await postWebhook(app, {
        id: 'evt_ooo_cancel',
        type: 'customer.subscription.deleted',
        created: T0 + 1000,
        data: { object: { id: 'sub_ooo' } },
      });
      // Delivered late, created earlier, and carrying a retry date — the one
      // ordering that could have put a cancelled customer back on "pro".
      const late = await postWebhook(app, {
        id: 'evt_ooo_declined',
        type: 'invoice.payment_failed',
        created: T0,
        data: {
          object: {
            id: 'in_ooo',
            next_payment_attempt: T0 + 86_400,
            parent: { subscription_details: { subscription: 'sub_ooo' } },
          },
        },
      });

      expect(late.status).toBe(200);
      expect(findUserById(user.id)!.plan).toBe('free');
      warnSpy.mockRestore();
    });

    it('does not resurrect the paid plan from a same-second subscription update', async () => {
      const user = createUser('sametick@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_sametick', 'sub_sametick');
      const { findUserById } = await import('../../src/db');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      await postWebhook(app, {
        id: 'evt_sametick_failed',
        type: 'invoice.payment_failed',
        created: T0,
        data: {
          object: { next_payment_attempt: null, parent: { subscription_details: { subscription: 'sub_sametick' } } },
        },
      });
      // Stamped the same second, so the ordering watermark cannot separate them.
      // "unpaid" has to win the tie: losing a paid plan we should have kept is
      // recoverable from the next event Stripe sends, handing out paid volume
      // for free is not.
      const sameTick = await postWebhook(app, {
        id: 'evt_sametick_active',
        type: 'customer.subscription.updated',
        created: T0,
        data: {
          object: {
            id: 'sub_sametick',
            status: 'active',
            items: { data: [{ price: { id: 'price_pro_monthly' } }] },
          },
        },
      });

      expect(sameTick.status).toBe(200);
      expect(findUserById(user.id)!.plan).toBe('free');
      warnSpy.mockRestore();
    });

    it('logs and answers 200 when no account is linked to the declined subscription', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_declined_orphan',
        type: 'invoice.payment_failed',
        created: T0,
        data: {
          object: { next_payment_attempt: null, parent: { subscription_details: { subscription: 'sub_nobody' } } },
        },
      });

      expect(res.status).toBe(200);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('evt_declined_orphan'),
        expect.objectContaining({ subId: 'sub_nobody' }),
      );
      errSpy.mockRestore();
    });
  });

  describe('charge.refunded — entitlement goes with the money', () => {
    it('drops a fully refunded customer to free immediately', async () => {
      const user = createUser('refunded@example.com', 'scale');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_refunded', 'sub_refunded');
      const { findUserById } = await import('../../src/db');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_refund_full',
        type: 'charge.refunded',
        created: T0,
        data: { object: { id: 'ch_full', customer: 'cus_refunded', amount: 9900, amount_refunded: 9900 } },
      });

      expect(res.status).toBe(200);
      const after = findUserById(user.id)!;
      expect(after.plan).toBe('free');
      expect(after.calls_limit).toBe(PLAN_LIMITS.free);
      expect(after.stripe_subscription_status).toBe('refunded');
      warnSpy.mockRestore();
    });

    it('leaves entitlement alone on a partial refund', async () => {
      const user = createUser('partial@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_partial', 'sub_partial');
      const { findUserById } = await import('../../src/db');
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_refund_partial',
        type: 'charge.refunded',
        created: T0,
        data: { object: { id: 'ch_partial', customer: 'cus_partial', amount: 3900, amount_refunded: 300 } },
      });

      // A proration credit is an adjustment, not a withdrawal. Revoking a paying
      // customer's access over €3 would be worse than the bug this arm fixes.
      expect(res.status).toBe(200);
      expect(findUserById(user.id)!.plan).toBe('pro');
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('partial refund'));
      infoSpy.mockRestore();
    });

    it('logs and answers 200 when the refunded charge belongs to no local account', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_refund_orphan',
        type: 'charge.refunded',
        created: T0,
        data: { object: { id: 'ch_orphan', customer: 'cus_nobody', amount: 1000, amount_refunded: 1000 } },
      });

      expect(res.status).toBe(200);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('evt_refund_orphan'),
        expect.objectContaining({ customerId: 'cus_nobody' }),
      );
      errSpy.mockRestore();
    });
  });

  describe('credit_note.created — the other half of a refund', () => {
    it('drops to free when the credit note covers the whole invoice', async () => {
      const user = createUser('credited@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_credited', 'sub_credited');
      stripeMocks.invoiceRetrieve.mockResolvedValue({ id: 'in_credited', total: 3900 });
      const { findUserById } = await import('../../src/db');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_credit_full',
        type: 'credit_note.created',
        created: T0,
        data: { object: { id: 'cn_full', customer: 'cus_credited', invoice: 'in_credited', total: 3900 } },
      });

      expect(res.status).toBe(200);
      expect(stripeMocks.invoiceRetrieve).toHaveBeenCalledWith('in_credited');
      expect(findUserById(user.id)!.plan).toBe('free');
      warnSpy.mockRestore();
    });

    it('leaves entitlement alone when the credit note covers only part of the invoice', async () => {
      const user = createUser('partialcredit@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_partialcredit', 'sub_partialcredit');
      stripeMocks.invoiceRetrieve.mockResolvedValue({ id: 'in_partialcredit', total: 3900 });
      const { findUserById } = await import('../../src/db');
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_credit_partial',
        type: 'credit_note.created',
        created: T0,
        data: { object: { id: 'cn_partial', customer: 'cus_partialcredit', invoice: 'in_partialcredit', total: 500 } },
      });

      expect(res.status).toBe(200);
      expect(findUserById(user.id)!.plan).toBe('pro');
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('partial credit'));
      infoSpy.mockRestore();
    });

    it('fails the delivery rather than guessing when the invoice cannot be retrieved', async () => {
      const user = createUser('creditfail@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_creditfail', 'sub_creditfail');
      stripeMocks.invoiceRetrieve.mockRejectedValue(new Error('stripe unavailable'));
      const { findStripeEvent, findUserById } = await import('../../src/db');
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_credit_unreachable',
        type: 'credit_note.created',
        created: T0,
        data: { object: { id: 'cn_unreachable', customer: 'cus_creditfail', invoice: 'in_unreachable', total: 3900 } },
      });

      // Non-2xx so Stripe retries, and the claim is released so the retry is
      // processed rather than swallowed as a duplicate. Entitlement is left
      // alone meanwhile: the safe direction of a transport error is to keep
      // serving someone who may still be paying.
      expect(res.status).toBe(500);
      expect(findStripeEvent('evt_credit_unreachable')).toBeNull();
      expect(findUserById(user.id)!.plan).toBe('pro');
      errSpy.mockRestore();
    });
  });

  describe('customer.subscription.paused / resumed', () => {
    it('drops to free for the pause and restores the tier on resume', async () => {
      const user = createUser('paused@example.com', 'pro');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_paused', 'sub_paused');
      const { findUserById } = await import('../../src/db');
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const paused = await postWebhook(app, {
        id: 'evt_paused',
        type: 'customer.subscription.paused',
        created: T0,
        data: { object: { id: 'sub_paused', status: 'paused' } },
      });

      expect(paused.status).toBe(200);
      expect(findUserById(user.id)!.plan).toBe('free');
      expect(findUserById(user.id)!.stripe_subscription_status).toBe('paused');

      // The plan to restore is derived from the price id the resume event
      // carries, not from a remembered value that could have gone stale while
      // the pause lasted.
      const resumed = await postWebhook(app, {
        id: 'evt_resumed',
        type: 'customer.subscription.resumed',
        created: T0 + 2_592_000,
        data: {
          object: {
            id: 'sub_paused',
            status: 'active',
            items: { data: [{ price: { id: 'price_pro_monthly' } }] },
          },
        },
      });

      expect(resumed.status).toBe(200);
      const after = findUserById(user.id)!;
      expect(after.plan).toBe('pro');
      expect(after.calls_limit).toBe(PLAN_LIMITS.pro);
      expect(after.stripe_subscription_status).toBe('active');
      infoSpy.mockRestore();
    });

    it('fails the delivery when a resumed subscription carries an unmapped price id', async () => {
      const user = createUser('resumedrift@example.com', 'free');
      createApiKey(user.id);
      updateStripeInfo(user.id, 'cus_resumedrift', 'sub_resumedrift');
      const { findOrphanedStripeEvent, findUserById } = await import('../../src/db');
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const app = await importWebhooksRoute();
      const res = await postWebhook(app, {
        id: 'evt_resume_drift',
        type: 'customer.subscription.resumed',
        created: T0,
        data: {
          object: {
            id: 'sub_resumedrift',
            status: 'active',
            items: { data: [{ price: { id: 'price_renamed_in_stripe' } }] },
          },
        },
      });

      // A drifted price id here means a customer who has resumed paying is stuck
      // on free. That is retryable and worth retrying, so it is a 500 and a row,
      // not a silent 200.
      expect(res.status).toBe(500);
      expect(findUserById(user.id)!.plan).toBe('free');
      expect(findOrphanedStripeEvent('evt_resume_drift')?.price_id).toBe('price_renamed_in_stripe');
      errSpy.mockRestore();
    });
  });

  it('converges when Stripe re-delivers a refund it has already applied', async () => {
    const user = createUser('replayrefund@example.com', 'pro');
    createApiKey(user.id);
    updateStripeInfo(user.id, 'cus_replayrefund', 'sub_replayrefund');
    const { findUserById } = await import('../../src/db');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const app = await importWebhooksRoute();
    const refund = {
      id: 'evt_refund_replay',
      type: 'charge.refunded',
      created: T0,
      data: { object: { id: 'ch_replay', customer: 'cus_replayrefund', amount: 3900, amount_refunded: 3900 } },
    };

    expect((await postWebhook(app, refund)).status).toBe(200);
    expect((await postWebhook(app, refund)).status).toBe(200);
    expect(findUserById(user.id)!.plan).toBe('free');
    warnSpy.mockRestore();
  });
});

// Checkout is started by static Stripe Payment Links, so the only identity that
// crosses back into `checkout.session.completed` is what we put on the URL. The
// expensive failure is silent: a paying customer is provisioned a *second*
// account because they paid with a different email, and nothing in the system
// reports an error. These lock the resolution order that prevents it.
describe('POST /webhooks/stripe — checkout identity (client_reference_id)', () => {
  // vi.resetModules() detaches this file's static `src/db` import from the one
  // the route resolves — two different in-memory databases. Reset deliberately
  // and read the db through the same fresh module graph the route gets. Keep this
  // describe last: blocks after it would hit the detached graph.
  let db: typeof import('../../src/db');

  beforeEach(async () => {
    vi.resetModules();
    db = await import('../../src/db');
  });

  function countUsers(): number {
    return (db.getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  }

  it('upgrades the referenced account in place when the Stripe email differs', async () => {
    const user = db.createUser('dev@acme.com', 'free');
    const originalKey = db.createApiKey(user.id);

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          // The company card is on the billing address, which never signed up.
          customer_email: 'billing@acme.com',
          client_reference_id: user.id,
          customer: 'cus_acme',
          subscription: 'sub_acme',
        },
      },
    });

    expect(res.status).toBe(200);

    // The account the developer actually uses is the one that got upgraded.
    const upgraded = db.findUserById(user.id);
    expect(upgraded!.plan).toBe('pro');
    expect(upgraded!.email).toBe('dev@acme.com');
    expect(upgraded!.stripe_customer_id).toBe('cus_acme');
    expect(upgraded!.stripe_subscription_id).toBe('sub_acme');

    // No shadow account, and no second key for the payer's address.
    expect(countUsers()).toBe(1);
    expect(db.findUserByEmail('billing@acme.com')).toBeNull();
    const keys = db.listApiKeysByUserId(user.id);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.key).toBe(originalKey.key);

    // The key is emailed to the account, never to the billing address.
    const { sendWelcomeEmail } = await import('../../src/email/send');
    expect(sendWelcomeEmail).toHaveBeenCalledWith('dev@acme.com', originalKey.key, 'pro');
  });

  it('converges when Stripe re-delivers the same event', async () => {
    const user = db.createUser('retry@acme.com', 'free');
    const originalKey = db.createApiKey(user.id);

    const app = await importWebhooksRoute();
    const event = {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'billing@acme.com',
          client_reference_id: user.id,
          customer: 'cus_retry',
          subscription: 'sub_retry',
        },
      },
    };

    expect((await postWebhook(app, event)).status).toBe(200);
    expect((await postWebhook(app, event)).status).toBe(200);

    expect(countUsers()).toBe(1);
    const keys = db.listApiKeysByUserId(user.id);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.key).toBe(originalKey.key);
    expect(db.findUserById(user.id)!.plan).toBe('pro');
  });

  it('still resolves by email when no client_reference_id is present', async () => {
    // The anonymous purchase from the public pricing page. Must keep working.
    const user = db.createUser('anon@example.com', 'free');
    db.createApiKey(user.id);

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'anon@example.com',
          customer: 'cus_anon',
          subscription: 'sub_anon',
        },
      },
    });

    expect(res.status).toBe(200);
    expect(countUsers()).toBe(1);
    const updated = db.findUserByEmail('anon@example.com');
    expect(updated!.id).toBe(user.id);
    expect(updated!.plan).toBe('pro');
    expect(updated!.stripe_customer_id).toBe('cus_anon');
    expect(db.listApiKeysByUserId(user.id)).toHaveLength(1);
  });

  it('falls back to the email join when the client_reference_id is unknown', async () => {
    // A stale upgrade link, or a deleted account. We must not drop the sale.
    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'stale@example.com',
          client_reference_id: 'b9f0a3d4-0000-4000-8000-000000000000',
          customer: 'cus_stale',
          subscription: 'sub_stale',
        },
      },
    });

    expect(res.status).toBe(200);
    const created = db.findUserByEmail('stale@example.com');
    expect(created).not.toBeNull();
    expect(created!.plan).toBe('pro');
    expect(db.findApiKeyByEmail('stale@example.com')).not.toBeNull();
  });

  it('provisions by client_reference_id even when Stripe reports no email', async () => {
    const user = db.createUser('noemail@acme.com', 'free');
    db.createApiKey(user.id);

    const app = await importWebhooksRoute();
    const res = await postWebhook(app, {
      type: 'checkout.session.completed',
      data: {
        object: {
          client_reference_id: user.id,
          customer: 'cus_noemail',
          subscription: 'sub_noemail',
        },
      },
    });

    expect(res.status).toBe(200);
    expect(db.findUserById(user.id)!.plan).toBe('pro');
    expect(countUsers()).toBe(1);
  });
});
