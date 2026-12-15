import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateRoute } from '../../src/api/validate';
import { registerFonts } from '../../src/engine/fonts';
import { FORMATS } from '../../src/engine/formats';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new Hono();
app.route('/', validateRoute);

beforeAll(async () => {
  await registerFonts(join(__dirname, '..', '..', 'fonts'));
});

function post(body: unknown) {
  return app.request('/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /validate', () => {
  it('returns fits: true for short text', async () => {
    const res = await post({ format: 'og', title: 'Hello' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.fits).toBe(true);
    expect(body.title.lines).toBe(1);
    expect(body.title.overflow).toBe(false);
    expect(body.computeTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('returns fits: false for overflowing title', async () => {
    const res = await post({
      format: 'og',
      title:
        'This is an extremely long title that will certainly overflow because it has too many words to possibly fit within three lines of the OG format at the default font size of forty-eight pixels',
    });
    const body = await res.json();
    expect(body.fits).toBe(false);
    expect(body.title.overflow).toBe(true);
    expect(body.title.lines).toBeGreaterThan(3);
  });

  // The minimum viable body on the one free, no-auth, unmetered endpoint. This
  // is the promise the published openapi.json has always made (`required:
  // ['title']`, `format` default `og`), so anything generated from the spec
  // sends exactly this. If it 400s again, time to first value regresses for
  // every SDK generator, Postman import and MCP tool definition at once.
  it('defaults format to og so a title alone is a valid request', async () => {
    const res = await post({ title: 'Hello world' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.format).toBe('og');
    expect(body.fits).toBe(true);
    expect(body.title.maxLines).toBe(FORMATS.og.maxTitleLines);
  });

  // og, twitter and linkedin all cap the title at 3 lines but measure at
  // 1200x630 / 1200x675 / 1200x627, so line counts alone cannot tell a caller
  // which geometry produced them. The echo makes the default self-documenting.
  it('echoes the format it measured against', async () => {
    const res = await post({ format: 'readme', title: 'Hello world' });
    const body = await res.json();
    expect(body.format).toBe('readme');
    expect(body.title.maxLines).toBe(FORMATS.readme.maxTitleLines);
  });

  it('still rejects a format the engine does not ship', async () => {
    const res = await post({ format: 'tiktok', title: 'Hello' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_request');
  });

  it('returns 400 for missing title', async () => {
    const res = await post({ format: 'og' });
    expect(res.status).toBe(400);
  });

  // There is no `invalid_font` code: an unsupported font fails the schema
  // refine like any other field, so the caller gets `invalid_request` and has
  // to read `details.fields` to learn it was the font. The published error
  // table claimed `invalid_font` until ATY-91 corrected it, and this branch
  // reverted that correction by editing the row above it. Pin the real shape
  // so the docs row stays answerable to the server.
  it('reports an unsupported font as invalid_request with the field path', async () => {
    const res = await post({ format: 'og', title: 'Hello', font: 'Comic Sans' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_request');
    expect(body.details.fields.map((f: { field: string }) => f.field)).toContain('font');
  });

  it('accepts custom maxTitleLines', async () => {
    const res = await post({
      format: 'og',
      title: 'Short title',
      maxTitleLines: 1,
    });
    const body = await res.json();
    expect(body.title.maxLines).toBe(1);
  });

  it('includes description validation when provided', async () => {
    const res = await post({
      format: 'og',
      title: 'Title',
      description: 'Some description text',
    });
    const body = await res.json();
    expect(body.description).toBeDefined();
    expect(body.description.lines).toBeGreaterThan(0);
  });

  it('returns autoFit sizes when autoFit is true', async () => {
    const res = await post({
      format: 'og',
      title:
        'A very long title that would normally overflow but autoFit should find a smaller size that works perfectly fine',
      autoFit: true,
    });
    const body = await res.json();
    expect(body.fits).toBe(true);
    expect(body.autoFit).toBeDefined();
    expect(body.autoFit.titleSize).toBeGreaterThanOrEqual(28);
    expect(body.autoFit.titleSize).toBeLessThanOrEqual(48);
    expect(body.title.overflow).toBe(false);
  });
});
