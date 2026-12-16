/**
 * The load-bearing property: the gate never lets more cost be in flight than
 * the budget. If that one assertion fails, the 512 MB machine OOM-dies on a
 * 50-item Story batch again (ATY-260).
 */

import { describe, expect, it } from 'vitest';
import { FORMATS } from '../../src/engine/formats';
import { deriveBudget, RenderGate, RenderGateTimeoutError, renderCost } from '../../src/engine/render-gate';

/** Hold a slot for one macrotask, tracking the high-water mark of in-flight units. */
async function run(gate: RenderGate, cost: number, peak: { units: number }, holdMs = 5): Promise<void> {
  const slot = gate.acquire(cost);
  const release = typeof slot === 'function' ? slot : await slot;
  peak.units = Math.max(peak.units, gate.inFlightUnits);
  await new Promise((r) => setTimeout(r, holdMs));
  release();
}

describe('renderCost', () => {
  it('prices OG at exactly one unit', () => {
    expect(renderCost('og')).toBe(1);
  });

  it('prices every format by its pixel count relative to OG', () => {
    const ogPixels = FORMATS.og.w * FORMATS.og.h;
    for (const [name, fmt] of Object.entries(FORMATS)) {
      expect(renderCost(name)).toBeCloseTo((fmt.w * fmt.h) / ogPixels, 6);
    }
  });

  it('prices Story above OG, which is the whole reason the bound is weighted', () => {
    // An RGBA framebuffer is 4 bytes per pixel, so Story's 8.3 MB against OG's
    // 3.0 MB *is* the pixel ratio. A scalar count cannot express it at all.
    expect(renderCost('story')).toBeGreaterThan(2.6);
    expect(renderCost('story')).toBeLessThan(2.8);
  });

  it('charges an unknown format a unit rather than nothing', () => {
    expect(renderCost('not-a-format')).toBe(1);
  });
});

describe('deriveBudget', () => {
  it('derives 28 OG-equivalent units for the 512 MB machine fly.toml ships', () => {
    expect(deriveBudget({ MACHINE_MEMORY_MB: '512' })).toBe(28);
  });

  it('follows a resized machine without a code change', () => {
    expect(deriveBudget({ MACHINE_MEMORY_MB: '1024' })).toBeGreaterThan(deriveBudget({ MACHINE_MEMORY_MB: '512' }));
  });

  it('spends the image cache before the renders, so a bigger cache buys less concurrency', () => {
    expect(deriveBudget({ MACHINE_MEMORY_MB: '512', IMAGE_CACHE_MAX_BYTES: String(128 * 1024 * 1024) })).toBeLessThan(
      deriveBudget({ MACHINE_MEMORY_MB: '512' }),
    );
  });

  it('reads the cache as bytes, not as an entry count', () => {
    // The entry count cannot bound memory here: one entry is a whole encoded
    // PNG, ~83 KB on `@napi-rs/canvas` 1.0.11 and ~865 KB on 1.2.1 for the two
    // ends of our format range. 200 entries is anywhere from 17 MB to 173 MB,
    // so a budget derived from the count is derived from nothing.
    expect(deriveBudget({ MACHINE_MEMORY_MB: '512', IMAGE_CACHE_MAX: '5000' })).toBe(
      deriveBudget({ MACHINE_MEMORY_MB: '512', IMAGE_CACHE_MAX: '1' }),
    );
  });

  it('never derives zero — a machine too small to render still has to render', () => {
    expect(deriveBudget({ MACHINE_MEMORY_MB: '64' })).toBe(1);
  });

  it('honours an explicit override so the number can be retuned without a deploy', () => {
    expect(deriveBudget({ RENDER_CONCURRENCY_BUDGET: '12', MACHINE_MEMORY_MB: '512' })).toBe(12);
  });
});

describe('RenderGate', () => {
  it('never exceeds the budget, however many renders are dispatched at once', async () => {
    const gate = new RenderGate(10, 5_000);
    const peak = { units: 0 };
    await Promise.all(Array.from({ length: 50 }, () => run(gate, 1, peak)));
    expect(peak.units).toBeLessThanOrEqual(10);
    expect(gate.inFlightUnits).toBe(0);
    expect(gate.queueDepth).toBe(0);
  });

  it('bounds a 50-item Story batch to the budget, not to 50', async () => {
    // The exact shape of the request that OOM-killed the machine.
    const gate = new RenderGate(28, 5_000);
    const peak = { units: 0 };
    await Promise.all(Array.from({ length: 50 }, () => run(gate, renderCost('story'), peak)));
    expect(peak.units).toBeLessThanOrEqual(28);
    // 50 Story renders unbounded would have been 137 units.
    expect(50 * renderCost('story')).toBeGreaterThan(28);
    expect(gate.inFlightUnits).toBe(0);
  });

  it('hands an admitted slot back from a macrotask, so the loop turns', async () => {
    // Load-bearing, and the reason a counting-only gate measured 571 MB where
    // this one measures 237 MB: the render body is synchronous, so a slot
    // resolved in a microtask chains the next render straight onto the current
    // one and the finished framebuffer is never reclaimed. The slot must come
    // back after the event loop has had a turn, not before.
    const gate = new RenderGate(1, 5_000);
    const held = gate.acquire(1) as () => void;
    const queued = gate.acquire(1) as Promise<() => void>;

    let admitted = false;
    queued.then(() => {
      admitted = true;
    });

    held();
    // Drain every pending microtask. A microtask-resolved slot would be in by
    // now; a macrotask-resolved one cannot be.
    await Promise.resolve().then().then().then();
    expect(admitted).toBe(false);

    // One timer tick — i.e. one trip through the event loop — and it is in.
    await new Promise((r) => setTimeout(r, 0));
    expect(admitted).toBe(true);
    (await queued)();
  });

  it('admits an uncontended render synchronously, with no microtask', () => {
    const gate = new RenderGate(65, 5_000);
    const slot = gate.acquire(renderCost('og'));
    expect(typeof slot).toBe('function');
    expect(gate.inFlightUnits).toBe(1);
    (slot as () => void)();
    expect(gate.inFlightUnits).toBe(0);
  });

  it('queues an over-budget render instead of rejecting it', async () => {
    const gate = new RenderGate(1, 5_000);
    const first = gate.acquire(1) as () => void;
    const queued = gate.acquire(1);
    expect(typeof queued).not.toBe('function');
    expect(gate.queueDepth).toBe(1);
    first();
    const release = await (queued as Promise<() => void>);
    expect(gate.inFlightUnits).toBe(1);
    release();
  });

  it('returns a real error when the wait expires, rather than hanging', async () => {
    const gate = new RenderGate(1, 20);
    const held = gate.acquire(1) as () => void;
    await expect(gate.acquire(1)).rejects.toBeInstanceOf(RenderGateTimeoutError);
    expect(gate.queueDepth).toBe(0);
    held();
  });

  it('runs a render that costs more than the whole budget instead of deadlocking', async () => {
    const gate = new RenderGate(1, 5_000);
    const slot = gate.acquire(renderCost('story'));
    expect(typeof slot).toBe('function');
    (slot as () => void)();
  });

  it('ignores a double release, which would otherwise invent budget', () => {
    const gate = new RenderGate(2, 5_000);
    const release = gate.acquire(1) as () => void;
    release();
    release();
    expect(gate.inFlightUnits).toBe(0);
    // Still only 2 units available, not 3.
    gate.acquire(2);
    expect(gate.queueDepth).toBe(0);
    expect(typeof gate.acquire(1)).not.toBe('function');
  });

  it('serves the queue in order, so an expensive render is not starved by cheap ones', async () => {
    const gate = new RenderGate(3, 5_000);
    const order: string[] = [];
    const held = gate.acquire(3) as () => void;

    const expensive = Promise.resolve(gate.acquire(3)).then((r) => {
      order.push('story');
      r();
    });
    const cheap = Promise.resolve(gate.acquire(1)).then((r) => {
      order.push('og');
      r();
    });

    held();
    await Promise.all([expensive, cheap]);
    expect(order).toEqual(['story', 'og']);
  });
});
