import { Hono } from 'hono';
import { z } from 'zod';
import { RenderGateTimeoutError } from '../engine/render-gate';
import { type RenderResult, renderCard } from '../engine/renderer';
import { setRenderAudit } from '../middleware/render-audit';
import { renderSchema } from '../schemas/request';

const ERRORS_DOC = 'https://og-engine.com/api-reference/errors#invalid_request';

// Only the envelope is validated up front. Each item is validated on its own so
// that one bad item is reported in errors.json instead of failing the batch —
// see the partial-failure contract in docs/api-reference/batch.mdx.
const batchEnvelopeSchema = z.object({
  items: z.array(z.unknown()).min(1).max(50),
});

/** One failed item, as it appears in errors.json and in the all-failed 400 body. */
interface BatchItemError {
  /** Zero-based position in the request's `items` array. */
  index: number;
  error: string;
  message: string;
  details?: Record<string, unknown>;
}

export const batchRoute = new Hono();

batchRoute.post('/render/batch', async (c) => {
  const raw = await c.req.json().catch(() => null);
  if (!raw) {
    return c.json(
      {
        error: 'invalid_request',
        message: 'Request body must be valid JSON.',
        docs: ERRORS_DOC,
      },
      400,
    );
  }

  const parsed = batchEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
    }));
    return c.json(
      {
        error: 'invalid_request',
        message: issues[0]?.message ?? 'Validation failed.',
        details: { fields: issues },
        docs: ERRORS_DOC,
      },
      400,
    );
  }

  const { items } = parsed.data;
  const t0 = performance.now();

  // Validate each item, then dispatch the ones that passed. `index` is the
  // item's position in the request, which is what errors.json reports.
  const errors: BatchItemError[] = [];
  const dispatched: { index: number; format: string; render: Promise<RenderResult> }[] = [];

  items.forEach((rawItem, index) => {
    const item = renderSchema.safeParse(rawItem);
    if (!item.success) {
      const fields = item.error.issues.map((i) => ({
        field: i.path.join('.'),
        message: i.message,
      }));
      errors.push({
        index,
        error: 'invalid_request',
        message: fields[0]?.message ?? 'Validation failed.',
        details: { fields },
      });
      return;
    }

    const data = item.data;

    // `renderSchema` is shared with /render, where `custom:<name>` is valid and
    // resolved. Batch never called findCustomTemplate, so the string reached
    // the renderer unresolved and getTemplate() fell back to `default` — a
    // silently wrong, still-billed image (ATY-252). Report it as a per-item
    // error instead, per the partial-failure contract.
    if (data.template.startsWith('custom:')) {
      errors.push({
        index,
        error: 'invalid_request',
        message: 'Custom templates ("custom:<name>") are only supported on POST /render, not in a batch item.',
        details: { fields: [{ field: 'template', message: 'Custom templates are not supported in batch items.' }] },
      });
      return;
    }

    dispatched.push({
      index,
      format: data.format,
      render: renderCard({
        title: data.title,
        description: data.description,
        author: data.author,
        tag: data.tag,
        format: data.format,
        template: data.template,
        accent: data.style.accent,
        layout: data.style.layout,
        titleSize: data.style.titleSize,
        descSize: data.style.descSize,
        fontName: data.style.font,
        gradient: data.style.gradient,
        bgImageBuffer: null,
        overlayOpacity: data.style.overlayOpacity,
        autoFit: data.style.autoFit,
        outputFormat: data.output.format,
        outputQuality: data.output.quality,
      }),
    });
  });

  const settled = await Promise.allSettled(dispatched.map((d) => d.render));

  const results: RenderResult[] = [];
  const deliveredFormats = new Set<string>();
  settled.forEach((outcome, i) => {
    if (outcome.status === 'fulfilled') {
      results.push(outcome.value);
      deliveredFormats.add(dispatched[i].format);
      return;
    }
    // Stable slug — the raw renderer message is human text, not a code.
    // A gate timeout is capacity, not a bad item: the caller must be able to
    // tell "retry this one" from "this one will never render" without parsing
    // prose. See src/engine/render-gate.ts.
    errors.push({
      index: dispatched[i].index,
      error: outcome.reason instanceof RenderGateTimeoutError ? 'service_overloaded' : 'render_failed',
      message: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
    });
  });

  errors.sort((a, b) => a.index - b.index);

  // Nothing rendered: a ZIP of zero images is useless, so report the failures.
  if (results.length === 0) {
    return c.json(
      {
        error: 'invalid_request',
        message: `All ${items.length} batch item${items.length === 1 ? '' : 's'} failed to render.`,
        details: { items: errors },
        docs: ERRORS_DOC,
      },
      400,
    );
  }

  // Build ZIP archive (minimal implementation — local file headers + central directory)
  const files = results.map((r, i) => {
    const ext = r.contentType === 'image/webp' ? 'webp' : r.contentType === 'application/pdf' ? 'pdf' : 'png';
    return { name: `image-${String(i + 1).padStart(3, '0')}.${ext}`, data: r.buffer };
  });

  if (errors.length > 0) {
    files.push({ name: 'errors.json', data: Buffer.from(`${JSON.stringify(errors, null, 2)}\n`, 'utf8') });
  }

  const zipBuffer = buildZip(files);
  const totalMs = (performance.now() - t0).toFixed(2);

  // One render_history row covers the whole request (see usageTracking), so the
  // card format is only meaningful when every delivered item agreed on one;
  // otherwise say so rather than picking a winner. `template` stays unset for
  // the same reason. The per-item detail lives in requestPayload under
  // `$.items[*]`, which is how getFunnelStats() recognises a batch row.
  setRenderAudit(c, {
    requestPayload: raw,
    format: deliveredFormats.size === 1 ? [...deliveredFormats][0] : 'mixed',
  });

  // A *view* of the ZIP, not a copy of it. This used to be
  // `new Uint8Array(zipBuffer)`, which copies the whole payload: a third full
  // copy, on top of the 50 retained PNGs and the concatenation `buildZip`
  // already makes. On a 50-item Story batch that copy is ~40 MB on a 512 MB
  // machine, and it bought nothing. The cast is safe because `Buffer.concat`
  // always allocates a plain ArrayBuffer, never a SharedArrayBuffer; it exists
  // only because `Buffer`'s `ArrayBufferLike` does not narrow to `BodyInit`.
  // This is not the ZIP-streaming work (still open, ATY-260) — it is deleting a
  // copy that never had a purpose.
  const body = new Uint8Array(zipBuffer.buffer as ArrayBuffer, zipBuffer.byteOffset, zipBuffer.byteLength);

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="og-engine-batch.zip"',
      // Read by usageTracking() in src/middleware/auth.ts to populate
      // render_log.render_time_ms — do not rename.
      'X-Render-Time-Ms': totalMs,
      'X-Batch-Count': String(results.length),
      'X-Batch-Errors': String(errors.length),
    },
  });
});

// ─── Minimal ZIP builder (no dependencies) ───────────────────

interface ZipEntry {
  name: string;
  data: Buffer;
}

function buildZip(files: ZipEntry[]): Buffer {
  const entries: { header: Buffer; offset: number; name: Buffer; data: Buffer }[] = [];
  let offset = 0;

  // Build local file headers + data
  const localParts: Buffer[] = [];

  for (const file of files) {
    const nameBytes = Buffer.from(file.name, 'utf8');
    const crc = crc32(file.data);
    const size = file.data.length;

    // Local file header (30 bytes + name + data)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // compression (store)
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14); // crc32
    local.writeUInt32LE(size, 18); // compressed size
    local.writeUInt32LE(size, 22); // uncompressed size
    local.writeUInt16LE(nameBytes.length, 26); // filename length
    local.writeUInt16LE(0, 28); // extra field length

    entries.push({ header: local, offset, name: nameBytes, data: file.data });
    localParts.push(local, nameBytes, file.data);
    offset += 30 + nameBytes.length + size;
  }

  // Central directory
  const centralStart = offset;
  const centralParts: Buffer[] = [];

  for (const entry of entries) {
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(0, 10); // compression
    central.writeUInt16LE(0, 12); // mod time
    central.writeUInt16LE(0, 14); // mod date
    // Copy crc, sizes from local header
    entry.header.copy(central, 16, 14, 26); // crc + sizes (12 bytes)
    central.writeUInt16LE(entry.name.length, 28); // filename length
    central.writeUInt16LE(0, 30); // extra field length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(entry.offset, 42); // local header offset

    centralParts.push(central, entry.name);
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);

  // End of central directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(entries.length, 8); // entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralSize, 12); // central dir size
  eocd.writeUInt32LE(centralStart, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
