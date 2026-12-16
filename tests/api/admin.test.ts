import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeDb,
  createApiKey,
  createUser,
  findUserByEmail,
  getDb,
  listErrors,
  logRender,
  type Plan,
  toSqliteDateTime,
} from '../../src/db';

// What the mocked Stripe API answers for `prices.retrieve` and the Payment Link
// reads. Hoisted so the `vi.mock` factory can close over it; tests swap in the
// drift they exercise.
const stripePrices = vi.hoisted(() => {
  class StripeError extends Error {
    code?: string;
    /** Set without `code` on a parameter rejection — the shape the live run returned. */
    param?: string;
    /** Stripe's `req_…` handle for the call, echoed so a refusal stays traceable. */
    requestId?: string;
  }
  return {
    StripeError,
    retrieve: null as ((id: string) => Promise<unknown>) | null,
  };
});

/**
 * The Payment Link side of the same mocked account — the single fixture for
 * every `paymentLinks.*` call, read and write. `created` records every
 * `paymentLinks.create` call so a test can assert on the price id that was
 * actually sent — the one thing ATY-400 had to get right.
 */
const stripeLinks = vi.hoisted(() => ({
  /** Payment Links on the account, newest first, as `paymentLinks.list` returns them. */
  list: [] as unknown[],
  /** Line items per Payment Link id, already in Stripe's `{ price: { id } }` shape. */
  lineItems: new Map<string, unknown[]>(),
  /** `has_more` on the link page; `true` is what makes a `link_not_found` inconclusive. */
  hasMore: false,
  /** Makes `paymentLinks.list` throw, to separate an unprovable linkage from a broken one. */
  listError: null as (() => never) | null,
  /** Every `paymentLinks.list` params object, so a test can assert what was asked for. */
  listCalls: [] as (Record<string, unknown> | undefined)[],
  created: [] as { params: Record<string, unknown>; options: Record<string, unknown> | undefined }[],
  createRejectsWith: null as Error | null,
}));

/** A line item charging `priceId`, as `listLineItems` returns it. `null` is an item with no price. */
function lineItem(priceId: string | null) {
  return priceId === null ? {} : { price: { id: priceId } };
}

vi.mock('stripe', () => {
  // biome-ignore lint/complexity/useArrowFunction: function keyword required for `new Stripe()` constructor mock
  const Stripe = vi.fn().mockImplementation(function () {
    return {
      prices: {
        retrieve: vi.fn().mockImplementation(async (id: string) => stripePrices.retrieve?.(id)),
      },
      paymentLinks: {
        list: vi.fn().mockImplementation(async (params?: Record<string, unknown>) => {
          stripeLinks.listCalls.push(params);
          // Stripe documents the includable `line_items` property on *retrieve*
          // only, and refuses to expand it on a list call. The refusal names no
          // parameter — the objection is to the endpoint, not to a field — so
          // the 502 it produced said only `StripeInvalidRequestError` and read
          // as a rejected *create*, which is what cost live dispatch
          // 49504283727. The fake refuses it the same way rather than quietly
          // accepting a parameter the real API never has.
          if (params?.expand) {
            const err = new stripePrices.StripeError('This property cannot be expanded (line_items).');
            err.requestId = 'req_fake_expand';
            throw err;
          }
          stripeLinks.listError?.();
          return { data: stripeLinks.list, has_more: stripeLinks.hasMore };
        }),
        listLineItems: vi.fn().mockImplementation(async (id: string) => ({
          data: stripeLinks.lineItems.get(id) ?? [],
          has_more: false,
        })),
        create: vi
          .fn()
          .mockImplementation(async (params: Record<string, unknown>, options?: Record<string, unknown>) => {
            if (stripeLinks.createRejectsWith) throw stripeLinks.createRejectsWith;
            stripeLinks.created.push({ params, options });
            const id = `plink_${stripeLinks.created.length}`;
            // Stripe echoes the created object back, which is what the route
            // reads its `settings` off; mirroring that here keeps the response
            // body in the tests honest.
            //
            // `customer_creation` is echoed even though it cannot be sent: on a
            // subscription-mode link Stripe always reports `always`, while
            // refusing the field as input. That asymmetry is what made the
            // first live run fail, so the fake reproduces it rather than
            // defaulting the field away and hiding it again.
            return {
              id,
              url: `https://buy.stripe.com/${id}`,
              customer_creation: 'always',
              ...params,
            };
          }),
      },
    };
  });
  Object.assign(Stripe, { errors: { StripeError: stripePrices.StripeError } });
  return { default: Stripe };
});

/** The two Payment Links `resolvePaymentLink` falls back to, from src/utils/checkout-link.ts. */
const STARTER_LINK = 'https://buy.stripe.com/8x2cN56iE9EU9bQ0F5fAc00';
const PRO_LINK = 'https://buy.stripe.com/7sY5kDcH26sI73IafFfAc01';

/** A live, correctly-priced Price, as Stripe would return it. */
function livePrice(id: string, unitAmount: number) {
  return { id, active: true, type: 'recurring', unit_amount: unitAmount, currency: 'eur' };
}

/** The 404 Stripe raises for a price id that does not exist on the account. */
function resourceMissing(id: string) {
  const err = new stripePrices.StripeError(`No such price: ${id}`);
  err.code = 'resource_missing';
  return err;
}

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.ADMIN_CRON_SECRET = 'test_admin_secret';
  process.env.STRIPE_SECRET_KEY = 'sk_test_123';
  process.env.STRIPE_PRICE_STARTER = 'price_starter';
  process.env.STRIPE_PRICE_PRO = 'price_pro';
  process.env.STRIPE_PRICE_SCALE = 'price_scale';
  stripePrices.retrieve = async (id) => {
    if (id === 'price_starter') return livePrice(id, 1000);
    if (id === 'price_pro') return livePrice(id, 3900);
    if (id === 'price_scale') return livePrice(id, 9900);
    throw resourceMissing(id);
  };
  stripeLinks.list = [];
  stripeLinks.lineItems = new Map();
  stripeLinks.hasMore = false;
  stripeLinks.listError = null;
  stripeLinks.listCalls = [];
  stripeLinks.created = [];
  stripeLinks.createRejectsWith = null;
  delete process.env.STRIPE_PAYMENT_LINK_STARTER;
  delete process.env.STRIPE_PAYMENT_LINK_PRO;
  delete process.env.STRIPE_PAYMENT_LINK_SCALE;
  delete process.env.ADMIN_STATS_TOKEN;
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.ADMIN_CRON_SECRET;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_PRICE_STARTER;
  delete process.env.STRIPE_PRICE_PRO;
  delete process.env.STRIPE_PRICE_SCALE;
  delete process.env.STRIPE_PAYMENT_LINK_STARTER;
  delete process.env.STRIPE_PAYMENT_LINK_PRO;
  delete process.env.STRIPE_PAYMENT_LINK_SCALE;
  delete process.env.ADMIN_STATS_TOKEN;
});

async function createApp() {
  const { adminRoute } = await import('../../src/api/admin');
  const app = new Hono();
  app.route('/', adminRoute);
  return app;
}

function postReset(app: Hono, secret?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return app.request('/admin/reset-free-quotas', { method: 'POST', headers });
}

function getStats(app: Hono, secret?: string) {
  const headers: Record<string, string> = {};
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return app.request('/admin/stats', { method: 'GET', headers });
}

function postPaymentLink(app: Hono, plan: string, secret?: string) {
  const headers: Record<string, string> = {};
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return app.request(`/admin/payment-links/${plan}`, { method: 'POST', headers });
}

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

describe('POST /admin/payment-links/:plan', () => {
  it('creates the link against the configured Price id, never a new price', async () => {
    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      plan: 'scale',
      priceId: 'price_scale',
      envVar: 'STRIPE_PAYMENT_LINK_SCALE',
      url: 'https://buy.stripe.com/plink_1',
      created: true,
    });

    // The whole failure this route exists to prevent: a second €99 price that
    // charges the card and maps to no plan. There is no `price_data` here, only
    // the id STRIPE_PRICE_SCALE already names.
    expect(stripeLinks.created).toHaveLength(1);
    expect(stripeLinks.created[0].params).toEqual({ line_items: [{ price: 'price_scale', quantity: 1 }] });
    // Plan and price are readable in the key on purpose — it is the thing an
    // operator reads in a Stripe request log. The tail is a digest of the body;
    // see the retry test below for why it is there.
    expect(stripeLinks.created[0]?.options?.idempotencyKey).toMatch(
      /^og-engine:payment-link:scale:price_scale:[0-9a-f]{16}$/,
    );
  });

  it('reuses an existing active link on the same price instead of making a second one', async () => {
    stripeLinks.list = [{ id: 'plink_live', url: 'https://buy.stripe.com/plink_live', line_items: null }];
    stripeLinks.lineItems.set('plink_live', [{ price: { id: 'price_scale' } }]);

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      paymentLinkId: 'plink_live',
      url: 'https://buy.stripe.com/plink_live',
      created: false,
    });
    expect(stripeLinks.created).toHaveLength(0);
  });

  it('matches an expanded link without a second round trip', async () => {
    stripeLinks.list = [
      {
        id: 'plink_expanded',
        url: 'https://buy.stripe.com/plink_expanded',
        line_items: { data: [{ price: { id: 'price_scale' } }] },
      },
    ];

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ paymentLinkId: 'plink_expanded', created: false });
    expect(stripeLinks.created).toHaveLength(0);
  });

  it('ignores an active link for a different tier', async () => {
    stripeLinks.list = [
      {
        id: 'plink_pro',
        url: 'https://buy.stripe.com/plink_pro',
        line_items: { data: [{ price: { id: 'price_pro' } }] },
      },
    ];

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(201);
    expect(stripeLinks.created[0].params).toEqual({ line_items: [{ price: 'price_scale', quantity: 1 }] });
  });

  // The quiet half of ATY-400. A link made from Stripe's defaults collects no
  // VAT, no tax id and no billing address, so Scale would invoice differently
  // from the hand-made Pro link at the same amount. Same price, different total.
  describe('settings parity with the tier we already sell', () => {
    /** The live Pro link, at the URL `DEFAULT_PAYMENT_LINKS.pro` sends buyers to. */
    function proLink() {
      return {
        id: 'plink_pro_live',
        url: 'https://buy.stripe.com/7sY5kDcH26sI73IafFfAc01',
        line_items: { data: [{ price: { id: 'price_pro' } }] },
        allow_promotion_codes: true,
        automatic_tax: { enabled: true, liability: null },
        billing_address_collection: 'required',
        customer_creation: 'always',
        phone_number_collection: { enabled: false },
        tax_id_collection: { enabled: true, required: 'if_supported' },
        after_completion: { type: 'redirect', redirect: { url: 'https://og-engine.com/dashboard?welcome=1' } },
        // A commercial term of Pro, not a presentation setting. Must not travel.
        subscription_data: { trial_period_days: 14 },
      };
    }

    it('copies tax, promotion codes and address collection from the Pro link', async () => {
      stripeLinks.list = [proLink()];

      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      expect(res.status).toBe(201);
      expect(stripeLinks.created[0].params).toEqual({
        allow_promotion_codes: true,
        automatic_tax: { enabled: true },
        billing_address_collection: 'required',
        phone_number_collection: { enabled: false },
        tax_id_collection: { enabled: true, required: 'if_supported' },
        after_completion: { type: 'redirect', redirect: { url: 'https://og-engine.com/dashboard?welcome=1' } },
        line_items: [{ price: 'price_scale', quantity: 1 }],
      });

      const body = await res.json();
      expect(body.settingsMirroredFrom).toEqual({ plan: 'pro', paymentLinkId: 'plink_pro_live' });
      expect(body.settings).toEqual({
        allowPromotionCodes: true,
        automaticTax: true,
        taxIdCollection: 'if_supported',
        billingAddressCollection: 'required',
        customerCreation: 'always',
        phoneNumberCollection: false,
        afterCompletion: 'redirect',
      });
      expect(body.warnings).toEqual([]);
    });

    it('never copies subscription_data — a trial is a commercial term of its own tier', async () => {
      stripeLinks.list = [proLink()];

      const app = await createApp();
      await postPaymentLink(app, 'scale', 'test_admin_secret');

      expect(stripeLinks.created[0].params).not.toHaveProperty('subscription_data');
    });

    // This one is paid for. The first live run (Actions 49492792312) sent
    // `customer_creation: 'always'`, read straight off the Pro link, and Stripe
    // answered `StripeInvalidRequestError` — the field can only be set in
    // `payment` and `setup` mode, and every tier here is a recurring price.
    // Stripe reports the field on a subscription link but refuses it as input,
    // the SDK types do not encode the restriction, and the fake Stripe below
    // accepts anything, so nothing except the live API said no. This test is
    // what says no now.
    it('never copies customer_creation — Stripe refuses it on a subscription link', async () => {
      stripeLinks.list = [proLink()];

      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      expect(res.status).toBe(201);
      expect(stripeLinks.created[0].params).not.toHaveProperty('customer_creation');
    });

    // Paid for on Actions run 49517591102 (`req_D1y0FIfzrwEahq`), the sixth
    // live refusal. Stripe: "You cannot pass `tax_id_collection[required]` when
    // `tax_id_collection[enabled]: true` is not set."
    //
    // `proLink()` above sets `{ enabled: true, required: 'if_supported' }`,
    // which is why every test passed while every live dispatch failed — the
    // *real* Pro link has collection off, and Stripe still reports
    // `required: 'never'` on it. `'never'` is a truthy string, so the old
    // truthiness guard sent it alongside `enabled: false`. Same class as
    // `customer_creation`: a field Stripe reports but will not accept back.
    it('does not send tax_id_collection.required when collection is off — Stripe refuses the pair', async () => {
      stripeLinks.list = [{ ...proLink(), tax_id_collection: { enabled: false, required: 'never' } }];

      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      expect(res.status).toBe(201);
      expect(stripeLinks.created[0].params.tax_id_collection).toEqual({ enabled: false });
    });

    // The other half: when collection is genuinely on, `required` is both
    // sendable and meaningful, so it must still travel. A fix that dropped it
    // unconditionally would make Scale invoice differently from Pro, which is
    // the whole reason the mirror exists.
    it('still sends tax_id_collection.required when collection is on', async () => {
      stripeLinks.list = [{ ...proLink(), tax_id_collection: { enabled: true, required: 'if_supported' } }];

      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      expect(stripeLinks.created[0].params.tax_id_collection).toEqual({ enabled: true, required: 'if_supported' });
    });

    // Dropping `required` on a disabled link must not read as drift, or the
    // create job's "any warning is a hard stop" gate fails on a no-op.
    // `readLinkSettings` folds both shapes to `'disabled'`; this holds it there.
    it('counts no drift when a disabled tax_id_collection differs only in its required mode', async () => {
      const handmade = {
        ...proLink(),
        id: 'plink_scale_handmade',
        url: 'https://buy.stripe.com/plink_scale_handmade',
        line_items: { data: [{ price: { id: 'price_scale' } }] },
        tax_id_collection: { enabled: false, required: 'if_supported' },
      };
      stripeLinks.list = [{ ...proLink(), tax_id_collection: { enabled: false, required: 'never' } }, handmade];

      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      const body = await res.json();
      expect(body.settings.taxIdCollection).toBe('disabled');
      expect(body.warnings).toEqual([]);
    });

    // The same field, from the other side: it is still worth *reporting*, and
    // it must never appear as drift, because the create job hard-stops on any
    // warning and no operator could close this one.
    it('reports customerCreation but never counts it as drift', async () => {
      const handmade = {
        ...proLink(),
        id: 'plink_scale_handmade',
        url: 'https://buy.stripe.com/plink_scale_handmade',
        line_items: { data: [{ price: { id: 'price_scale' } }] },
        customer_creation: 'if_required',
      };
      stripeLinks.list = [proLink(), handmade];

      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      const body = await res.json();
      expect(body.settings.customerCreation).toBe('if_required');
      expect(body.warnings).toEqual([]);
    });

    // This one is paid for twice. Actions 49492792312 sent `customer_creation`
    // and Stripe refused it; the field was removed; Actions 49499260799 then hit
    // `StripeIdempotencyError`, because plan, price and reference link were all
    // unchanged and so was the key — while the body was not. Keying on the body
    // is the only version of this that survives a change to
    // `settingsCreateParams`, which is what both live failures were.
    it('changes the idempotency key when the create body changes, so a failed create can be retried', async () => {
      stripeLinks.list = [proLink()];
      const first = await createApp();
      await postPaymentLink(first, 'scale', 'test_admin_secret');
      const mirroredKey = stripeLinks.created[0]?.options?.idempotencyKey;
      expect(mirroredKey).toMatch(/^og-engine:payment-link:scale:price_scale:[0-9a-f]{16}$/);

      // Same plan, same price, same reference link id — only the settings the
      // reference carries differ, which is what a code change looks like here.
      stripeLinks.created.length = 0;
      stripeLinks.list = [{ ...proLink(), allow_promotion_codes: false }];
      const second = await createApp();
      await postPaymentLink(second, 'scale', 'test_admin_secret');

      expect(stripeLinks.created[0]?.options?.idempotencyKey).not.toBe(mirroredKey);
      expect(stripeLinks.created[0]?.options?.idempotencyKey).toMatch(
        /^og-engine:payment-link:scale:price_scale:[0-9a-f]{16}$/,
      );
    });

    it('keeps the key stable for an identical body, so a retry still cannot make a second link', async () => {
      stripeLinks.list = [proLink()];
      const first = await createApp();
      await postPaymentLink(first, 'scale', 'test_admin_secret');
      const firstKey = stripeLinks.created[0]?.options?.idempotencyKey;

      stripeLinks.created.length = 0;
      stripeLinks.list = [proLink()];
      const second = await createApp();
      await postPaymentLink(second, 'scale', 'test_admin_secret');

      expect(stripeLinks.created[0]?.options?.idempotencyKey).toBe(firstKey);
    });

    it('says so loudly when there is no tier to copy from, instead of quietly shipping Stripe defaults', async () => {
      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      const body = await res.json();
      expect(body.settingsMirroredFrom).toBeNull();
      expect(body.warnings).toHaveLength(1);
      expect(body.warnings[0]).toContain('no automatic tax');
    });

    it('reports drift on a link that already exists rather than calling it done', async () => {
      stripeLinks.list = [
        proLink(),
        {
          id: 'plink_scale_handmade',
          url: 'https://buy.stripe.com/plink_scale_handmade',
          line_items: { data: [{ price: { id: 'price_scale' } }] },
          // Made by hand with the boxes left unticked.
          allow_promotion_codes: false,
          automatic_tax: { enabled: false, liability: null },
          billing_address_collection: 'auto',
          customer_creation: 'always',
          phone_number_collection: { enabled: false },
          tax_id_collection: { enabled: false, required: 'never' },
          after_completion: { type: 'redirect', redirect: { url: 'https://og-engine.com/dashboard?welcome=1' } },
        },
      ];

      const app = await createApp();
      const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.created).toBe(false);
      expect(body.warnings).toEqual([
        'allowPromotionCodes is false here and true on pro.',
        'automaticTax is false here and true on pro.',
        'taxIdCollection is "disabled" here and "if_supported" on pro.',
        'billingAddressCollection is "auto" here and "required" on pro.',
      ]);
      expect(stripeLinks.created).toHaveLength(0);
    });
  });

  it('refuses a tier whose Price id is not configured rather than guessing one', async () => {
    delete process.env.STRIPE_PRICE_SCALE;

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'price_not_configured' });
    expect(stripeLinks.created).toHaveLength(0);
  });

  it('rejects an unknown tier', async () => {
    const app = await createApp();
    const res = await postPaymentLink(app, 'enterprise', 'test_admin_secret');

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'unknown_plan' });
  });

  it('requires the cron secret — the stats token must not reach a Stripe write', async () => {
    process.env.ADMIN_STATS_TOKEN = 'stats_only';
    const app = await createApp();

    expect((await postPaymentLink(app, 'scale')).status).toBe(401);
    expect((await postPaymentLink(app, 'scale', 'stats_only')).status).toBe(401);
    expect(stripeLinks.created).toHaveLength(0);
  });

  it('never echoes a Stripe error message back to the caller', async () => {
    const err = new stripePrices.StripeError('Invalid API Key provided: sk_live_***************1234');
    err.code = 'api_key_expired';
    stripeLinks.createRejectsWith = err;

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).toContain('api_key_expired');
    expect(body).not.toContain('1234');
  });

  // The first live run returned `StripeInvalidRequestError` and nothing else,
  // so it took a source read to learn which field Stripe had objected to.
  // `param` is a name from Stripe's own schema, not a message, so echoing it
  // costs no disclosure and saves the next dispatch.
  it('names the rejected parameter, without echoing the message that carries it', async () => {
    const err = new stripePrices.StripeError('Received unknown parameter: customer_creation on sk_live_1234');
    err.param = 'customer_creation';
    stripeLinks.createRejectsWith = err;

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.param).toBe('customer_creation');
    expect(JSON.stringify(body)).not.toContain('1234');
  });

  // Live dispatch 49504283727 ran the `customer_creation` fix and still got
  // `502 StripeInvalidRequestError` with no `param` at all. No parameter named
  // means no parameter was at fault, which ruled out the whole field-copy class
  // and left the only other difference: this route asked `paymentLinks.list` to
  // expand `line_items`, and the read-only linkage probe — same account, same
  // key, answered `ok` at 08:36Z — never did.
  it('does not ask paymentLinks.list to expand line_items', async () => {
    stripeLinks.list = [];

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(201);
    expect(stripeLinks.listCalls).not.toHaveLength(0);
    for (const params of stripeLinks.listCalls) {
      expect(params).not.toHaveProperty('expand');
    }
  });

  // The price id still has to reach Stripe without the expansion carrying it:
  // dropping `expand` means line items arrive from `listLineItems` instead, and
  // that is the path that decides whether an existing link is found. A second
  // link for a price that already has one is the duplicate this route exists to
  // prevent.
  it('still matches an existing link for the price once line_items are not expanded', async () => {
    stripeLinks.list = [{ id: 'plink_scale', url: 'https://buy.stripe.com/plink_scale', active: true }];
    stripeLinks.lineItems.set('plink_scale', [lineItem('price_scale')]);

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ paymentLinkId: 'plink_scale', created: false });
    expect(stripeLinks.created).toHaveLength(0);
  });

  // Three Stripe calls shared one catch and produced the same 502, so a refusal
  // on the *list* was indistinguishable from a refusal on the *create*. That
  // ambiguity is what made run 49504283727 read as a create failure when the
  // create had not been reached.
  it('names which Stripe call was refused, and keeps the request id', async () => {
    const err = new stripePrices.StripeError('Received unknown parameter: nonsense on sk_live_9876');
    err.requestId = 'req_abc123';
    stripeLinks.createRejectsWith = err;

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.operation).toBe('create the Payment Link');
    expect(body.requestId).toBe('req_abc123');
    // The traceable handle, never the message that quotes the key back.
    expect(JSON.stringify(body)).not.toContain('9876');
    expect(JSON.stringify(body)).not.toContain('nonsense');
  });

  // Five live dispatches were refused and not one named a field: `param` is set
  // only for parameter-specific errors and this class is not. Stripe puts the
  // diagnosis in `message`, which must stay out of the response and therefore
  // out of a public Actions log — so it is kept in the ERROR_LOG_TOKEN-gated
  // ring buffer, which is where unhandled exceptions' messages already go.
  it("keeps Stripe's message in the token-gated error log, never in the response", async () => {
    const err = new stripePrices.StripeError('You cannot enable automatic tax without an origin address.');
    err.requestId = 'req_diag1';
    stripeLinks.createRejectsWith = err;

    const app = await createApp();
    const res = await postPaymentLink(app, 'scale', 'test_admin_secret');

    expect(res.status).toBe(502);
    // The response is unchanged: it still carries no trace of the message.
    expect(JSON.stringify(await res.json())).not.toContain('origin address');

    // The private row is the whole point — without it the next refusal is
    // another guess.
    const logged = listErrors(5).find((row) => row.path === '/admin/payment-links/scale');
    expect(logged).toBeDefined();
    expect(logged?.message).toContain('You cannot enable automatic tax without an origin address.');
    expect(logged?.message).toContain('create the Payment Link');
    expect(logged?.request_id).toBe('req_diag1');
  });

  // A stored row may later be read out, so it must already be safe to print:
  // an invalid-request message quotes the value it objected to, and the prefix
  // goes with the id so `grep -cE 'price_[A-Za-z0-9]{8,}'` stays 0.
  it('masks Stripe object ids and credentials in the stored message, prefix included', async () => {
    const err = new stripePrices.StripeError('No such price: price_1QabcdEFghijklmn (key sk_live_9876)');
    stripeLinks.createRejectsWith = err;

    const app = await createApp();
    await postPaymentLink(app, 'scale', 'test_admin_secret');

    const logged = listErrors(5).find((row) => row.path === '/admin/payment-links/scale');
    expect(logged?.message).toContain('[redacted-stripe-id]');
    expect(logged?.message).not.toMatch(/price_[A-Za-z0-9]{8,}/);
    // `redactSensitive` covers the key; this asserts the two layers compose.
    expect(logged?.message).not.toContain('9876');
    // The diagnosis itself must survive both layers, or the row is worthless.
    expect(logged?.message).toContain('No such price');
  });
});

/** Signup written the way production writes it: ISO-8601 with a `Z` suffix. */
function seedUser(email: string, plan: Plan, signupHoursAgo: number, stripeCustomerId?: string) {
  const user = createUser(email, plan);
  const apiKey = createApiKey(user.id);
  const db = getDb();
  db.prepare('UPDATE users SET created_at = ?, stripe_customer_id = ? WHERE id = ?').run(
    hoursAgo(signupHoursAgo).toISOString(),
    stripeCustomerId ?? null,
    user.id,
  );
  return { user, apiKey };
}

/** Render written the way production writes it: SQLite `YYYY-MM-DD HH:MM:SS`. */
function seedRender(
  userId: string,
  apiKeyId: string,
  renderHoursAgo: number,
  requestPayload: object = {},
  endpoint = '/render',
  template?: string,
) {
  logRender({ userId, apiKeyId, endpoint, requestPayload, format: 'og', template });
  const db = getDb();
  db.prepare(
    'UPDATE render_history SET created_at = ? WHERE id = (SELECT id FROM render_history ORDER BY rowid DESC LIMIT 1)',
  ).run(toSqliteDateTime(hoursAgo(renderHoursAgo)));
}

describe('POST /admin/reset-free-quotas', () => {
  it('resets usage for all free users', async () => {
    const free1User = createUser('free1@example.com', 'free');
    createApiKey(free1User.id);
    const free2User = createUser('free2@example.com', 'free');
    createApiKey(free2User.id);
    const paidUser = createUser('paid@example.com', 'pro');
    createApiKey(paidUser.id);

    const db = getDb();
    db.prepare('UPDATE users SET calls_used = 100 WHERE id = ?').run(free1User.id);
    db.prepare('UPDATE users SET calls_used = 200 WHERE id = ?').run(free2User.id);
    db.prepare('UPDATE users SET calls_used = 300 WHERE id = ?').run(paidUser.id);

    const app = await createApp();
    const res = await postReset(app, 'test_admin_secret');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reset).toBe(2);

    expect(findUserByEmail('free1@example.com')!.calls_used).toBe(0);
    expect(findUserByEmail('free2@example.com')!.calls_used).toBe(0);
    expect(findUserByEmail('paid@example.com')!.calls_used).toBe(300);
  });

  it('returns 401 without admin secret', async () => {
    const app = await createApp();
    const res = await postReset(app);
    expect(res.status).toBe(401);
  });

  it('returns 401 with wrong secret', async () => {
    const app = await createApp();
    const res = await postReset(app, 'wrong_secret');
    expect(res.status).toBe(401);
  });

  it('returns 500 when ADMIN_CRON_SECRET not configured', async () => {
    delete process.env.ADMIN_CRON_SECRET;
    const app = await createApp();
    const res = await postReset(app, 'anything');
    expect(res.status).toBe(500);
  });
});

describe('GET /admin/stats', () => {
  it('reports signups, plan mix, activation and time to first value', async () => {
    // Fixture emails must sit on real-looking domains: reserved domains such as
    // `example.com` are excluded from the funnel on purpose (ATY-144).
    // free, signed up 10d ago, activated 2h after signup, rendered again 1d ago
    const a = seedUser('a@acme.com', 'free', 240);
    seedRender(a.user.id, a.apiKey.id, 238);
    seedRender(a.user.id, a.apiKey.id, 24);
    // starter, signed up 2d ago, activated 4h after signup
    const b = seedUser('b@acme.com', 'starter', 48);
    seedRender(b.user.id, b.apiKey.id, 44);
    // free, signed up 40d ago, never activated
    seedUser('c@acme.com', 'free', 960);
    // pro with a Stripe customer, signed up 3d ago, never activated
    seedUser('d@acme.com', 'pro', 72, 'cus_test_1');

    const app = await createApp();
    const res = await getStats(app, 'test_admin_secret');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.users_total).toBe(4);
    expect(body.users_by_plan).toEqual({ free: 2, starter: 1, pro: 1, scale: 0 });
    expect(body.users_created_last_7d).toBe(2);
    expect(body.users_created_last_30d).toBe(3);
    expect(body.activated_users_total).toBe(2);
    expect(body.activated_last_7d).toBe(1);
    expect(body.activated_last_30d).toBe(2);
    expect(body.active_users_last_7d).toBe(2);
    expect(body.active_users_last_30d).toBe(2);
    expect(body.renders_total).toBe(3);
    expect(body.renders_last_7d).toBe(2);
    expect(body.renders_last_30d).toBe(3);
    expect(body.users_with_stripe_customer_id).toBe(1);
    // one key per seeded user, all issued active
    expect(body.api_keys_total).toBe(4);
    expect(body.api_keys_active).toBe(4);
    // median of a 2h and a 4h time-to-first-render
    expect(body.median_hours_signup_to_first_render).toBeCloseTo(3, 1);
    expect(body.synthetic_users_excluded).toBe(0);
    expect(new Date(body.generated_at).toString()).not.toBe('Invalid Date');
  });

  // ATY-144: production register probes create real accounts on reserved
  // domains. They must not land in the signup denominator.
  it('excludes synthetic probe accounts from every counter', async () => {
    const real = seedUser('dev@acme.com', 'free', 48);
    seedRender(real.user.id, real.apiKey.id, 44);

    const app = await createApp();
    const before = await (await getStats(app, 'test_admin_secret')).json();

    // The ATY-78 register probe, plus one of each other reserved family. The
    // probe renders WebP on purpose: that is the counter the paywall decision
    // hinges on, so a leak there would read as free-tier WebP demand.
    const probe = seedUser('probe-aty112@example.invalid', 'free', 24);
    seedRender(probe.user.id, probe.apiKey.id, 20, { output: { format: 'webp' } });
    seedUser('smoke@example.com', 'starter', 24, 'cus_probe_1');
    seedUser('smoke@og-engine.test', 'pro', 24);

    const after = await (await getStats(app, 'test_admin_secret')).json();

    // Every funnel counter is unchanged by the three synthetic signups.
    expect(after.users_total).toBe(before.users_total);
    expect(after.users_by_plan).toEqual(before.users_by_plan);
    expect(after.users_created_last_7d).toBe(before.users_created_last_7d);
    expect(after.users_created_last_30d).toBe(before.users_created_last_30d);
    expect(after.activated_users_total).toBe(before.activated_users_total);
    expect(after.activated_last_7d).toBe(before.activated_last_7d);
    expect(after.active_users_last_7d).toBe(before.active_users_last_7d);
    expect(after.renders_total).toBe(before.renders_total);
    expect(after.renders_last_7d).toBe(before.renders_last_7d);
    expect(after.users_with_stripe_customer_id).toBe(before.users_with_stripe_customer_id);
    expect(after.median_hours_signup_to_first_render).toBe(before.median_hours_signup_to_first_render);
    // Counters added after this predicate was first written (#63, #77). A new
    // counter that forgets the filter reintroduces the bug silently.
    expect(after.api_keys_total).toBe(before.api_keys_total);
    expect(after.api_keys_active).toBe(before.api_keys_active);
    expect(after.renders_by_output_format).toEqual(before.renders_by_output_format);
    expect(after.output_format_attribution).toEqual(before.output_format_attribution);
    expect(after.webp_users_by_plan).toEqual(before.webp_users_by_plan);
    // The probe's WebP render in particular must not read as free-tier demand.
    expect(after.webp_users_by_plan).toEqual([]);

    // …and the exclusion is reported rather than silent.
    expect(before.synthetic_users_excluded).toBe(0);
    expect(after.synthetic_users_excluded).toBe(3);
    // The probe's single render, and the probe itself as a would-be activation.
    expect(before.synthetic_renders_excluded).toBe(0);
    expect(after.synthetic_renders_excluded).toBe(1);
    expect(after.synthetic_activated_users_excluded).toBe(1);

    // The rows are still in the database — excluded, not deleted.
    expect(findUserByEmail('probe-aty112@example.invalid')).not.toBeNull();
  });

  // The reason the three `synthetic_*_excluded` counters ship in the same
  // payload as the totals they were removed from: one reading reconstructs the
  // pre-exclusion funnel, so closing ATY-144 never needs a second reading taken
  // against the pre-deploy build.
  it('reports exclusions that add back to the unfiltered database counts', async () => {
    const real = seedUser('dev@acme.com', 'free', 48);
    seedRender(real.user.id, real.apiKey.id, 44);
    const probe = seedUser('probe-aty112@example.invalid', 'free', 24);
    seedRender(probe.user.id, probe.apiKey.id, 20);
    seedRender(probe.user.id, probe.apiKey.id, 19);

    const app = await createApp();
    const body = await (await getStats(app, 'test_admin_secret')).json();

    const d = getDb();
    const countRaw = (sql: string) => (d.prepare(sql).get() as { n: number }).n;
    const rawUsers = countRaw('SELECT COUNT(*) AS n FROM users');
    const rawRenders = countRaw('SELECT COUNT(*) AS n FROM render_history');
    const rawActivated = countRaw('SELECT COUNT(DISTINCT user_id) AS n FROM render_history');

    expect(body.users_total + body.synthetic_users_excluded).toBe(rawUsers);
    expect(body.renders_total + body.synthetic_renders_excluded).toBe(rawRenders);
    expect(body.activated_users_total + body.synthetic_activated_users_excluded).toBe(rawActivated);

    // Two probe renders collapse to one would-be activation, so the render and
    // activation exclusions are genuinely separate numbers, not a duplicate.
    expect(body.synthetic_renders_excluded).toBe(2);
    expect(body.synthetic_activated_users_excluded).toBe(1);
  });

  // The deliberate exception to the exclusion. `split_identity_emails` gates the
  // unique NOCASE index, which applies to probe rows as well, so filtering them
  // out here would report the index as safe to create when it is not.
  it('still counts synthetic rows in split_identity_emails', async () => {
    seedUser('dev@acme.com', 'free', 48);
    // Raw insert: `createUser` normalises on write, and the point here is a row
    // that predates that, which is what non_canonical_rows exists to count.
    getDb()
      .prepare("INSERT INTO users (id, email, plan, created_at) VALUES (?, ?, 'free', datetime('now'))")
      .run('u_probe_mixed', 'Probe-ATY112@Example.Invalid');

    const app = await createApp();
    const body = await (await getStats(app, 'test_admin_secret')).json();

    expect(body.synthetic_users_excluded).toBe(1);
    expect(body.users_total).toBe(1);
    // Not filtered: the row is non-canonical and the index would still see it.
    expect(body.split_identity_emails.non_canonical_rows).toBe(1);
  });

  it('returns zeros and a null median on an empty database', async () => {
    const app = await createApp();
    const res = await getStats(app, 'test_admin_secret');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.users_total).toBe(0);
    expect(body.users_by_plan).toEqual({ free: 0, starter: 0, pro: 0, scale: 0 });
    expect(body.activated_users_total).toBe(0);
    expect(body.renders_total).toBe(0);
    expect(body.users_with_stripe_customer_id).toBe(0);
    expect(body.api_keys_total).toBe(0);
    expect(body.api_keys_active).toBe(0);
    expect(body.median_hours_signup_to_first_render).toBeNull();
  });

  it('counts revoked keys in api_keys_total but not in api_keys_active', async () => {
    const live = seedUser('live@acme.com', 'free', 10);
    seedUser('revoked@acme.com', 'free', 10);
    getDb().prepare('UPDATE api_keys SET active = 0 WHERE user_id != ?').run(live.user.id);

    const app = await createApp();
    const body = await (await getStats(app, 'test_admin_secret')).json();

    expect(body.api_keys_total).toBe(2);
    expect(body.api_keys_active).toBe(1);
  });

  // ATY-396 step 1. These three counters exist because the row classes they
  // count are invisible to every other counter on this endpoint: a key that
  // resolves no account is never metered, so it writes no `render_history` row
  // and moves no `calls_used`. Without this read the only honest answer to "is
  // anyone holding an unlimited key today" is "we cannot tell".
  describe('unpriced_api_keys', () => {
    it('counts an active key whose user_id is NULL', async () => {
      const orphan = seedUser('unlinked@acme.com', 'free', 10);
      seedUser('linked@acme.com', 'free', 10);
      getDb().prepare('UPDATE api_keys SET user_id = NULL WHERE id = ?').run(orphan.apiKey.id);

      const body = await (await getStats(await createApp(), 'test_admin_secret')).json();

      expect(body.unpriced_api_keys).toEqual({
        active_unlinked: 1,
        active_orphaned_user: 0,
        active_inactive_user: 0,
      });
    });

    it('counts an active key whose users row is gone', async () => {
      const gone = seedUser('deleted@acme.com', 'free', 10);
      seedUser('present@acme.com', 'free', 10);
      const db = getDb();
      // The only window in which this state is reachable: `src/db/index.ts`
      // drops FK enforcement for the ATY-78 legacy rebuild. Reproduced exactly,
      // because with `PRAGMA foreign_keys=ON` SQLite refuses the DELETE.
      db.exec('PRAGMA foreign_keys=OFF');
      db.prepare('DELETE FROM users WHERE id = ?').run(gone.user.id);
      db.exec('PRAGMA foreign_keys=ON');

      const body = await (await getStats(await createApp(), 'test_admin_secret')).json();

      expect(body.unpriced_api_keys).toEqual({
        active_unlinked: 0,
        active_orphaned_user: 1,
        active_inactive_user: 0,
      });
    });

    it('counts an active key linked to a soft-deleted account', async () => {
      const closed = seedUser('closed@acme.com', 'free', 10);
      seedUser('open@acme.com', 'free', 10);
      // `DELETE /dashboard/account` sets `api_keys.active = 0` in the same
      // handler, which is the only thing closing this class today. Leave the key
      // active to count what happens if that one flag is ever missed.
      getDb().prepare('UPDATE users SET active = 0 WHERE id = ?').run(closed.user.id);

      const body = await (await getStats(await createApp(), 'test_admin_secret')).json();

      expect(body.unpriced_api_keys).toEqual({
        active_unlinked: 0,
        active_orphaned_user: 0,
        active_inactive_user: 1,
      });
    });

    it('ignores revoked keys in all three classes', async () => {
      const unlinked = seedUser('revoked-unlinked@acme.com', 'free', 10);
      const closed = seedUser('revoked-closed@acme.com', 'free', 10);
      const db = getDb();
      db.prepare('UPDATE api_keys SET user_id = NULL, active = 0 WHERE id = ?').run(unlinked.apiKey.id);
      db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(closed.user.id);
      db.prepare('UPDATE api_keys SET active = 0 WHERE id = ?').run(closed.apiKey.id);

      const body = await (await getStats(await createApp(), 'test_admin_secret')).json();

      expect(body.unpriced_api_keys).toEqual({
        active_unlinked: 0,
        active_orphaned_user: 0,
        active_inactive_user: 0,
      });
    });

    it('is all zeros on a healthy database', async () => {
      seedUser('healthy@acme.com', 'free', 10);

      const body = await (await getStats(await createApp(), 'test_admin_secret')).json();

      expect(body.unpriced_api_keys).toEqual({
        active_unlinked: 0,
        active_orphaned_user: 0,
        active_inactive_user: 0,
      });
    });

    // The second deliberate exception to the synthetic exclusion, after
    // `split_identity_emails`. `api_keys.email` is NOT NULL, so filtering this
    // counter is possible — it is left off on purpose, because an unlinked probe
    // key authenticates and renders unmetered exactly like anyone else's. This
    // test exists so that "harmonising" the inconsistency fails loudly instead
    // of silently shrinking an entitlement hole.
    it('still counts a synthetic account in unpriced_api_keys', async () => {
      seedUser('dev@acme.com', 'free', 48);
      const probe = seedUser('probe-aty112@example.invalid', 'free', 24);
      getDb().prepare('UPDATE api_keys SET user_id = NULL WHERE id = ?').run(probe.apiKey.id);

      const body = await (await getStats(await createApp(), 'test_admin_secret')).json();

      // The growth counters do exclude it — this is the same probe, same read.
      expect(body.users_total).toBe(1);
      expect(body.synthetic_users_excluded).toBe(1);
      expect(body.api_keys_total).toBe(1);

      // …and the entitlement alarm still sees it.
      expect(body.unpriced_api_keys).toEqual({
        active_unlinked: 1,
        active_orphaned_user: 0,
        active_inactive_user: 0,
      });
    });
  });

  it('never mutates data', async () => {
    const user = seedUser('read-only@acme.com', 'free', 10);
    seedRender(user.user.id, user.apiKey.id, 5);
    const db = getDb();
    const snapshot = () =>
      db.prepare('SELECT plan, calls_used, period_start, created_at FROM users WHERE id = ?').get(user.user.id);
    const before = snapshot();
    const rendersBefore = db.prepare('SELECT COUNT(*) as count FROM render_history').get();

    const app = await createApp();
    expect((await getStats(app, 'test_admin_secret')).status).toBe(200);

    expect(snapshot()).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) as count FROM render_history').get()).toEqual(rendersBefore);
  });

  it('breaks renders down by plan x output format and reports what it could not attribute', async () => {
    // Explicit WebP from a free user — the render the paywall decision hinges on.
    const a = seedUser('webp@acme.com', 'free', 240);
    seedRender(a.user.id, a.apiKey.id, 24, { output: { format: 'webp' } });
    // A real body with no `output` block: the schema defaults it to png, so this
    // is honestly attributed, not unattributed.
    const b = seedUser('plain@acme.com', 'free', 240);
    seedRender(b.user.id, b.apiKey.id, 48, { title: 'Hello' });
    // No body captured at all — genuinely unattributable, lands in the png bucket.
    const c = seedUser('nobody@acme.com', 'free', 240);
    seedRender(c.user.id, c.apiKey.id, 72, {});
    // Batch: the format lives per item, so the top-level lookup misses it.
    const dUser = seedUser('batch@acme.com', 'free', 240);
    seedRender(
      dUser.user.id,
      dUser.apiKey.id,
      96,
      { items: [{ title: 'One', output: { format: 'webp' } }] },
      '/render/batch',
    );
    // PDF stays free on every plan; it should still show up in the breakdown.
    const e = seedUser('pdf@acme.com', 'starter', 240);
    seedRender(e.user.id, e.apiKey.id, 24, { output: { format: 'pdf' } });
    // Outside the 30-day window — must not appear anywhere.
    const old = seedUser('stale@acme.com', 'free', 2400);
    seedRender(old.user.id, old.apiKey.id, 45 * 24, { output: { format: 'webp' } });

    const app = await createApp();
    const res = await getStats(app, 'test_admin_secret');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.renders_by_output_format).toEqual([
      { plan: 'free', output_format: 'png', renders: 3, users: 3 },
      { plan: 'free', output_format: 'webp', renders: 1, users: 1 },
      { plan: 'starter', output_format: 'pdf', renders: 1, users: 1 },
    ]);

    expect(body.output_format_attribution).toEqual({
      renders_last_30d: 5,
      renders_with_explicit_output_format: 2,
      renders_without_explicit_output_format: 3,
      empty_payload_renders: 1,
      batch_payload_renders: 1,
      unattributed_renders: 2,
      unattributed_share_pct: 40,
    });

    // N per plan: the explicit WebP user *and* the batch WebP user, which the
    // top-level breakdown above counts as png.
    expect(body.webp_users_by_plan).toEqual([{ plan: 'free', users: 2, renders: 2 }]);
  });

  it('reports no output-format rows and a null unattributed share on an empty database', async () => {
    const app = await createApp();
    const res = await getStats(app, 'test_admin_secret');
    const body = await res.json();

    expect(body.renders_by_output_format).toEqual([]);
    expect(body.webp_users_by_plan).toEqual([]);
    expect(body.output_format_attribution.renders_last_30d).toBe(0);
    expect(body.output_format_attribution.unattributed_share_pct).toBeNull();
  });

  it('returns 401 without admin secret', async () => {
    const app = await createApp();
    const res = await getStats(app);
    expect(res.status).toBe(401);
  });

  it('returns 401 with wrong secret', async () => {
    const app = await createApp();
    const res = await getStats(app, 'wrong_secret');
    expect(res.status).toBe(401);
  });

  it('returns 500 when neither admin credential is configured', async () => {
    delete process.env.ADMIN_CRON_SECRET;
    const app = await createApp();
    const res = await getStats(app, 'anything');
    expect(res.status).toBe(500);
  });
});

function getPriceCheck(app: Hono, secret?: string) {
  const headers: Record<string, string> = {};
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return app.request('/admin/stripe-price-check', { method: 'GET', headers });
}

// The charging side of the money path lives in the Stripe dashboard and the
// provisioning side lives in the env vars. Nothing compares them, which is how
// a price id can drift silently. This endpoint is that comparison.
describe('GET /admin/stripe-price-check', () => {
  it('reports ok for every tier when the configured ids resolve correctly', async () => {
    const app = await createApp();
    const res = await getPriceCheck(app, 'test_admin_secret');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.checks.map((c: { plan: string; status: string }) => [c.plan, c.status])).toEqual([
      ['starter', 'ok'],
      ['pro', 'ok'],
      ['scale', 'ok'],
    ]);
    // Covers Scale, which has no Payment Link and so cannot be checked any
    // other way without a credential.
    expect(body.checks[2].priceId).toBe('price_scale');
  });

  it('flags a price id Stripe has never heard of', async () => {
    process.env.STRIPE_PRICE_PRO = 'price_archived_and_recreated';
    const app = await createApp();
    const res = await getPriceCheck(app, 'test_admin_secret');

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ok).toBe(false);
    const pro = body.checks.find((c: { plan: string }) => c.plan === 'pro');
    expect(pro.status).toBe('not_found');
    expect(pro.priceId).toBe('price_archived_and_recreated');
  });

  it('flags a tier whose env var is unset', async () => {
    delete process.env.STRIPE_PRICE_SCALE;
    const app = await createApp();
    const res = await getPriceCheck(app, 'test_admin_secret');

    expect(res.status).toBe(503);
    const body = await res.json();
    const scale = body.checks.find((c: { plan: string }) => c.plan === 'scale');
    expect(scale.status).toBe('not_configured');
    expect(scale.priceId).toBeNull();
  });

  it('flags a price that resolves but is archived or priced wrong', async () => {
    stripePrices.retrieve = async (id) => {
      if (id === 'price_starter') return { ...livePrice(id, 1500), active: false };
      if (id === 'price_pro') return livePrice(id, 3900);
      if (id === 'price_scale') return { ...livePrice(id, 9900), currency: 'usd' };
      throw resourceMissing(id);
    };

    const app = await createApp();
    const res = await getPriceCheck(app, 'test_admin_secret');

    expect(res.status).toBe(503);
    const body = await res.json();
    const starter = body.checks.find((c: { plan: string }) => c.plan === 'starter');
    expect(starter.status).toBe('mismatch');
    expect(starter.problems).toEqual(['Price is archived in Stripe.', 'Price is 1500 minor units, expected 1000.']);
    const scale = body.checks.find((c: { plan: string }) => c.plan === 'scale');
    expect(scale.problems).toEqual(['Price is in usd, expected eur.']);
  });

  // ATY-457. `unit_amount` alone does not say whether €99 is the total or a base
  // VAT is added to, and ATY-456 turns on exactly that. The three values are
  // reported verbatim, including the `unspecified` Stripe writes as a null.
  it('reports each Price tax_behavior, defaulting a null to unspecified', async () => {
    stripePrices.retrieve = async (id: string) => {
      if (id === 'price_starter') return { ...livePrice(id, 1000), tax_behavior: 'inclusive' };
      if (id === 'price_pro') return { ...livePrice(id, 3900), tax_behavior: 'exclusive' };
      if (id === 'price_scale') return { ...livePrice(id, 9900), tax_behavior: null };
      throw resourceMissing(id);
    };

    const res = await getPriceCheck(await createApp(), 'test_admin_secret');
    const body = await res.json();
    expect(
      body.checks.map((c: { plan: string; stripe: { taxBehavior: string } }) => [c.plan, c.stripe.taxBehavior]),
    ).toEqual([
      ['starter', 'inclusive'],
      ['pro', 'exclusive'],
      ['scale', 'unspecified'],
    ]);
    // Reported, not judged: which behaviour is correct is a tax question, so an
    // `exclusive` Price must not turn the money-path verdict red.
    expect(body.ok).toBe(true);
  });

  it('never echoes the Stripe secret key', async () => {
    const app = await createApp();
    const res = await getPriceCheck(app, 'test_admin_secret');
    expect(await res.text()).not.toContain('sk_test_123');
  });

  it('returns 401 without the admin secret', async () => {
    const app = await createApp();
    expect((await getPriceCheck(app)).status).toBe(401);
    expect((await getPriceCheck(app, 'wrong_secret')).status).toBe(401);
  });
});

/**
 * The one assertion that rules out ATY-40 rather than describing it: the link a
 * buyer is actually redirected to charges the Price this app provisions from.
 *
 * A `checks[]` block that is entirely `ok` says nothing about this — the Price
 * can be perfect and the link can charge a different one. These tests exist so
 * that if the two ever come apart, something fails before a card does.
 */
describe('GET /admin/stripe-price-check — Payment Link linkage', () => {
  // The healthy world: one live Payment Link per buyable tier, each charging the
  // Price its tier provisions from. Scale has no link, as in production.
  beforeEach(() => {
    stripeLinks.list = [
      { id: 'plink_starter', url: STARTER_LINK, active: true },
      { id: 'plink_pro', url: PRO_LINK, active: true },
    ];
    stripeLinks.lineItems = new Map([
      ['plink_starter', [lineItem('price_starter')]],
      ['plink_pro', [lineItem('price_pro')]],
    ]);
  });

  async function linkage(plan: string) {
    const res = await getPriceCheck(await createApp(), 'test_admin_secret');
    const body = await res.json();
    return {
      body,
      tier: body.paymentLinks.checks.find((c: { plan: string }) => c.plan === plan),
    };
  }

  it('confirms the linkage for the tiers that are buyable, and reports Scale as unbuyable', async () => {
    const { body, tier } = await linkage('starter');
    expect(tier).toMatchObject({
      checkoutUrl: STARTER_LINK,
      paymentLinkFound: true,
      linkActive: true,
      linkedPriceMatchesConfigured: true,
      status: 'ok',
    });
    expect(body.paymentLinks.checks.find((c: { plan: string }) => c.plan === 'pro')).toMatchObject({
      checkoutUrl: PRO_LINK,
      linkedPriceMatchesConfigured: true,
      status: 'ok',
    });
    // No Scale link exists, so no Scale payment can be taken — and therefore
    // none can be dropped. Unbuyable is a finding, not a silent-failure risk.
    expect(body.paymentLinks.checks.find((c: { plan: string }) => c.plan === 'scale')).toMatchObject({
      checkoutUrl: null,
      paymentLinkFound: false,
      linkedPriceMatchesConfigured: null,
      status: 'no_checkout_url',
    });
    expect(body.paymentLinks.ok).toBe(false);
    expect(body.paymentLinks.truncated).toBe(false);
  });

  // The whole reason this check cannot be done from the pricing page: both
  // Prices are €10/month in EUR and both resolve, so `checks[]` is green while
  // every Starter purchase silently provisions nobody.
  it('catches a link charging a different Price of the same amount', async () => {
    stripePrices.retrieve = async (id: string) =>
      id === 'price_starter' || id === 'price_starter_old'
        ? livePrice(id, 1000)
        : id === 'price_pro'
          ? livePrice(id, 3900)
          : livePrice(id, 9900);
    stripeLinks.lineItems.set('plink_starter', [lineItem('price_starter_old')]);

    const { body, tier } = await linkage('starter');
    expect(body.ok).toBe(true); // the Price config itself is still perfect
    expect(tier.paymentLinkFound).toBe(true);
    expect(tier.linkActive).toBe(true);
    expect(tier.linkedPriceMatchesConfigured).toBe(false);
    expect(tier.status).toBe('wrong_price');
    expect(tier.problems[0]).toContain('does not charge STRIPE_PRICE_STARTER');
    // Nothing in the linkage report may carry a Price id: its reader is a
    // world-readable Actions log.
    expect(JSON.stringify(body.paymentLinks)).not.toContain('price_');
  });

  it('reports a deactivated link as found but not live', async () => {
    stripeLinks.list = [{ id: 'plink_pro', url: PRO_LINK, active: false }];

    const { tier } = await linkage('pro');
    expect(tier).toMatchObject({
      paymentLinkFound: true,
      linkActive: false,
      linkedPriceMatchesConfigured: true,
      status: 'link_inactive',
    });
  });

  it('reports a link with no line items as unmatched rather than vacuously matched', async () => {
    stripeLinks.lineItems.set('plink_starter', []);

    const { tier } = await linkage('starter');
    expect(tier.lineItemCount).toBe(0);
    expect(tier.linkedPriceMatchesConfigured).toBe(false);
  });

  it('honours a STRIPE_PAYMENT_LINK_* override and flags it when Stripe has no such link', async () => {
    process.env.STRIPE_PAYMENT_LINK_STARTER = 'https://buy.stripe.com/retired_link';

    const { tier } = await linkage('starter');
    expect(tier.checkoutUrl).toBe('https://buy.stripe.com/retired_link');
    expect(tier.paymentLinkFound).toBe(false);
    expect(tier.status).toBe('link_not_found');
  });

  it('separates an unprovable linkage from a broken one when Stripe cannot be reached', async () => {
    stripeLinks.listError = () => {
      throw new stripePrices.StripeError('network');
    };

    const { tier } = await linkage('starter');
    expect(tier.status).toBe('error');
    expect(tier.linkedPriceMatchesConfigured).toBeNull();
    expect(tier.problems[0]).toContain('unproven, not broken');
  });

  // ATY-457. Before this, the only read of these three on a live link came out
  // of a Payment Link *create* response (`settingsMirroredFrom`), so answering
  // "does Pro collect a VAT id?" cost a live write. Read-only now.
  it("reports each live link's own tax, tax-id and address collection", async () => {
    stripeLinks.list = [
      { id: 'plink_starter', url: STARTER_LINK, active: true, billing_address_collection: 'required' },
      {
        id: 'plink_pro',
        url: PRO_LINK,
        active: true,
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true, required: 'if_supported' },
      },
    ];

    const { body, tier } = await linkage('pro');
    expect(tier.taxSettings).toEqual({
      automaticTax: true,
      taxIdCollection: 'if_supported',
      billingAddressCollection: 'auto',
    });
    // Stripe's own documented defaults, not nulls: a link that reports nothing
    // for these fields does collect nothing, and that is the answer.
    expect(body.paymentLinks.checks.find((c: { plan: string }) => c.plan === 'starter').taxSettings).toEqual({
      automaticTax: false,
      taxIdCollection: 'disabled',
      billingAddressCollection: 'required',
    });
    // Still nothing a world-readable log may not carry.
    expect(JSON.stringify(body.paymentLinks)).not.toContain('price_');
    expect(JSON.stringify(body.paymentLinks)).not.toContain('plink_');
  });

  it('leaves the settings null for a tier with no resolved link, rather than reporting defaults', async () => {
    const { body } = await linkage('scale');
    // Scale has no link here. `{ automaticTax: false }` would read as "measured
    // and off" for a link that was never found at all.
    expect(body.paymentLinks.checks.find((c: { plan: string }) => c.plan === 'scale').taxSettings).toBeNull();
  });
});

/**
 * The whole point of ADMIN_STATS_TOKEN: a bearer that reads the funnel must not
 * also be able to reset every free quota and log out every session. If any of
 * these four start passing the wrong way, the read-only grant is no longer read-only.
 */
describe('admin token scoping', () => {
  const STATS_TOKEN = 'test_stats_token';

  beforeEach(() => {
    process.env.ADMIN_STATS_TOKEN = STATS_TOKEN;
  });

  it('accepts ADMIN_STATS_TOKEN on GET /admin/stats', async () => {
    const app = await createApp();
    const res = await getStats(app, STATS_TOKEN);
    expect(res.status).toBe(200);
    expect((await res.json()).users_total).toBe(0);
  });

  it('rejects ADMIN_STATS_TOKEN on POST /admin/reset-free-quotas with 401', async () => {
    const user = createUser('free@example.com', 'free');
    createApiKey(user.id);
    getDb().prepare('UPDATE users SET calls_used = 42 WHERE id = ?').run(user.id);

    const app = await createApp();
    const res = await postReset(app, STATS_TOKEN);
    expect(res.status).toBe(401);
    // the destructive side effect must not have run
    expect(findUserByEmail('free@example.com')!.calls_used).toBe(42);
  });

  it('still accepts ADMIN_CRON_SECRET on both routes', async () => {
    const app = await createApp();
    expect((await getStats(app, 'test_admin_secret')).status).toBe(200);
    expect((await postReset(app, 'test_admin_secret')).status).toBe(200);
  });

  it('rejects an unauthenticated caller on both routes', async () => {
    const app = await createApp();
    expect((await getStats(app)).status).toBe(401);
    expect((await postReset(app)).status).toBe(401);
  });

  it('serves stats on ADMIN_CRON_SECRET alone while the stats token is unset', async () => {
    delete process.env.ADMIN_STATS_TOKEN;
    const app = await createApp();
    expect((await getStats(app, 'test_admin_secret')).status).toBe(200);
  });

  it('does not authenticate an empty-string credential', async () => {
    process.env.ADMIN_STATS_TOKEN = '';
    const app = await createApp();
    expect((await getStats(app, '')).status).toBe(401);
  });

  it('serves stats on ADMIN_STATS_TOKEN alone while the cron secret is unset', async () => {
    delete process.env.ADMIN_CRON_SECRET;
    const app = await createApp();
    expect((await getStats(app, STATS_TOKEN)).status).toBe(200);
    // reset-free-quotas has no credential left to accept
    expect((await postReset(app, STATS_TOKEN)).status).toBe(500);
  });
});

// ATY-271: an unset ADMIN_CRON_SECRET makes every reset-free-quotas run answer
// 500, which is indistinguishable from any other failure to the GitHub Action.
// It is knowable at boot, so it is said at boot.
describe('reportAdminCronConfig', () => {
  it('logs an actionable error when the cron secret is unset', async () => {
    delete process.env.ADMIN_CRON_SECRET;
    const { reportAdminCronConfig } = await import('../../src/api/admin');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(reportAdminCronConfig()).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
    const message = error.mock.calls[0]?.[0] as string;
    expect(message).toContain('ADMIN_CRON_SECRET is not set');
    expect(message).toContain('fly secrets set ADMIN_CRON_SECRET');

    error.mockRestore();
  });

  it('treats a blank secret as unset', async () => {
    process.env.ADMIN_CRON_SECRET = '   ';
    const { reportAdminCronConfig } = await import('../../src/api/admin');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(reportAdminCronConfig()).toBe(true);

    error.mockRestore();
  });

  it('stays quiet when the secret is configured', async () => {
    process.env.ADMIN_CRON_SECRET = 'test_admin_secret';
    const { reportAdminCronConfig } = await import('../../src/api/admin');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(reportAdminCronConfig()).toBe(false);
    expect(error).not.toHaveBeenCalled();

    error.mockRestore();
  });
});

function getTemplateUsageRes(app: Hono, secret?: string, query = '') {
  const headers: Record<string, string> = {};
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return app.request(`/admin/template-usage${query}`, { method: 'GET', headers });
}

describe('GET /admin/template-usage', () => {
  it('counts renders per template company-wide, keeping the no-template bucket separate', async () => {
    const alice = seedUser('alice@example.com', 'pro', 100);
    const bob = seedUser('bob@example.com', 'free', 100);

    // Two keys both rendering `event`, so `users` must be 2 while `renders` is 3.
    seedRender(alice.user.id, alice.apiKey.id, 1, { template: 'event' }, '/render', 'event');
    seedRender(alice.user.id, alice.apiKey.id, 2, { template: 'event' }, '/render', 'event');
    seedRender(bob.user.id, bob.apiKey.id, 3, { template: 'event' }, '/render', 'event');
    // An explicit `default` must not be folded into the no-template bucket.
    seedRender(alice.user.id, alice.apiKey.id, 4, { template: 'default' }, '/render', 'default');
    // A /render body that omitted `template` entirely.
    seedRender(bob.user.id, bob.apiKey.id, 5, { title: 'x' }, '/render');
    // Outside the default 30-day window.
    seedRender(alice.user.id, alice.apiKey.id, 24 * 40, { template: 'event' }, '/render', 'event');

    const app = await createApp();
    const res = await getTemplateUsageRes(app, 'test_admin_secret');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.window_days).toBe(30);
    expect(body.attribution.renders_in_window).toBe(5);

    const byTemplate = Object.fromEntries(body.rows.map((r: { template: string }) => [r.template, r]));
    expect(byTemplate.event).toMatchObject({ renders: 3, users: 2, share_pct: 60 });
    expect(byTemplate.default).toMatchObject({ renders: 1, users: 1, share_pct: 20 });
    expect(byTemplate['(none)']).toMatchObject({ renders: 1, users: 1, share_pct: 20 });

    // Shares cover the window exactly — nothing was dropped.
    const totalRenders = body.rows.reduce((sum: number, r: { renders: number }) => sum + r.renders, 0);
    expect(totalRenders).toBe(body.attribution.renders_in_window);
  });

  it('separates batch rows from genuinely absent templates in the attribution', async () => {
    const user = seedUser('batch@example.com', 'scale', 100);

    // A batch names its template per item, so the row carries none at top level.
    seedRender(user.user.id, user.apiKey.id, 1, { items: [{ template: 'event' }] }, '/render/batch');
    // A plain /render that simply omitted `template`.
    seedRender(user.user.id, user.apiKey.id, 2, { title: 'x' }, '/render');
    seedRender(user.user.id, user.apiKey.id, 3, { template: 'pricing' }, '/render', 'pricing');

    const app = await createApp();
    const body = await (await getTemplateUsageRes(app, 'test_admin_secret')).json();

    expect(body.attribution).toMatchObject({
      renders_in_window: 3,
      renders_with_explicit_template: 1,
      no_template_key_renders: 1,
      batch_payload_renders: 1,
    });
    // Both untemplated rows still land in one reported bucket.
    const none = body.rows.find((r: { template: string }) => r.template === '(none)');
    expect(none.renders).toBe(2);
  });

  it('honours the days window and clamps it to the documented maximum', async () => {
    const user = seedUser('window@example.com', 'pro', 24 * 400);
    seedRender(user.user.id, user.apiKey.id, 24 * 10, { template: 'event' }, '/render', 'event');
    seedRender(user.user.id, user.apiKey.id, 24 * 200, { template: 'event' }, '/render', 'event');

    const app = await createApp();

    const week = await (await getTemplateUsageRes(app, 'test_admin_secret', '?days=7')).json();
    expect(week.window_days).toBe(7);
    expect(week.attribution.renders_in_window).toBe(0);
    expect(week.rows).toEqual([]);

    const year = await (await getTemplateUsageRes(app, 'test_admin_secret', '?days=9999')).json();
    expect(year.window_days).toBe(365);
    expect(year.max_window_days).toBe(365);
    expect(year.attribution.renders_in_window).toBe(2);

    // A junk or out-of-range value must not widen the window silently.
    const junk = await (await getTemplateUsageRes(app, 'test_admin_secret', '?days=abc')).json();
    expect(junk.window_days).toBe(30);
    const zero = await (await getTemplateUsageRes(app, 'test_admin_secret', '?days=0')).json();
    expect(zero.window_days).toBe(1);
  });

  it('reports an empty window without dividing by zero', async () => {
    const app = await createApp();
    const body = await (await getTemplateUsageRes(app, 'test_admin_secret')).json();
    expect(body.rows).toEqual([]);
    expect(body.attribution.renders_in_window).toBe(0);
  });

  it('requires an admin credential', async () => {
    const app = await createApp();
    expect((await getTemplateUsageRes(app)).status).toBe(401);
    expect((await getTemplateUsageRes(app, 'wrong_secret')).status).toBe(401);
  });

  it('accepts the read-only stats token', async () => {
    process.env.ADMIN_STATS_TOKEN = 'test_stats_token';
    const app = await createApp();
    expect((await getTemplateUsageRes(app, 'test_stats_token')).status).toBe(200);
  });
});
