import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { batchRoute } from '../../src/api/batch';
import { closeDb, createApiKey, createUser, getRenderHistory } from '../../src/db';
import { registerFonts } from '../../src/engine/fonts';
import { authMiddleware, usageTracking } from '../../src/middleware/auth';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new Hono();
app.route('/', batchRoute);

beforeAll(async () => {
  await registerFonts(join(__dirname, '..', '..', 'fonts'));
});

function post(body: unknown) {
  return app.request('/render/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Reads the stored (uncompressed) entries out of the ZIP the route builds, by
 * walking its local file headers. Enough to assert entry names and payloads.
 */
function readZipEntries(buf: Buffer): { name: string; data: Buffer }[] {
  const entries: { name: string; data: Buffer }[] = [];
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const size = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const start = off + 30 + nameLen + extraLen;
    entries.push({ name, data: buf.subarray(start, start + size) });
    off = start + size;
  }
  return entries;
}

async function zipEntries(res: Response) {
  return readZipEntries(Buffer.from(await res.arrayBuffer()));
}

describe('POST /render/batch', () => {
  it('returns a ZIP archive for valid batch request', async () => {
    const res = await post({
      items: [
        { format: 'og', title: 'Image 1' },
        { format: 'twitter', title: 'Image 2' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/zip');
    expect(res.headers.get('X-Batch-Count')).toBe('2');

    const buf = Buffer.from(await res.arrayBuffer());
    // ZIP magic bytes: PK\x03\x04
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
    expect(buf[2]).toBe(0x03);
    expect(buf[3]).toBe(0x04);
  });

  it('returns 400 for empty items array', async () => {
    const res = await post({ items: [] });
    expect(res.status).toBe(400);
  });

  it('returns 400 for missing body', async () => {
    const res = await app.request('/render/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  it('returns render time header', async () => {
    const res = await post({
      items: [{ format: 'og', title: 'Timed' }],
    });
    expect(res.headers.get('X-Render-Time-Ms')).toBeTruthy();
  });
});

describe('POST /render/batch — all items succeed', () => {
  it('names entries image-001.png / image-002.png with no errors.json', async () => {
    const res = await post({
      items: [
        { format: 'og', title: 'Image 1' },
        { format: 'twitter', title: 'Image 2' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Batch-Count')).toBe('2');
    expect(res.headers.get('X-Batch-Errors')).toBe('0');

    const entries = await zipEntries(res);
    expect(entries.map((e) => e.name)).toEqual(['image-001.png', 'image-002.png']);
  });

  it('uses the item output format for the entry extension', async () => {
    const res = await post({
      items: [{ format: 'og', title: 'WebP', output: { format: 'webp' } }],
    });
    const entries = await zipEntries(res);
    expect(entries.map((e) => e.name)).toEqual(['image-001.webp']);
  });

  it('keeps X-Render-Time-Ms and never emits X-Total-Render-Time-Ms', async () => {
    const res = await post({ items: [{ format: 'og', title: 'Headers' }] });
    expect(Number(res.headers.get('X-Render-Time-Ms'))).toBeGreaterThan(0);
    expect(res.headers.get('X-Total-Render-Time-Ms')).toBeNull();
  });
});

describe('POST /render/batch — partial failure', () => {
  it('renders the good items, records the bad one in errors.json', async () => {
    const res = await post({
      items: [
        { format: 'og', title: 'First' },
        { format: 'og', title: 'Second', style: { font: 'Comic Sans' } },
        { format: 'twitter', title: 'Third' },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/zip');
    expect(res.headers.get('X-Batch-Count')).toBe('2');
    expect(res.headers.get('X-Batch-Errors')).toBe('1');

    const entries = await zipEntries(res);
    expect(entries.map((e) => e.name)).toEqual(['image-001.png', 'image-002.png', 'errors.json']);

    const images = entries.filter((e) => e.name !== 'errors.json');
    expect(images).toHaveLength(2);
    for (const image of images) {
      // PNG magic bytes — the successful renders are real images.
      expect(image.data.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }

    const errors = JSON.parse(entries[2].data.toString('utf8'));
    expect(errors).toHaveLength(1);
    expect(errors[0].index).toBe(1);
    expect(errors[0].error).toBe('invalid_request');
    expect(errors[0].message).toContain('Font must be one of');
    expect(errors[0].details.fields[0].field).toBe('style.font');
  });

  it('reports every failed index, in input order', async () => {
    const res = await post({
      items: [
        { format: 'og', title: 'Bad accent', style: { accent: 'not-a-hex' } },
        { format: 'og', title: 'Good' },
        { format: 'og' },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Batch-Count')).toBe('1');
    expect(res.headers.get('X-Batch-Errors')).toBe('2');

    const entries = await zipEntries(res);
    expect(entries.map((e) => e.name)).toEqual(['image-001.png', 'errors.json']);

    const errors = JSON.parse(entries[1].data.toString('utf8'));
    expect(errors.map((e: { index: number }) => e.index)).toEqual([0, 2]);
  });
});

describe('POST /render/batch — every item fails', () => {
  it('returns 400 with a JSON body instead of a ZIP', async () => {
    const res = await post({
      items: [
        { format: 'invalid', title: 'One' },
        { format: 'og', title: 'Two', style: { font: 'Comic Sans' } },
      ],
    });

    expect(res.status).toBe(400);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(res.headers.get('X-Batch-Count')).toBeNull();

    const body = await res.json();
    expect(body.error).toBe('invalid_request');
    expect(body.message).toBe('All 2 batch items failed to render.');
    expect(body.docs).toBe('https://og-engine.com/api-reference/errors#invalid_request');
    expect(body.details.items.map((e: { index: number }) => e.index)).toEqual([0, 1]);
    expect(body.details.items[0].error).toBe('invalid_request');
  });
});

describe('POST /render/batch — usage tracking', () => {
  beforeEach(() => {
    closeDb();
    process.env.DATABASE_URL = 'file::memory:';
  });

  afterAll(() => {
    closeDb();
    delete process.env.DATABASE_URL;
  });

  // Guards src/middleware/auth.ts, which reads the X-Render-Time-Ms header off
  // the batch response to populate render_history.render_time_ms.
  it('writes a non-null render time to render_history', async () => {
    const user = createUser('batch-usage@example.com');
    const record = createApiKey(user.id);

    const tracked = new Hono();
    tracked.use('/render/batch', authMiddleware());
    tracked.use('/render/batch', usageTracking('/render/batch'));
    tracked.route('/', batchRoute);

    const res = await tracked.request('/render/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.key}` },
      body: JSON.stringify({ items: [{ format: 'og', title: 'Logged' }] }),
    });
    expect(res.status).toBe(200);

    const history = getRenderHistory(user.id, { limit: 10, offset: 0 });
    expect(history).toHaveLength(1);
    expect(history[0].endpoint).toBe('/render/batch');
    expect(history[0].render_time_ms).not.toBeNull();
    expect(Number(history[0].render_time_ms)).toBeGreaterThan(0);
  });
});
