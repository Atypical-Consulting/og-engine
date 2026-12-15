/**
 * Response cache for `/render`: a whole encoded PNG per entry.
 *
 * ── Why this is bounded in bytes and not only in entries ─────────────────────
 *
 * `IMAGE_CACHE_MAX` counts entries, and an entry here is an encoded image whose
 * size is set by two things this file does not control:
 *
 *  - the format. Measured on `@napi-rs/canvas` 1.2.1, default template:
 *    OG 1200x630 encodes to ~472 KB and Story 1080x1920 to ~865 KB.
 *  - the encoder version. The same two renders on 1.0.11 encode to ~83 KB and
 *    ~135 KB — 5.7x and 6.4x smaller (ATY-397 pins the version for exactly this
 *    reason).
 *
 * So `IMAGE_CACHE_MAX = 200`, the value `fly.toml` ships, is anywhere between
 * ~17 MB and ~173 MB of resident memory depending on which formats customers
 * render and which encoder is installed — a 10x range from one config value, on
 * a 512 MB machine with `min_machines_running = 1`. The render gate
 * (`render-gate.ts`) has to subtract this cache from the memory it is allowed
 * to spend, and it cannot subtract a number with a 10x range.
 *
 * A byte ceiling fixes that at the only place it can be fixed: the cache now
 * holds *as many entries as fit*, so its contribution to the machine's memory
 * is a constant the gate can read, whatever the format mix and whatever the
 * encoder does. Post-pin it will hold more entries than the 200-entry cap does
 * today, not fewer.
 *
 * Both bounds apply — whichever binds first wins — so `IMAGE_CACHE_MAX` keeps
 * working as the entry cap it always was.
 */

import { createHash } from 'node:crypto';
import { LRUCache } from './cache';

interface CachedImage {
  buffer: Buffer;
  contentType: string;
  headers: Record<string, string>;
}

/**
 * 64 MB. Derived from the same 512 MB machine the render gate is derived from:
 * `render-gate.ts` spends 92 MB warm floor + 196 MB batch-response floor +
 * 88 MB headroom before anything else, and 64 MB is a round half of what is
 * left, so the cache and the render budget each get a real share rather than
 * the cache taking it all. Raise it with `IMAGE_CACHE_MAX_BYTES` and the render
 * budget falls by the same amount, by construction.
 */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** Byte ceiling for everything this cache holds at once. */
export function imageCacheMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.IMAGE_CACHE_MAX_BYTES);
  if (Number.isFinite(override) && override > 0) return override;
  return DEFAULT_MAX_BYTES;
}

const cache = new LRUCache<string, CachedImage>(Number(process.env.IMAGE_CACHE_MAX ?? 500), {
  maxBytes: imageCacheMaxBytes(),
  sizeOf: (image) => image.buffer.byteLength,
});

export function hashRequest(body: unknown): string {
  const str = JSON.stringify(body);
  return createHash('sha256').update(str).digest('hex').slice(0, 32);
}

export function getCachedImage(hash: string): CachedImage | undefined {
  return cache.get(hash);
}

export function setCachedImage(hash: string, image: CachedImage): void {
  cache.set(hash, image);
}

export function getImageCacheSize(): number {
  return cache.size;
}

/** Bytes of encoded image held right now. This is the number that has to stay
 * under `imageCacheMaxBytes()` for the render gate's derivation to hold. */
export function getImageCacheBytes(): number {
  return cache.byteSize;
}

export function clearImageCache(): void {
  cache.clear();
}
