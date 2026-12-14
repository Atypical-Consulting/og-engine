import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { triggersRoute } from '../../src/api/triggers';
import { closeDb, createApiKey, createUser, incrementUsage, PLAN_LIMITS } from '../../src/db';
import { registerFonts } from '../../src/engine/fonts';
import { authMiddleware, quotaGate } from '../../src/middleware/auth';

const __dirname = dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  await registerFonts(join(__dirname, '..', '..', 'fonts'));
});

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

/**
 * Mirrors the /triggers mounts in src/index.ts. Creating, listing and deleting
 * a trigger consumes no renders and carries no quota gate; firing one runs a
 * real renderCard(), so /triggers/:id/fire keeps it (ATY-298). The mount is
 * pinned by tests/middleware/quota-gate-mounts.test.ts.
 */
function createApp() {
  const app = new Hono();
  app.use('/triggers', authMiddleware());
  app.use('/triggers/*', authMiddleware());
  app.use('/triggers/:id/fire', quotaGate());
  app.route('/', triggersRoute);
  return app;
}

describe('POST /triggers', () => {
  it('creates a webhook trigger', async () => {
    const user = createUser('trigger@example.com');
    const record = createApiKey(user.id);
    const app = createApp();

    const res = await app.request('/triggers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
      body: JSON.stringify({
        url: 'https://example.com/callback',
        renderConfig: { format: 'og', title: 'Trigger Test' },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBeTruthy();
    expect(body.secret).toMatch(/^whsec_/);
    expect(body.url).toBe('https://example.com/callback');
  });

  it('returns 401 without auth', async () => {
    const app = createApp();
    const res = await app.request('/triggers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com', renderConfig: { format: 'og', title: 'X' } }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 400 for invalid URL', async () => {
    const user = createUser('bad@example.com');
    const record = createApiKey(user.id);
    const app = createApp();

    const res = await app.request('/triggers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
      body: JSON.stringify({
        url: 'not-a-url',
        renderConfig: { format: 'og', title: 'X' },
      }),
    });
    expect(res.status).toBe(400);
  });
});

describe('GET /triggers', () => {
  it('lists webhook triggers', async () => {
    const user = createUser('list@example.com');
    const record = createApiKey(user.id);
    const app = createApp();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` };

    await app.request('/triggers', {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'https://a.com/cb', renderConfig: { format: 'og', title: 'A' } }),
    });

    const res = await app.request('/triggers', { headers });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.triggers).toHaveLength(1);
  });
});

describe('DELETE /triggers/:id', () => {
  it('deletes a trigger', async () => {
    const user = createUser('del@example.com');
    const record = createApiKey(user.id);
    const app = createApp();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` };

    const createRes = await app.request('/triggers', {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'https://x.com/cb', renderConfig: { format: 'og', title: 'X' } }),
    });
    const { id } = await createRes.json();

    const res = await app.request(`/triggers/${id}`, { method: 'DELETE', headers });
    expect(res.status).toBe(200);

    // Verify it's gone from list
    const listRes = await app.request('/triggers', { headers });
    const body = await listRes.json();
    expect(body.triggers).toHaveLength(0);
  });
});

// ATY-298 audit of /triggers: it was mounted behind the same unconditional
// quota check as /usage. The CRUD half was the same defect and is fixed; the
// fire half genuinely renders, so it keeps the gate.
describe('/triggers at quota', () => {
  /** A user whose free quota is exactly exhausted, plus one saved trigger. */
  async function atQuotaWithTrigger(email: string) {
    const user = createUser(email);
    const record = createApiKey(user.id);
    const app = createApp();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` };

    const createRes = await app.request('/triggers', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: 'https://example.com/cb',
        renderConfig: { format: 'og', title: 'Quota' },
      }),
    });
    expect(createRes.status).toBe(201);
    const { id } = await createRes.json();

    incrementUsage(user.id, PLAN_LIMITS.free); // 500/500
    return { app, headers, id };
  }

  it('still lists triggers — a read consumes nothing', async () => {
    const { app, headers } = await atQuotaWithTrigger('triggers-list-quota@example.com');

    const res = await app.request('/triggers', { headers });
    expect(res.status).toBe(200);
    expect((await res.json()).triggers).toHaveLength(1);
  });

  it('still creates a trigger — saving config consumes nothing', async () => {
    const { app, headers } = await atQuotaWithTrigger('triggers-create-quota@example.com');

    const res = await app.request('/triggers', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: 'https://example.com/second',
        renderConfig: { format: 'og', title: 'Second' },
      }),
    });
    expect(res.status).toBe(201);
  });

  it('still deletes a trigger', async () => {
    const { app, headers, id } = await atQuotaWithTrigger('triggers-delete-quota@example.com');

    const res = await app.request(`/triggers/${id}`, { method: 'DELETE', headers });
    expect(res.status).toBe(200);
  });

  // The load-bearing half: firing calls renderCard(). /triggers carries no
  // usageTracking, so the gate is the only thing bounding renders here.
  it('refuses to fire — firing renders, and renders are metered', async () => {
    const { app, headers, id } = await atQuotaWithTrigger('triggers-fire-quota@example.com');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const res = await app.request(`/triggers/${id}/fire`, { method: 'POST', headers });
      expect(res.status).toBe(429);
      const body = await res.json();
      expect(body.error).toBe('quota_exceeded');
      expect(body.details.upgradeUrl).toBe('https://og-engine.com/pricing');
      // No render happened, so no callback was delivered.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
