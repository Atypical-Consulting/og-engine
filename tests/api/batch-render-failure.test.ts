import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// The renderer is mocked here (and only here) because no schema-valid item can
// make the real renderer throw. The partial-failure contract still has to hold
// when it does, so this file drives that branch directly.
vi.mock('../../src/engine/renderer', () => ({
  renderCard: vi.fn(async (opts: { title: string }) => {
    if (opts.title === 'explode') throw new Error('Unknown format: og');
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

const app = new Hono();
app.route('/', batchRoute);

function post(body: unknown) {
  return app.request('/render/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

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

describe('POST /render/batch — renderer rejections', () => {
  it('maps a rejected render to the render_failed slug and keeps the rest', async () => {
    const res = await post({
      items: [
        { format: 'og', title: 'fine' },
        { format: 'og', title: 'explode' },
        { format: 'og', title: 'also fine' },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Batch-Count')).toBe('2');
    expect(res.headers.get('X-Batch-Errors')).toBe('1');

    const entries = readZipEntries(Buffer.from(await res.arrayBuffer()));
    expect(entries.map((e) => e.name)).toEqual(['image-001.png', 'image-002.png', 'errors.json']);

    const errors = JSON.parse(entries[2].data.toString('utf8'));
    expect(errors).toEqual([
      {
        index: 1,
        error: 'render_failed',
        message: 'Unknown format: og',
      },
    ]);
  });

  it('returns 400 when every render rejects', async () => {
    const res = await post({
      items: [
        { format: 'og', title: 'explode' },
        { format: 'og', title: 'explode' },
      ],
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_request');
    expect(body.message).toBe('All 2 batch items failed to render.');
    expect(body.details.items).toEqual([
      { index: 0, error: 'render_failed', message: 'Unknown format: og' },
      { index: 1, error: 'render_failed', message: 'Unknown format: og' },
    ]);
  });
});
