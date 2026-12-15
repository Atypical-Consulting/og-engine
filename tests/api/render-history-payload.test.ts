import { Hono } from 'hono';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression guard for ATY-305: render_history must record what was actually
 * rendered.
 *
 * `usageTracking()` used to recover the request body itself, after `next()`,
 * with `c.req.raw.clone()`. The handler had already consumed the body, so the
 * clone threw `bodyUsed`, a bare `catch {}` swallowed it, and every row landed
 * as `request_payload: '{}'`, `format: 'og'`, `template: NULL`. Nothing failed
 * — /usage and the admin output-format split just reported plausible fiction.
 *
 * So every assertion here is about a *value*, not a shape: if the capture
 * degrades again, these fail instead of passing on an empty object.
 *
 * The renderer is mocked because this file is about what gets logged, not about
 * pixels — same device as tests/api/batch-metering.test.ts.
 */
vi.mock('../../src/engine/renderer', () => ({
  renderCard: vi.fn(async () => ({
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    contentType: 'image/png',
    width: 1200,
    height: 630,
    titleTotalLines: 1,
    titleVisibleLines: 1,
    descTotalLines: 0,
    descVisibleLines: 0,
    overflow: false,
  })),
}));

const { batchRoute } = await import('../../src/api/batch');
const { renderRoute } = await import('../../src/api/render');
const { usageRoute } = await import('../../src/api/usage');
const { closeDb, createApiKey, createUser, getDb, getFunnelStats, updatePlan } = await import('../../src/db');
const { authMiddleware, usageTracking } = await import('../../src/middleware/auth');

interface HistoryRow {
  endpoint: string;
  request_payload: string;
  format: string;
  template: string | null;
}

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

/** Mirrors the /render stack in src/index.ts. */
function renderApp() {
  const app = new Hono();
  app.use('/render', authMiddleware(), usageTracking('/render'));
  app.use('/usage', authMiddleware());
  app.route('/', renderRoute);
  app.route('/', usageRoute);
  return app;
}

function freeUser(email: string) {
  const user = createUser(email);
  return { user, record: createApiKey(user.id) };
}

function history(): HistoryRow[] {
  return getDb().prepare('SELECT * FROM render_history ORDER BY rowid').all() as HistoryRow[];
}

describe('POST /render writes the real request into render_history', () => {
  it('records the requested card format, template and body', async () => {
    const { record } = freeUser('payload-render@example.com');
    const body = { format: 'twitter', template: 'social-card', title: 'Probe' };

    const res = await renderApp().request('/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);

    const rows = history();
    expect(rows).toHaveLength(1);
    // The three columns that were permanently wrong.
    expect(rows[0].format).toBe('twitter');
    expect(rows[0].template).toBe('social-card');
    expect(rows[0].request_payload).not.toBe('{}');
    expect(JSON.parse(rows[0].request_payload)).toEqual(body);
  });

  it('stores the body as sent, so an absent output block stays absent', async () => {
    const { record } = freeUser('payload-defaults@example.com');

    await renderApp().request('/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
      body: JSON.stringify({ format: 'og', title: 'No output block' }),
    });

    // Not the Zod-defaulted object: `$.output.format` must stay missing here or
    // the admin attribution can no longer tell "asked for png" from "said
    // nothing". See OutputFormatAttribution in src/db/index.ts.
    const payload = JSON.parse(history()[0].request_payload) as Record<string, unknown>;
    expect(payload.output).toBeUndefined();
    expect(payload).toEqual({ format: 'og', title: 'No output block' });
  });

  it('still records the payload when the image cache serves the render', async () => {
    const { record } = freeUser('payload-cache@example.com');
    const app = renderApp();
    const body = { format: 'square', template: 'blog-hero', title: 'Cached twice' };
    const send = () =>
      app.request('/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
        body: JSON.stringify(body),
      });

    const first = await send();
    const second = await send();
    expect(first.headers.get('X-Cache')).toBe('miss');
    expect(second.headers.get('X-Cache')).toBe('hit');

    // A cache hit is still a billed render, and it still knows what it rendered.
    const rows = history();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.format)).toEqual(['square', 'square']);
    expect(rows.map((r) => r.template)).toEqual(['blog-hero', 'blog-hero']);
    expect(rows.every((r) => r.request_payload !== '{}')).toBe(true);
  });
});

describe('GET /usage reports the real card-format split', () => {
  it('splits byFormat by what was actually requested', async () => {
    const { record } = freeUser('payload-usage@example.com');
    const app = renderApp();
    const send = (format: string, title: string) =>
      app.request('/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
        body: JSON.stringify({ format, title }),
      });

    await send('twitter', 'One');
    await send('twitter', 'Two');
    await send('og', 'Three');

    const res = await app.request('/usage', { headers: { Authorization: `Bearer ${record.key}` } });
    const payload = (await res.json()) as { usage: { byFormat: Record<string, number> } };

    expect(payload.usage.byFormat).toEqual({ twitter: 2, og: 1 });
  });
});

describe('admin output-format split reads the real output.format', () => {
  it('counts an explicit webp separately from a defaulted png', async () => {
    // Not @example.com: getFunnelStats() excludes reserved domains (ATY-144),
    // so a fixture on one renders every counter below as 0.
    const { record } = freeUser('payload-funnel@acme.com');
    const app = renderApp();
    const send = (body: object) =>
      app.request('/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
        body: JSON.stringify(body),
      });

    await send({ format: 'og', title: 'Explicit webp', output: { format: 'webp' } });
    await send({ format: 'og', title: 'Defaulted png' });

    const stats = getFunnelStats();
    const split = Object.fromEntries(stats.renders_by_output_format.map((r) => [r.output_format, r.renders]));

    // Before ATY-305 this read { png: 2 } no matter what shipped.
    expect(split).toEqual({ webp: 1, png: 1 });
    expect(stats.output_format_attribution.renders_with_explicit_output_format).toBe(1);
    expect(stats.output_format_attribution.renders_without_explicit_output_format).toBe(1);
    expect(stats.output_format_attribution.empty_payload_renders).toBe(0);
    expect(stats.output_format_attribution.unattributed_renders).toBe(0);
  });
});

describe('POST /render/batch logs one row for the whole request', () => {
  /** Mirrors the /render/batch stack in src/index.ts, minus planGate. */
  function batchApp() {
    const app = new Hono();
    app.use('/render/batch', authMiddleware(), usageTracking('/render/batch'));
    app.route('/', batchRoute);
    return app;
  }

  function proUser(email: string) {
    const user = createUser(email);
    updatePlan(user.id, 'pro');
    return createApiKey(user.id);
  }

  function sendBatch(key: string, items: object[]) {
    return batchApp().request('/render/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ items }),
    });
  }

  it('names the shared card format and keeps the items in the payload', async () => {
    const record = proUser('payload-batch-same@example.com');

    const res = await sendBatch(record.key, [
      { format: 'twitter', title: 'A' },
      { format: 'twitter', title: 'B' },
    ]);
    expect(res.status).toBe(200);

    const row = history()[0];
    expect(row.format).toBe('twitter');
    // Not a per-item format: one row covers the request, and the per-item
    // detail is what getFunnelStats() reads under `$.items[*]`.
    expect(row.template).toBeNull();
    expect(JSON.parse(row.request_payload)).toEqual({
      items: [
        { format: 'twitter', title: 'A' },
        { format: 'twitter', title: 'B' },
      ],
    });
  });

  it('says "mixed" rather than picking a winner', async () => {
    const record = proUser('payload-batch-mixed@example.com');

    await sendBatch(record.key, [
      { format: 'twitter', title: 'A' },
      { format: 'og', title: 'B' },
    ]);

    expect(history()[0].format).toBe('mixed');
  });
});

describe('a metered 2xx with no published audit', () => {
  it('is logged loudly and never claims og/png', async () => {
    // Not @example.com — see the funnel note above; this asserts on
    // empty_payload_renders, which the reserved-domain exclusion zeroes out.
    const { record } = freeUser('payload-missing@acme.com');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

    // A handler that bills but publishes nothing — what every metered endpoint
    // effectively was before ATY-305.
    const app = new Hono();
    app.use('/render', authMiddleware(), usageTracking('/render'));
    app.post('/render', (c) => c.body(new Uint8Array([1]), 200));

    const res = await app.request('/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
      body: JSON.stringify({ format: 'twitter', title: 'Unlogged' }),
    });
    expect(res.status).toBe(200);

    const rows = history();
    expect(rows).toHaveLength(1);
    // 'unknown', not 'og': a wrong-but-plausible format is the whole bug.
    expect(rows[0].format).toBe('unknown');
    expect(rows[0].template).toBeNull();
    expect(rows[0].request_payload).toBe('{}');

    // And it must not be silent.
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0][0]).toMatch(/without a render audit/);

    // '{}' is the marker getFunnelStats() excludes from attribution.
    expect(getFunnelStats().output_format_attribution.empty_payload_renders).toBe(1);
  });
});
