import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { usageRoute } from '../../src/api/usage';
import { closeDb, createApiKey, createUser, incrementUsage, logRender, PLAN_LIMITS } from '../../src/db';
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
