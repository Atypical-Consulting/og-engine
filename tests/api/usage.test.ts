import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { UsageResult } from '../../sdk';
import { usageRoute } from '../../src/api/usage';
import {
  closeDb,
  createApiKey,
  createUser,
  getDb,
  incrementUsage,
  logRender,
  PLAN_LIMITS,
  type Plan,
} from '../../src/db';
import { authMiddleware } from '../../src/middleware/auth';

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

/**
 * Mirrors the /usage mount in src/index.ts: authMiddleware() and no quotaGate().
 * The mount itself is pinned by tests/middleware/quota-gate-mounts.test.ts.
 */
function createApp() {
  const app = new Hono();
  app.use('/usage', authMiddleware());
  app.route('/', usageRoute);
  return app;
}

describe('GET /usage', () => {
  it('returns 401 without auth', async () => {
    const app = createApp();
    const res = await app.request('/usage');
    expect(res.status).toBe(401);
  });

  it('returns usage stats with valid auth', async () => {
    const user = createUser('usage@example.com');
    const record = createApiKey(user.id);
    incrementUsage(user.id);
    logRender({
      userId: user.id,
      apiKeyId: record.id,
      endpoint: '/render',
      requestPayload: {},
      format: 'og',
      renderTimeMs: 10.0,
    });

    const app = createApp();
    const res = await app.request('/usage', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan).toBe('free');
    expect(body.quota.limit).toBe(500);
    expect(body.quota.used).toBe(1);
    expect(body.quota.remaining).toBe(499);
    expect(body.usage.total).toBe(1);
  });

  // Guards the SDK's UsageResult against drift in either direction: the key lists
  // below stop type-checking if the interface changes, and the assertions fail if
  // the route stops returning exactly those fields.
  it('returns exactly the fields the SDK UsageResult declares', async () => {
    const topLevel: Record<keyof UsageResult, true> = { plan: true, quota: true, usage: true };
    const quota: Record<keyof UsageResult['quota'], true> = {
      limit: true,
      used: true,
      remaining: true,
      periodStart: true,
    };
    // ATY-406: four keys, not three. #130 adds `byTemplate` to getUsageStats()
    // and src/api/usage.ts returns that record verbatim as `usage`, so this
    // fixture and the SDK interface must both carry it. The mapped type is
    // exhaustive in both directions, so widening one without the other does not
    // type-check — which is what makes the merge order mechanical rather than
    // remembered: this assertion is red until #130 is on dev.
    const usage: Record<keyof UsageResult['usage'], true> = {
      total: true,
      byEndpoint: true,
      byFormat: true,
      byTemplate: true,
    };

    const user = createUser('usage-shape@example.com');
    const record = createApiKey(user.id);

    const app = createApp();
    const res = await app.request('/usage', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    const body = (await res.json()) as UsageResult;

    expect(Object.keys(body).sort()).toEqual(Object.keys(topLevel).sort());
    expect(Object.keys(body.quota).sort()).toEqual(Object.keys(quota).sort());
    expect(Object.keys(body.usage).sort()).toEqual(Object.keys(usage).sort());
    expect(typeof body.quota.periodStart).toBe('string');
  });

  it('returns 401 for invalid key', async () => {
    const app = createApp();
    const res = await app.request('/usage', {
      headers: { Authorization: 'Bearer oge_sk_invalid' },
    });
    expect(res.status).toBe(401);
  });

  // ATY-298. No response header reports remaining quota, so GET /usage is the
  // only way to read it — and it used to 429 at exactly the point a user needs
  // the number. This endpoint consumes nothing; it must answer at quota.
  it('returns 200 at quota, not 429', async () => {
    const user = createUser('at-quota@example.com');
    const record = createApiKey(user.id);
    incrementUsage(user.id, PLAN_LIMITS.free); // 500/500 — exactly at the limit

    const res = await createApp().request('/usage', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.quota.limit).toBe(500);
    expect(body.quota.used).toBe(500);
    expect(body.quota.remaining).toBe(0);
  });

  it('returns 200 past quota, not 429', async () => {
    const user = createUser('over-quota@example.com');
    const record = createApiKey(user.id);
    incrementUsage(user.id, PLAN_LIMITS.free + 40); // batch overshoot, see ATY-247

    const res = await createApp().request('/usage', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.quota.used).toBe(540);
    // remaining floors at 0 rather than going negative.
    expect(body.quota.remaining).toBe(0);
  });
});

/**
 * ATY-536. After a mid-period step-down (ATY-337) `plan` and `quota.limit`
 * legitimately disagree for a whole billing period, and nothing in the payload
 * said so — alerting that reads `quota.limit` could not tell a held ceiling
 * from a plan ceiling.
 *
 * The hold is written by the real webhook path; that path is already covered
 * end to end by tests/api/plan-downgrade-quota.test.ts. What is under test here
 * is only how `/usage` reports the resulting row, so the row is set directly.
 */
function setPlanAndLimit(userId: string, plan: Plan, callsLimit: number): void {
  getDb().prepare('UPDATE users SET plan = ?, calls_limit = ? WHERE id = ?').run(plan, callsLimit, userId);
}

describe('GET /usage reports a held ceiling', () => {
  it('reports planLimit and heldUntilInvoicePaid after a Pro → Starter step-down', async () => {
    const user = createUser('held@example.com');
    const record = createApiKey(user.id);
    setPlanAndLimit(user.id, 'starter', PLAN_LIMITS.pro);
    incrementUsage(user.id, 31_402);

    const res = await createApp().request('/usage', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan).toBe('starter');
    // The ceiling they can render against right now, not the catalogue limit.
    expect(body.quota.limit).toBe(50_000);
    expect(body.quota.used).toBe(31_402);
    expect(body.quota.remaining).toBe(18_598);
    expect(body.quota.planLimit).toBe(10_000);
    expect(body.quota.heldUntilInvoicePaid).toBe(true);
  });

  // The regression risk on this change is telling every customer their quota is
  // held. Absent means absent: the API reference promises the keys are missing,
  // not that they are `false`, so `in` is the assertion and not `=== false`.
  it('omits both keys for a Starter customer on Starter’s own limit', async () => {
    const user = createUser('not-held@example.com');
    const record = createApiKey(user.id);
    setPlanAndLimit(user.id, 'starter', PLAN_LIMITS.starter);

    const res = await createApp().request('/usage', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    const body = await res.json();
    expect(body.quota.limit).toBe(10_000);
    expect('planLimit' in body.quota).toBe(false);
    expect('heldUntilInvoicePaid' in body.quota).toBe(false);
  });

  // A cancellation applies immediately and has no paid period left to hold, so
  // the Free default must not advertise a hold either.
  it('omits both keys on the Free plan', async () => {
    const user = createUser('free-plan@example.com');
    const record = createApiKey(user.id);

    const res = await createApp().request('/usage', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    const body = await res.json();
    expect(body.plan).toBe('free');
    expect(body.quota.limit).toBe(PLAN_LIMITS.free);
    expect('planLimit' in body.quota).toBe(false);
    expect('heldUntilInvoicePaid' in body.quota).toBe(false);
  });
});
