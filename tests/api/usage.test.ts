import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { UsageResult } from '../../sdk';
import { usageRoute } from '../../src/api/usage';
import { closeDb, createApiKey, createUser, incrementUsage, logRender } from '../../src/db';
import { authMiddleware } from '../../src/middleware/auth';

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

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
});
