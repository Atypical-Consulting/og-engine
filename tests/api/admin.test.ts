import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeDb,
  createApiKey,
  createUser,
  findUserByEmail,
  getDb,
  logRender,
  type Plan,
  toSqliteDateTime,
} from '../../src/db';

// What the mocked Stripe API answers for `prices.retrieve`. Hoisted so the
// `vi.mock` factory can close over it; tests swap in the drift they exercise.
const stripePrices = vi.hoisted(() => {
  class StripeError extends Error {
    code?: string;
  }
  return {
    StripeError,
    retrieve: null as ((id: string) => Promise<unknown>) | null,
  };
});

vi.mock('stripe', () => {
  // biome-ignore lint/complexity/useArrowFunction: function keyword required for `new Stripe()` constructor mock
  const Stripe = vi.fn().mockImplementation(function () {
    return {
      prices: {
        retrieve: vi.fn().mockImplementation(async (id: string) => stripePrices.retrieve?.(id)),
      },
    };
  });
  Object.assign(Stripe, { errors: { StripeError: stripePrices.StripeError } });
  return { default: Stripe };
});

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

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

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
    // free, signed up 10d ago, activated 2h after signup, rendered again 1d ago
    const a = seedUser('a@example.com', 'free', 240);
    seedRender(a.user.id, a.apiKey.id, 238);
    seedRender(a.user.id, a.apiKey.id, 24);
    // starter, signed up 2d ago, activated 4h after signup
    const b = seedUser('b@example.com', 'starter', 48);
    seedRender(b.user.id, b.apiKey.id, 44);
    // free, signed up 40d ago, never activated
    seedUser('c@example.com', 'free', 960);
    // pro with a Stripe customer, signed up 3d ago, never activated
    seedUser('d@example.com', 'pro', 72, 'cus_test_1');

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
    expect(new Date(body.generated_at).toString()).not.toBe('Invalid Date');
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
    const live = seedUser('live@example.com', 'free', 10);
    seedUser('revoked@example.com', 'free', 10);
    getDb().prepare('UPDATE api_keys SET active = 0 WHERE user_id != ?').run(live.user.id);

    const app = await createApp();
    const body = await (await getStats(app, 'test_admin_secret')).json();

    expect(body.api_keys_total).toBe(2);
    expect(body.api_keys_active).toBe(1);
  });

  it('never mutates data', async () => {
    const user = seedUser('read-only@example.com', 'free', 10);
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
    const a = seedUser('webp@example.com', 'free', 240);
    seedRender(a.user.id, a.apiKey.id, 24, { output: { format: 'webp' } });
    // A real body with no `output` block: the schema defaults it to png, so this
    // is honestly attributed, not unattributed.
    const b = seedUser('plain@example.com', 'free', 240);
    seedRender(b.user.id, b.apiKey.id, 48, { title: 'Hello' });
    // No body captured at all — genuinely unattributable, lands in the png bucket.
    const c = seedUser('nobody@example.com', 'free', 240);
    seedRender(c.user.id, c.apiKey.id, 72, {});
    // Batch: the format lives per item, so the top-level lookup misses it.
    const dUser = seedUser('batch@example.com', 'free', 240);
    seedRender(
      dUser.user.id,
      dUser.apiKey.id,
      96,
      { items: [{ title: 'One', output: { format: 'webp' } }] },
      '/render/batch',
    );
    // PDF stays free on every plan; it should still show up in the breakdown.
    const e = seedUser('pdf@example.com', 'starter', 240);
    seedRender(e.user.id, e.apiKey.id, 24, { output: { format: 'pdf' } });
    // Outside the 30-day window — must not appear anywhere.
    const old = seedUser('stale@example.com', 'free', 2400);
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
