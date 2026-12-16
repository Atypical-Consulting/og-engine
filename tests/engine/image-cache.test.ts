import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearImageCache,
  getCachedImage,
  getImageCacheBytes,
  getImageCacheSize,
  hashRequest,
  imageCacheMaxBytes,
  setCachedImage,
} from '../../src/engine/image-cache';

describe('image cache', () => {
  it('caches and retrieves images', () => {
    clearImageCache();
    const hash = hashRequest({ format: 'og', title: 'Test' });
    const image = {
      buffer: Buffer.from('fake-png'),
      contentType: 'image/png',
      headers: { 'Content-Type': 'image/png' },
    };

    setCachedImage(hash, image);
    const cached = getCachedImage(hash);
    expect(cached).toBeDefined();
    expect(cached!.buffer.toString()).toBe('fake-png');
  });

  it('returns undefined for cache miss', () => {
    clearImageCache();
    expect(getCachedImage('nonexistent')).toBeUndefined();
  });

  it('produces consistent hashes', () => {
    const a = hashRequest({ format: 'og', title: 'Hello' });
    const b = hashRequest({ format: 'og', title: 'Hello' });
    expect(a).toBe(b);
  });

  it('produces different hashes for different requests', () => {
    const a = hashRequest({ format: 'og', title: 'Hello' });
    const b = hashRequest({ format: 'og', title: 'World' });
    expect(a).not.toBe(b);
  });

  it('tracks cache size', () => {
    clearImageCache();
    expect(getImageCacheSize()).toBe(0);
    setCachedImage('a', { buffer: Buffer.from('1'), contentType: 'image/png', headers: {} });
    setCachedImage('b', { buffer: Buffer.from('2'), contentType: 'image/png', headers: {} });
    expect(getImageCacheSize()).toBe(2);
  });
});

/**
 * The render gate subtracts this cache from the memory a 512 MB machine may
 * spend on renders (ATY-260). That subtraction is only sound if the cache has a
 * byte ceiling: at `IMAGE_CACHE_MAX = 200` entries, a cache of OG images on
 * `@napi-rs/canvas` 1.0.11 is ~17 MB and a cache of Story images on 1.2.1 is
 * ~173 MB — same config, 10x the memory.
 */
describe('image cache byte ceiling', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('defaults to 64 MB', () => {
    expect(imageCacheMaxBytes({})).toBe(64 * 1024 * 1024);
  });

  it('is retunable by env, so the gate can be rebalanced without a deploy', () => {
    expect(imageCacheMaxBytes({ IMAGE_CACHE_MAX_BYTES: String(16 * 1024 * 1024) })).toBe(16 * 1024 * 1024);
  });

  it('ignores a nonsense override rather than deriving from it', () => {
    expect(imageCacheMaxBytes({ IMAGE_CACHE_MAX_BYTES: 'lots' })).toBe(64 * 1024 * 1024);
    expect(imageCacheMaxBytes({ IMAGE_CACHE_MAX_BYTES: '-5' })).toBe(64 * 1024 * 1024);
  });

  it('reports the bytes it is holding', () => {
    clearImageCache();
    setCachedImage('a', { buffer: Buffer.alloc(1000), contentType: 'image/png', headers: {} });
    expect(getImageCacheBytes()).toBe(1000);
    clearImageCache();
    expect(getImageCacheBytes()).toBe(0);
  });

  it('stays under the ceiling when entries are large, dropping the oldest', async () => {
    vi.stubEnv('IMAGE_CACHE_MAX_BYTES', '3000');
    vi.resetModules();
    const cache = await import('../../src/engine/image-cache');

    for (let i = 0; i < 10; i++) {
      cache.setCachedImage(`k${i}`, {
        buffer: Buffer.alloc(1000),
        contentType: 'image/png',
        headers: {},
      });
    }

    expect(cache.getImageCacheBytes()).toBeLessThanOrEqual(3000);
    expect(cache.getImageCacheSize()).toBe(3);
    expect(cache.getCachedImage('k0')).toBeUndefined();
    expect(cache.getCachedImage('k9')).toBeDefined();
  });
});
