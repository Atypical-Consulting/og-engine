import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { triggersRoute } from '../../src/api/triggers';
import {
  type ApiKeyRecord,
  closeDb,
  createApiKey,
  createUser,
  findUserById,
  getDb,
  getUsageStats,
  incrementUsage,
  type UserRecord,
} from '../../src/db';
import { registerFonts } from '../../src/engine/fonts';
import { authMiddleware, quotaGate, usageTracking } from '../../src/middleware/auth';

/**
 * POST /triggers/:id/fire runs a real renderCard() and hands the PNG to the
 * caller. Before ATY-302 it carried no usageTracking, so a saved trigger was an
 * unmetered render endpoint: nothing incremented calls_used, nothing landed in
 * render_history, and GET /usage reported a number that understated reality.
 *
 * These tests fail if the meter is ever taken back off this path.
 */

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

afterEach(() => {
  vi.restoreAllMocks();
});

/** Mirrors the /triggers stack in src/index.ts. */
function triggerApp() {
  const app = new Hono();
  app.use('/triggers', authMiddleware());
  app.use('/triggers/*', authMiddleware());
  app.use('/triggers/:id/fire', quotaGate(), usageTracking('/triggers/fire'));
  app.route('/', triggersRoute);
  return app;
}

function freshUser(email: string): { user: UserRecord; record: ApiKeyRecord } {
  const user = createUser(email);
  return { user, record: createApiKey(user.id) };
}

function callsUsed(userId: string): number {
  const fresh = findUserById(userId);
  if (!fresh) throw new Error(`user ${userId} vanished`);
  return fresh.calls_used;
}

function historyRows(userId: string) {
  return getDb().prepare('SELECT endpoint, render_time_ms FROM render_history WHERE user_id = ?').all(userId) as {
    endpoint: string;
    render_time_ms: number | null;
  }[];
}

/**
 * The callback is the handler's only outbound call. Stubbing it keeps the test
 * off the network and lets a delivery failure be deterministic.
 */
function stubCallback(response: Response | Error) {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => (response instanceof Error ? Promise.reject(response) : response.clone()));
}

async function createTrigger(app: Hono, key: string, renderConfig: object) {
  const res = await app.request('/triggers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ url: 'https://example.com/callback', renderConfig }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
}

function fire(app: Hono, key: string, id: string, body: object = {}) {
  return app.request(`/triggers/${id}/fire`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

describe('POST /triggers/:id/fire — a trigger fire costs one render', () => {
  it('increments calls_used by exactly 1 and writes one render_history row', async () => {
    const { user, record } = freshUser('fire-bills-one@example.com');
    const app = triggerApp();
    const id = await createTrigger(app, record.key, { format: 'og', title: 'Metered Trigger' });

    const before = callsUsed(user.id);
    stubCallback(new Response(null, { status: 200 }));

    const res = await fire(app, record.key, id);

    expect(res.status).toBe(200);
    expect((await res.json()).deliveryStatus).toBe('delivered');
    // The defect this guards: before ATY-302 this delta was 0.
    expect(callsUsed(user.id) - before).toBe(1);

    const rows = historyRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].endpoint).toBe('/triggers/fire');
    // Non-null and a real measurement — usageTracking reads X-Render-Time-Ms
    // off the response, so a handler that stops setting it silently nulls this.
    expect(rows[0].render_time_ms).not.toBeNull();
    expect(rows[0].render_time_ms).toBeGreaterThan(0);
  });

  it('reports the fire in GET /usage under quota.used and usage.byEndpoint', async () => {
    const { user, record } = freshUser('fire-shows-in-usage@example.com');
    const app = triggerApp();
    const id = await createTrigger(app, record.key, { format: 'og', title: 'Visible Trigger' });

    stubCallback(new Response(null, { status: 200 }));
    await fire(app, record.key, id);
    await fire(app, record.key, id);

    // The two numbers GET /usage serves: quota.used comes from the user row,
    // usage.byEndpoint from render_history (see src/api/usage.ts).
    expect(callsUsed(user.id)).toBe(2);
    const stats = getUsageStats(user.id);
    expect(stats.byEndpoint['/triggers/fire']).toBe(2);
    expect(stats.total).toBe(2);
  });

  it('still bills when the callback rejects the delivery', async () => {
    const { user, record } = freshUser('fire-callback-500@example.com');
    const app = triggerApp();
    const id = await createTrigger(app, record.key, { format: 'og', title: 'Undeliverable' });

    stubCallback(new Response('nope', { status: 500 }));

    const res = await fire(app, record.key, id);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.deliveryStatus).toBe('failed');
    // The render happened and cost us the CPU before we dialled the callback.
    // Not billing it would make "point the trigger at a URL that 500s" a free
    // render — see the note on the handler in src/api/triggers.ts.
    expect(callsUsed(user.id)).toBe(1);
    expect(historyRows(user.id)).toHaveLength(1);
  });

  it('still bills when the callback host is unreachable', async () => {
    const { user, record } = freshUser('fire-callback-throws@example.com');
    const app = triggerApp();
    const id = await createTrigger(app, record.key, { format: 'og', title: 'Unreachable' });

    stubCallback(new Error('ECONNREFUSED'));

    const res = await fire(app, record.key, id);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.deliveryStatus).toBe('failed');
    expect(body.deliveryError).toBe('ECONNREFUSED');
    expect(callsUsed(user.id)).toBe(1);
  });

  it('bills nothing for a trigger that does not exist', async () => {
    const { user, record } = freshUser('fire-404@example.com');
    const app = triggerApp();

    const res = await fire(app, record.key, '00000000-0000-0000-0000-000000000000');

    expect(res.status).toBe(404);
    expect(callsUsed(user.id)).toBe(0);
    expect(historyRows(user.id)).toHaveLength(0);
  });

  it('bills nothing for creating, listing or deleting a trigger', async () => {
    const { user, record } = freshUser('trigger-crud-free@example.com');
    const app = triggerApp();
    const headers = { Authorization: `Bearer ${record.key}` };
    const id = await createTrigger(app, record.key, { format: 'og', title: 'CRUD' });

    await app.request('/triggers', { headers });
    await app.request(`/triggers/${id}`, { method: 'DELETE', headers });

    expect(callsUsed(user.id)).toBe(0);
    expect(historyRows(user.id)).toHaveLength(0);
  });

  it('rejects the fire at quota without billing, and the meter brought the user there', async () => {
    const { user, record } = freshUser('fire-to-quota@example.com');
    const app = triggerApp();
    const id = await createTrigger(app, record.key, { format: 'og', title: 'Last Render' });
    stubCallback(new Response(null, { status: 200 }));

    // Free tier is 500/month (PLAN_LIMITS); walk to one short of it.
    const limit = findUserById(user.id)?.calls_limit;
    if (limit === undefined) throw new Error('no calls_limit');
    incrementUsage(user.id, limit - 1);

    // This one is metering's whole point: the fire that reaches the limit.
    const last = await fire(app, record.key, id);
    expect(last.status).toBe(200);
    expect(callsUsed(user.id)).toBe(limit);

    const over = await fire(app, record.key, id);
    expect(over.status).toBe(429);
    expect((await over.json()).error).toBe('quota_exceeded');
    expect(callsUsed(user.id)).toBe(limit);
  });
});
