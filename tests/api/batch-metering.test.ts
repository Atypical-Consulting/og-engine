import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The renderer is mocked so a failing item is deterministic and cheap: the
// metering contract is about *how many* items were fulfilled, not about pixels.
// Same device as tests/api/batch-render-failure.test.ts — no schema-valid item
// can make the real renderer throw.
vi.mock('../../src/engine/renderer', () => ({
  renderCard: vi.fn(async (opts: { title: string }) => {
    if (opts.title.startsWith('explode')) throw new Error('Unknown format: og');
    return {
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      contentType: 'image/png',
      width: 1200,
      height: 630,
      titleTotalLines: 1,
      titleVisibleLines: 1,
      descTotalLines: 0,
      descVisibleLines: 0,
      overflow: false,
    };
  }),
}));

const { batchRoute } = await import('../../src/api/batch');
const { renderRoute } = await import('../../src/api/render');
const { renderFromUrlRoute } = await import('../../src/api/render-from-url');
const { closeDb, createApiKey, createUser, findUserById, getRenderHistory, incrementUsage, updatePlan } = await import(
  '../../src/db'
);
const { authMiddleware, usageTracking } = await import('../../src/middleware/auth');

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

/** Mirrors the /render/batch stack in src/index.ts, minus planGate. */
function batchApp() {
  const app = new Hono();
  app.use('/render/batch', authMiddleware(), usageTracking('/render/batch'));
  app.route('/', batchRoute);
  return app;
}

/** A Pro user — batch is Pro/Scale-gated, and 50k is the tier under discussion. */
function proUser(email: string) {
  const user = createUser(email);
  updatePlan(user.id, 'pro');
  return { user, record: createApiKey(user.id) };
}

function callsUsed(userId: string): number {
  const fresh = findUserById(userId);
  if (!fresh) throw new Error(`user ${userId} vanished`);
  return fresh.calls_used;
}

function items(count: number, failAt: number[] = []) {
  return Array.from({ length: count }, (_, i) => ({
    format: 'og',
    title: failAt.includes(i) ? `explode-${i}` : `Item ${i}`,
  }));
}

function postBatch(app: Hono, key: string, body: unknown) {
  return app.request('/render/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

describe('POST /render/batch — quota is metered per render, not per request', () => {
  it('bills 10 for a 10-item batch where every item succeeds', async () => {
    const { user, record } = proUser('batch-all-ok@example.com');
    const before = callsUsed(user.id);

    const res = await postBatch(batchApp(), record.key, { items: items(10) });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Batch-Count')).toBe('10');
    expect(res.headers.get('X-Batch-Errors')).toBe('0');
    expect(callsUsed(user.id) - before).toBe(10);
  });

  it('bills 7 for a 10-item batch where 3 items fail', async () => {
    const { user, record } = proUser('batch-partial@example.com');
    const before = callsUsed(user.id);

    const res = await postBatch(batchApp(), record.key, { items: items(10, [2, 5, 9]) });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Batch-Count')).toBe('7');
    expect(res.headers.get('X-Batch-Errors')).toBe('3');
    // The header and the meter are the same number by construction.
    expect(callsUsed(user.id) - before).toBe(7);
  });

  it('bills 0 when every item fails and the batch returns 400', async () => {
    const { user, record } = proUser('batch-all-fail@example.com');
    const before = callsUsed(user.id);

    const res = await postBatch(batchApp(), record.key, { items: items(4, [0, 1, 2, 3]) });

    expect(res.status).toBe(400);
    expect(callsUsed(user.id) - before).toBe(0);
  });

  it('bills 0 for a schema-invalid envelope', async () => {
    const { user, record } = proUser('batch-bad-envelope@example.com');
    const before = callsUsed(user.id);

    const res = await postBatch(batchApp(), record.key, { items: [] });

    expect(res.status).toBe(400);
    expect(callsUsed(user.id) - before).toBe(0);
  });

  it('bills a 50-item batch as 50, the full documented cap', async () => {
    const { user, record } = proUser('batch-cap@example.com');
    const before = callsUsed(user.id);

    const res = await postBatch(batchApp(), record.key, { items: items(50) });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Batch-Count')).toBe('50');
    // The defect this guards: before ATY-247 this delta was 1, not 50.
    expect(callsUsed(user.id) - before).toBe(50);
  });
});

// The pre-flight gate (ATY-250). authMiddleware can only ask "any room left?",
// so the batch route asks "room for N?" after the envelope parse. Before this,
// a batch at 49,990/50,000 was admitted whole and metered to 50,040.
describe('POST /render/batch — a batch that does not fit is rejected whole', () => {
  it('429s a 3-item batch with 1 render left, and does not move the meter', async () => {
    const { user, record } = proUser('batch-no-room@example.com');

    incrementUsage(user.id, 49_999);
    expect(callsUsed(user.id)).toBe(49_999);

    const res = await postBatch(batchApp(), record.key, { items: items(3) });

    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: string; details: Record<string, number> };
    expect(body.error).toBe('quota_exceeded');
    expect(body.details.requested).toBe(3);
    expect(body.details.remaining).toBe(1);
    expect(callsUsed(user.id)).toBe(49_999);
  });

  it('rejects before rendering: no X-Batch-Count, no render_history row', async () => {
    const { user, record } = proUser('batch-no-render@example.com');

    incrementUsage(user.id, 49_990);
    const res = await postBatch(batchApp(), record.key, { items: items(50) });

    expect(res.status).toBe(429);
    expect(res.headers.get('X-Batch-Count')).toBeNull();
    expect(res.headers.get('X-Batch-Errors')).toBeNull();
    expect(getRenderHistory(user.id, { limit: 10, offset: 0 })).toHaveLength(0);
    expect(callsUsed(user.id)).toBe(49_990);
  });

  it('admits the batch that exactly fills the quota', async () => {
    const { user, record } = proUser('batch-exact-fit@example.com');

    incrementUsage(user.id, 49_950);
    const res = await postBatch(batchApp(), record.key, { items: items(50) });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Batch-Count')).toBe('50');
    // Lands exactly on the limit, never past it.
    expect(callsUsed(user.id)).toBe(50_000);
  });

  it('still 429s when the quota is already exhausted (authMiddleware gate)', async () => {
    const { user, record } = proUser('batch-already-empty@example.com');

    incrementUsage(user.id, 50_000);
    const res = await postBatch(batchApp(), record.key, { items: items(1) });

    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toBe('quota_exceeded');
    expect(callsUsed(user.id)).toBe(50_000);
  });
});

describe('single-render endpoints still bill exactly 1', () => {
  it('bills 1 per /render call', async () => {
    const { user, record } = proUser('single-render@example.com');
    const app = new Hono();
    app.use('/render', authMiddleware(), usageTracking('/render'));
    app.route('/', renderRoute);

    const before = callsUsed(user.id);
    const res = await app.request('/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
      body: JSON.stringify({ format: 'og', title: 'One render' }),
    });

    expect(res.status).toBe(200);
    // No X-Batch-Count on this response, so billableRenders() falls back to 1.
    expect(res.headers.get('X-Batch-Count')).toBeNull();
    expect(callsUsed(user.id) - before).toBe(1);
  });

  it('bills 1 per /render/from-url call', async () => {
    const { user, record } = proUser('single-from-url@example.com');
    const app = new Hono();
    app.use('/render/from-url', authMiddleware(), usageTracking('/render/from-url'));
    app.route('/', renderFromUrlRoute);

    // The route's only outbound call is the page fetch; stub it rather than
    // reach the network from a unit test.
    const fetchStub = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html><head><title>Scraped</title></head><body></body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    try {
      const before = callsUsed(user.id);
      const res = await app.request('/render/from-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
        body: JSON.stringify({ url: 'https://example.com/post' }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Batch-Count')).toBeNull();
      expect(callsUsed(user.id) - before).toBe(1);
    } finally {
      fetchStub.mockRestore();
    }
  });
});
