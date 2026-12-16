export interface LRUCacheOptions<V> {
  /**
   * Byte ceiling for everything held at once. Optional: without it the cache is
   * bounded by entry count alone, which is right for a cache of small uniform
   * values (`text-measure.ts` holds measured lines) and wrong for one holding
   * whole encoded images, where one entry's size depends on the format and on
   * the encoder version. See `image-cache.ts`.
   */
  maxBytes?: number;
  /** Bytes held by one value. Required for `maxBytes` to mean anything. */
  sizeOf?: (val: V) => number;
}

export class LRUCache<K, V> {
  private map = new Map<K, V>();
  private readonly max: number;
  private readonly maxBytes: number;
  private readonly sizeOf: (val: V) => number;
  private bytes = 0;

  constructor(max = 1000, options: LRUCacheOptions<V> = {}) {
    this.max = max;
    this.maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
    this.sizeOf = options.sizeOf ?? (() => 0);
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      // Move to end (most recently used)
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: K, val: V): void {
    const size = this.sizeOf(val);

    // An entry too big to fit under the ceiling by itself is not cached at all.
    // Admitting it would evict everything to make room for something that still
    // does not fit, which is worse than not caching it.
    if (size > this.maxBytes) {
      this.delete(key);
      return;
    }

    this.delete(key);

    // Evict oldest-first until the new entry fits under both bounds.
    while (this.map.size > 0 && (this.map.size >= this.max || this.bytes + size > this.maxBytes)) {
      const oldest = this.map.keys().next().value as K;
      this.delete(oldest);
    }

    this.map.set(key, val);
    this.bytes += size;
  }

  delete(key: K): boolean {
    const existing = this.map.get(key);
    if (existing === undefined) return false;
    this.bytes -= this.sizeOf(existing);
    return this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }

  /** Bytes held right now, per `sizeOf`. Zero when no `sizeOf` was given. */
  get byteSize(): number {
    return this.bytes;
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }
}
