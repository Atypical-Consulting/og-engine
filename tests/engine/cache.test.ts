import { describe, expect, it } from 'vitest';
import { LRUCache } from '../../src/engine/cache';

describe('LRUCache', () => {
  it('stores and retrieves values', () => {
    const cache = new LRUCache<string, number>(10);
    cache.set('a', 1);
    expect(cache.get('a')).toBe(1);
  });

  it('returns undefined for missing keys', () => {
    const cache = new LRUCache<string, number>(10);
    expect(cache.get('missing')).toBeUndefined();
  });

  it('evicts oldest entry when full', () => {
    const cache = new LRUCache<string, number>(3);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    cache.set('d', 4); // evicts 'a'
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('d')).toBe(4);
  });

  it('promotes accessed entries (LRU behavior)', () => {
    const cache = new LRUCache<string, number>(3);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    cache.get('a'); // promote 'a'
    cache.set('d', 4); // should evict 'b' (oldest unused)
    expect(cache.get('a')).toBe(1);
    expect(cache.get('b')).toBeUndefined();
  });

  it('tracks size correctly', () => {
    const cache = new LRUCache<string, number>(5);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.size).toBe(2);
    cache.set('a', 10); // update
    expect(cache.size).toBe(2);
  });

  it('clears all entries', () => {
    const cache = new LRUCache<string, number>(10);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.get('a')).toBeUndefined();
  });
});

/**
 * The byte bound is what makes the image cache's contribution to machine memory
 * a number the render gate can subtract (ATY-260). An entry-count bound cannot:
 * one entry there is a whole encoded PNG, and its size moves with the format and
 * with the encoder version.
 */
describe('LRUCache byte bound', () => {
  const sizeOf = (buf: Buffer) => buf.byteLength;
  const buf = (bytes: number) => Buffer.alloc(bytes);

  it('never holds more bytes than the ceiling, however many entries fit', () => {
    const cache = new LRUCache<string, Buffer>(1000, { maxBytes: 300, sizeOf });
    for (let i = 0; i < 20; i++) cache.set(`k${i}`, buf(100));
    expect(cache.byteSize).toBeLessThanOrEqual(300);
    expect(cache.size).toBe(3);
  });

  it('evicts oldest-first to make room for a large entry', () => {
    const cache = new LRUCache<string, Buffer>(1000, { maxBytes: 300, sizeOf });
    cache.set('a', buf(100));
    cache.set('b', buf(100));
    cache.set('c', buf(250)); // needs 250 of 300: 'a' and 'b' both go
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBeDefined();
    expect(cache.byteSize).toBe(250);
  });

  it('refuses an entry larger than the whole ceiling instead of emptying itself', () => {
    const cache = new LRUCache<string, Buffer>(1000, { maxBytes: 300, sizeOf });
    cache.set('keep', buf(100));
    cache.set('huge', buf(500));
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.get('keep')).toBeDefined();
  });

  it('keeps the entry bound too — whichever binds first wins', () => {
    const cache = new LRUCache<string, Buffer>(2, { maxBytes: 1_000_000, sizeOf });
    cache.set('a', buf(1));
    cache.set('b', buf(1));
    cache.set('c', buf(1));
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBeUndefined();
  });

  it('accounts for an overwritten key once, not twice', () => {
    const cache = new LRUCache<string, Buffer>(10, { maxBytes: 1000, sizeOf });
    cache.set('a', buf(100));
    cache.set('a', buf(200));
    expect(cache.size).toBe(1);
    expect(cache.byteSize).toBe(200);
  });

  it('returns to zero bytes when cleared', () => {
    const cache = new LRUCache<string, Buffer>(10, { maxBytes: 1000, sizeOf });
    cache.set('a', buf(100));
    cache.clear();
    expect(cache.byteSize).toBe(0);
  });

  it('counts no bytes at all without a sizer, so existing callers are unchanged', () => {
    const cache = new LRUCache<string, number>(3);
    cache.set('a', 1);
    expect(cache.byteSize).toBe(0);
    expect(cache.get('a')).toBe(1);
  });
});
