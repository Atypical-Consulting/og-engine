import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ATY-337 — a mid-period plan downgrade must not strand a paying customer.
 *
 * Everything between the webhook and the 429 is real here: the real
 * `webhooksRoute`, the real `users` writes, the real `quotaGate()` and the real
 * `/render` handler. Only Stripe's signature check and the email
 * provider are doubled, because neither is on the path under test. Stubbing the
 * db or the middleware would delete the bug — it only exists in how they meet.
 */
const stripeMocks = vi.hoisted(() => ({ constructEventAsync: vi.fn() }));

vi.mock('stripe', () => ({
  // biome-ignore lint/complexity/useArrowFunction: function keyword required for `new Stripe()` constructor mock
  default: vi.fn().mockImplementation(function () {
    return {
      webhooks: { constructEventAsync: stripeMocks.constructEventAsync },
      subscriptions: { retrieve: vi.fn() },
    };
  }),
}));

vi.mock('../../src/email/send', () => ({
  sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
  sendUpgradeEmail: vi.fn().mockResolvedValue(undefined),
  sendDowngradeEmail: vi.fn().mockResolvedValue(undefined),
  sendTierDowngradeEmail: vi.fn().mockResolvedValue(undefined),
}));

const { webhooksRoute } = await import('../../src/api/webhooks');
const { renderRoute } = await import('../../src/api/render');
const { registerFonts } = await import('../../src/engine/fonts');
const { closeDb, createApiKey, createUser, findUserById, incrementUsage, PLAN_LIMITS, updateStripeInfo } = await import(
  '../../src/db'
);
const { authMiddleware, quotaGate, usageTracking } = await import('../../src/middleware/auth');

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Stripe timestamps, in the order Stripe generated them. */
const T_DOWNGRADE = 1_767_200_000;
const T_RENEWAL_INVOICE = 1_767_200_060;

beforeAll(async () => {
  await registerFonts(join(__dirname, '..', '..', 'fonts'));
});

beforeEach(() => {
  stripeMocks.constructEventAsync.mockReset();
  stripeMocks.constructEventAsync.mockImplementation(async (body: string) => JSON.parse(body));

  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.STRIPE_SECRET_KEY = 'sk_test_123';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_123';
  process.env.STRIPE_PRICE_STARTER = 'price_starter_monthly';
  process.env.STRIPE_PRICE_PRO = 'price_pro_monthly';
  process.env.STRIPE_PRICE_SCALE = 'price_scale_monthly';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_PRICE_STARTER;
  delete process.env.STRIPE_PRICE_PRO;
  delete process.env.STRIPE_PRICE_SCALE;
});

/** Mirrors the `/render` stack in src/index.ts. */
function renderApp() {
  const app = new Hono();
  app.use('/render', authMiddleware(), quotaGate(), usageTracking('/render'));
  app.route('/', renderRoute);
  return app;
}

function webhookApp() {
  const app = new Hono();
  app.route('/', webhooksRoute);
  return app;
}

function postWebhook(app: Hono, event: object) {
  return app.request('/webhooks/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': 'test_sig' },
    body: JSON.stringify(event),
  });
}

function render(app: Hono, key: string) {
  return app.request('/render', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ format: 'og', title: 'Hello, OG Engine' }),
  });
}

function reload(userId: string) {
  const fresh = findUserById(userId);
  if (!fresh) throw new Error(`user ${userId} vanished`);
  return fresh;
}

/** The subscriber from the ATY-337 probe: Pro, mid-period, 31,402 renders in. */
function proSubscriber(email: string, used = 31_402) {
  const user = createUser(email, 'pro');
  const key = createApiKey(user.id);
  updateStripeInfo(user.id, `cus_${user.id.slice(0, 8)}`, `sub_${user.id.slice(0, 8)}`);
  if (used > 0) incrementUsage(user.id, used);
  return { user: reload(user.id), key: key.key, subId: `sub_${user.id.slice(0, 8)}` };
}

function planSwitch(subId: string, priceId: string, created: number, id = `evt_${subId}_${created}`) {
  return {
    id,
    type: 'customer.subscription.updated',
    created,
    data: { object: { id: subId, status: 'active', items: { data: [{ price: { id: priceId } }] } } },
  };
}

function invoicePaid(subId: string, created: number, id = `evt_inv_${subId}_${created}`) {
  return {
    id,
    type: 'invoice.paid',
    created,
    data: { object: { id: `in_${subId}`, parent: { subscription_details: { subscription: subId } } } },
  };
}

describe('mid-period plan downgrade (ATY-337)', () => {
  it('does not 429 a Pro subscriber who steps down to Starter mid-period', async () => {
    const { user, key, subId } = proSubscriber('stranded@example.com');

    // The numbers quoted on ATY-337, re-measured rather than assumed.
    expect(user.plan).toBe('pro');
    expect(user.calls_limit).toBe(50_000);
    expect(user.calls_used).toBe(31_402);

    const res = await postWebhook(webhookApp(), planSwitch(subId, 'price_starter_monthly', T_DOWNGRADE));
    expect(res.status).toBe(200);

    const after = reload(user.id);
    expect(after.plan).toBe('starter');
    // The capacity the customer already paid Pro for survives the switch.
    expect(after.calls_used).toBe(31_402);
    expect(after.calls_limit).toBeGreaterThan(after.calls_used);

    // The money assertion: the very next authenticated render still works.
    const render1 = await render(renderApp(), key);
    expect(render1.status).not.toBe(429);
    expect(render1.status).toBe(200);
    expect(render1.headers.get('Content-Type')).toBe('image/png');
  });

  it('raises the limit immediately on an upgrade', async () => {
    const { user, key, subId } = proSubscriber('goingup@example.com', 0);

    const res = await postWebhook(webhookApp(), planSwitch(subId, 'price_scale_monthly', T_DOWNGRADE));
    expect(res.status).toBe(200);

    const after = reload(user.id);
    expect(after.plan).toBe('scale');
    // Raising a ceiling is never harmful, so it is never deferred.
    expect(after.calls_limit).toBe(PLAN_LIMITS.scale);

    const rendered = await render(renderApp(), key);
    expect(rendered.status).toBe(200);
  });

  it('still 429s a customer who is genuinely out of quota on their own plan', async () => {
    // The deferral must not become a hole in the quota gate: a Pro subscriber
    // who burns 50,000 renders without any plan change is still capped.
    const { user, key } = proSubscriber('overquota@example.com', PLAN_LIMITS.pro);
    expect(reload(user.id).calls_used).toBe(PLAN_LIMITS.pro);

    const res = await render(renderApp(), key);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toBe('quota_exceeded');
  });

  describe('renewal boundary — Stripe does not order these two', () => {
    it('converges when customer.subscription.updated is processed first', async () => {
      const { user, subId } = proSubscriber('order-a@example.com');
      const app = webhookApp();

      expect((await postWebhook(app, planSwitch(subId, 'price_starter_monthly', T_DOWNGRADE))).status).toBe(200);
      expect((await postWebhook(app, invoicePaid(subId, T_RENEWAL_INVOICE))).status).toBe(200);

      const after = reload(user.id);
      expect(after.plan).toBe('starter');
      expect(after.calls_limit).toBe(PLAN_LIMITS.starter);
      expect(after.calls_used).toBe(0);
    });

    it('converges when invoice.paid is processed first', async () => {
      const { user, subId } = proSubscriber('order-b@example.com');
      const app = webhookApp();

      expect((await postWebhook(app, invoicePaid(subId, T_RENEWAL_INVOICE))).status).toBe(200);
      expect((await postWebhook(app, planSwitch(subId, 'price_starter_monthly', T_DOWNGRADE))).status).toBe(200);

      const after = reload(user.id);
      expect(after.plan).toBe('starter');
      expect(after.calls_limit).toBe(PLAN_LIMITS.starter);
      expect(after.calls_used).toBe(0);
    });
  });
});
