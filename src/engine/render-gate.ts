/**
 * Render-level concurrency gate.
 *
 * Why this exists and why it is not `fly.toml`:
 *
 *   `[http_service.concurrency]` is `type = "requests"`. It counts requests. One
 *   `POST /render/batch` is one request and up to 50 renders (the cap at
 *   `src/schemas/request.ts`), so `hard_limit = 100` structurally permits 5000
 *   concurrent renders on a 512 MB machine. Measured: a single 50-item Story
 *   batch OOM-killed the 512 MB machine (ATY-260). A request-denominated limit
 *   cannot see inside a request; a render-denominated one can.
 *
 *   Every render in this service goes through `renderCard` in
 *   `src/engine/renderer.ts` — `/render`, `/render/batch`, `/render/from-url`,
 *   `/triggers/*` and the dashboard preview all call it. Gating there is the
 *   only place that bounds all of them with one number.
 *
 * ── What the 565 MB actually is, which is not what the ticket assumed ────────
 *
 * ATY-260 described the defect as 50 *concurrent* renders. It is not. The
 * render body (`renderCardUnguarded`: createCanvas, template draw, toBuffer) is
 * synchronous end to end, so Bun's single JS thread runs a 50-item batch one
 * item at a time however it is dispatched. There is no concurrency to bound.
 *
 * Measured, 50-item Story batch, peak RSS above the warm floor:
 *
 *   no gate                                                571 MB
 *   gate that only *counts* in flight, budget 65           571 MB
 *   gate that only *counts* in flight, budget 3            572 MB
 *
 * A counting gate changes the peak by one megabyte out of 571, even throttled
 * to roughly one render at a time. The memory is not held by renders in flight.
 * It is held by renders that have *finished*: each 1080x1920 canvas is 8.3 MB
 * of RGBA in Skia's native heap, reclaimed only when the GC finalizes the JS
 * wrapper, and a synchronous burst never returns to the event loop for that to
 * happen. 50 of them is 415 MB of finished, unreclaimed framebuffer.
 *
 * Isolating the mechanism, same 50 Story renders, peak RSS:
 *
 *   dispatched as a burst (what src/api/batch.ts does)      574 MB   14.7 s
 *   one event-loop turn between renders                     217 MB   14.7 s
 *   plus an explicit opportunistic GC                       200 MB   14.7 s
 *
 * Identical wall clock in all three: the burst buys no throughput, because the
 * thread was serialising the work anyway. It only buys memory it cannot free.
 *
 * So the gate meters the right quantity — framebuffer megabytes — but the
 * quantity is *unreclaimed*, not *simultaneous*, and the release has to be a
 * reclaim point: `drain` hands the next slot back from a macrotask so the loop
 * turns. That one detail is what makes this fix work; without it the gate is
 * decoration.
 *
 * ── Why cost-weighted and not a scalar count ─────────────────────────────────
 *
 * A 1080x1920 Story framebuffer is 8.3 MB; a 1200x630 OG framebuffer is 3.0 MB.
 * A single scalar cannot be right for both: a count safe for Story throws away
 * most of the OG capacity, and a count right for OG lets Story past the limit.
 * So the gate spends a *budget* and each render costs what its output costs.
 *
 * The weight is output pixels relative to OG, which is not an approximation
 * here — an RGBA framebuffer is exactly 4 bytes per pixel, so pixels *are* the
 * memory. It is also derived from `FORMATS`, so a format added later is
 * weighted correctly the day it ships, where a hand-maintained table of
 * measured megabytes silently under-weights every format nobody re-measured.
 *
 * ── Where the default budget comes from ──────────────────────────────────────
 *
 * Derived from the machine we rent, against the measured sweep below:
 *
 *   [[vm]] memory in fly.toml                        512 MB
 *   − warm floor, service up and idle               − 92 MB  measured, ATY-235/241
 *   − image cache ceiling                           − 64 MB  `imageCacheMaxBytes()`;
 *                                                            a byte ceiling, so this
 *                                                            term is exact whatever
 *                                                            the format mix and the
 *                                                            encoder do, and a
 *                                                            long-running machine
 *                                                            runs with it full
 *   − batch response floor                          −196 MB  BATCH_RESPONSE_MB below
 *   − headroom, docs site + fit error               − 88 MB  HEADROOM_MB below
 *   ----------------------------------------------------------------------
 *   =  72 MB available for unreclaimed framebuffer
 *   ÷ 2.56 MB per OG-equivalent unit                         measured, below
 *   =  28 units   (28 OG renders, or 10 Story, before anything queues)
 *
 * The sweep it is read against — 50-item Story batch, peak RSS above the warm
 * floor, one event-loop turn per admitted render, same wall clock throughout:
 *
 *   budget   65    40    33    25    16    10     6    none
 *   peak    347   299   292   237   220   196   196    571  MB
 *
 * 196 MB is the asymptote: the retained encoded output plus `buildZip`'s
 * concatenation, which no budget can reduce. 2.56 MB/unit is the slope,
 * (347 - 196) / (65 - 6).
 *
 * ── Which of these numbers depend on the PNG encoder, and which do not ───────
 *
 * Every figure above was measured on **`@napi-rs/canvas` 1.2.1** (`bun.lock` at
 * `dev` 620e6c3), whose PNG encoder emits several times more bytes than 1.0.11
 * does. Measured on darwin/arm64, default template, same two renders:
 *
 *                        1.2.1      1.0.11     ratio
 *   OG 1200x630        472 KB      83 KB       5.7x
 *   Story 1080x1920    865 KB     135 KB       6.4x
 *   50-item Story ZIP   41 MB     5.9 MB       7.0x
 *
 * That splits the derivation in two:
 *
 *  - **Encoder-independent.** `MB_PER_UNIT` is unreclaimed *framebuffer*: RGBA
 *    at 4 bytes per pixel, which no encoder touches. Measured slope on the same
 *    host was 2.27 MB/unit on 1.2.1 and 2.19 on 1.0.11 — a 3% difference, i.e.
 *    noise. `FLOOR_MB` and `HEADROOM_MB` likewise.
 *  - **Encoder-dependent.** `BATCH_RESPONSE_MB` is retained *encoded* output.
 *    The same host measured its asymptote at ~170 MB on 1.2.1 and ~48 MB on
 *    1.0.11. Pinning to 1.0.11 (ATY-397) therefore makes 196 MB an
 *    over-estimate and this budget conservative by roughly a factor of three:
 *    the same arithmetic with a ~56 MB batch floor derives ~82 units.
 *
 * 196 MB is what ships because 1.2.1 is what is deployed, and because the ~56 MB
 * figure is measured on this host rather than in the 512 MB container. The
 * re-derivation is not a code change waiting to be remembered: the batch-OOM
 * probe now also triggers on `package.json` and `bun.lock`, so the PR that pins
 * the encoder re-measures this in-container by itself, and
 * `RENDER_CONCURRENCY_BUDGET` applies the result without a deploy.
 *
 * Two more things this derivation deliberately makes visible:
 *
 *  - The slope is calibrated at 512 MB with 50-item batches. Raising
 *    `MACHINE_MEMORY_MB` extrapolates it and the extrapolation is not measured —
 *    re-run `scripts/probe-batch-oom.sh` against the new size before trusting
 *    the number it produces. That is ATY-241's decision, not this file's.
 *  - The image cache is spent before any render budget, so raising
 *    `IMAGE_CACHE_MAX_BYTES` lowers the render budget by the same memory, by
 *    construction. At a 256 MB cache ceiling the budget collapses to one render
 *    at a time on a 512 MB machine — correctly, because at that setting there
 *    genuinely is no room.
 *
 * Retune without shipping code: `RENDER_CONCURRENCY_BUDGET` overrides the
 * result outright, and `MACHINE_MEMORY_MB` re-runs the derivation above for a
 * resized machine (set it to the new `[[vm]] memory` and the budget follows).
 *
 * ── Why it queues instead of rejecting ───────────────────────────────────────
 *
 * A developer evaluating us must not get a 503 because someone else is
 * rendering. Over-budget renders wait in FIFO order and run as soon as budget
 * frees up, and the measured cost of that queueing is zero — the sweep above
 * has the same wall clock at every budget, because the thread serialises the
 * work either way. The wait is bounded: `RENDER_GATE_TIMEOUT_MS` (default 30 s)
 * is longer than the ~18 s a full 50-item Story batch needs to drain on one
 * shared CPU — so our own documented maximum batch never times out against
 * itself — and shorter than the 60 s a typical HTTP client gives up at, so an
 * expired wait returns a real error instead of a dead socket.
 */

import { FORMATS, type FormatKey } from './formats';
import { imageCacheMaxBytes } from './image-cache';

/** Released exactly once, by `renderCard`'s `finally`. */
export type RenderSlot = () => void;

/** Thrown when a render waited longer than the queue timeout. Mapped to 503. */
export class RenderGateTimeoutError extends Error {
  readonly waitedMs: number;

  constructor(waitedMs: number) {
    super(`Render queue timed out after ${waitedMs} ms — the service is at its render-concurrency limit.`);
    this.name = 'RenderGateTimeoutError';
    this.waitedMs = waitedMs;
  }
}

// ─── Cost model ──────────────────────────────────────────────

/** OG 1200x630 is the unit of account: one OG render costs exactly 1.0. */
const OG_PIXELS = FORMATS.og.w * FORMATS.og.h;

/** Cost of one render of `format`, in OG-equivalent units. */
export function renderCost(format: string): number {
  const fmt = FORMATS[format as FormatKey];
  // An unknown format throws in renderCard a few lines later. Charge it one
  // unit here rather than zero, so a typo can never be a free render.
  if (!fmt) return 1;
  return (fmt.w * fmt.h) / OG_PIXELS;
}

// ─── Budget derivation ───────────────────────────────────────

/** Measured warm RSS of the service with no render in flight. */
const FLOOR_MB = 92;
/**
 * Measured floor of the batch response path itself: the retained encoded output
 * of a worst-case 50-item Story batch plus the concatenation `buildZip` makes
 * of all of it. The gate cannot reduce this — that is the ZIP-streaming work,
 * deliberately still open — so it is spent before any render budget is.
 *
 * This is the one encoder-dependent term in the derivation: it is encoded PNG
 * bytes, and 196 MB is the 1.2.1 encoder. See the header for the 1.0.11 figure
 * and why it is not what ships.
 */
const BATCH_RESPONSE_MB = 196;
/**
 * Measured MB of unreclaimed framebuffer per OG-equivalent unit, read off the
 * sweep in the header: (347 - 196) / (65 - 6). RGBA at 4 bytes per pixel, so
 * this term does not move with the PNG encoder — measured 2.27 (1.2.1) against
 * 2.19 (1.0.11) on the same host.
 */
const MB_PER_UNIT = 2.56;
/**
 * Left unspent, for two things the budget arithmetic cannot see:
 *
 *  - 64 MB so the docs site, the dashboard and a second small request can still
 *    be served while a worst-case batch is in flight. og-engine.com is the same
 *    process (`src/index.ts`, `serveStatic('*')` over `./docs-dist`), so a batch
 *    that spends the last megabyte takes the marketing site down with the API.
 *  - 24 MB for the error in the linear fit below. At 33 units the fit predicted
 *    a 445 MB peak and the measured peak was 457 MB — 12 MB optimistic, doubled.
 *    A model that was wrong once does not get trusted to the megabyte on a
 *    machine where being wrong is an OOM kill and `min_machines_running = 1`
 *    means there is nothing to fail over to.
 */
const HEADROOM_MB = 88;

export function deriveBudget(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.RENDER_CONCURRENCY_BUDGET);
  if (Number.isFinite(override) && override > 0) return override;

  const machineMb = Number(env.MACHINE_MEMORY_MB) || 512;
  // The response cache's own ceiling, in bytes — not an entry count times a
  // measured average, which is what this used to be and which moved by 6x with
  // the encoder version and by 2x with the format mix.
  const cacheMb = imageCacheMaxBytes(env) / (1024 * 1024);

  const spendableMb = machineMb - FLOOR_MB - cacheMb - BATCH_RESPONSE_MB - HEADROOM_MB;

  // A machine too small to hold even one render still has to serve one, or the
  // gate converts an under-provisioned machine into a total outage. One render
  // at a time is the honest floor.
  return Math.max(1, Math.floor(spendableMb / MB_PER_UNIT));
}

function deriveTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.RENDER_GATE_TIMEOUT_MS);
  if (Number.isFinite(override) && override > 0) return override;
  return 30_000;
}

// ─── The gate ────────────────────────────────────────────────

interface Waiter {
  units: number;
  queuedAt: number;
  resolve: (slot: RenderSlot) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
}

export class RenderGate {
  readonly budget: number;
  readonly timeoutMs: number;
  private available: number;
  private readonly queue: Waiter[] = [];

  constructor(budget: number, timeoutMs: number) {
    this.budget = budget;
    this.timeoutMs = timeoutMs;
    this.available = budget;
  }

  /** Units currently charged to renders in flight. */
  get inFlightUnits(): number {
    return Number((this.budget - this.available).toFixed(3));
  }

  /** Renders waiting for budget. Non-zero means the machine is saturated. */
  get queueDepth(): number {
    return this.queue.length;
  }

  /**
   * Charge `cost` units and return the release.
   *
   * Returns the slot *synchronously* when there is budget and nobody is
   * waiting. That is deliberate and is the whole reason this is not an `async`
   * function: an uncontended render must not pay even a microtask for the
   * gate's existence, because ~22 ms with no cold start is the product. The
   * `Promise` branch is only taken by a render that genuinely has to wait.
   */
  acquire(cost: number): RenderSlot | Promise<RenderSlot> {
    // A render costing more than the entire budget must still run; clamping
    // keeps an over-large format from waiting forever for budget that can
    // never exist.
    const units = Math.min(cost, this.budget);

    if (this.queue.length === 0 && this.available >= units) {
      this.available -= units;
      return this.makeRelease(units);
    }

    return new Promise<RenderSlot>((resolve, reject) => {
      const waiter: Waiter = {
        units,
        queuedAt: performance.now(),
        resolve,
        reject,
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const i = this.queue.indexOf(waiter);
          if (i >= 0) this.queue.splice(i, 1);
          reject(new RenderGateTimeoutError(Math.round(performance.now() - waiter.queuedAt)));
        }, this.timeoutMs),
      };
      // Bun/Node would otherwise hold the process open for a queued render.
      waiter.timer.unref?.();
      this.queue.push(waiter);
    });
  }

  private makeRelease(units: number): RenderSlot {
    let released = false;
    return () => {
      // Idempotent: a double release would invent budget that does not exist.
      if (released) return;
      released = true;
      this.available += units;
      this.drain();
    };
  }

  /**
   * Admit from the head only. Skipping a blocked head to let a cheaper render
   * past would starve Story behind a stream of OG, which is the format that
   * most needs the bound.
   *
   * The slot is handed back from a **macrotask**, not a microtask, and that is
   * the load-bearing half of this whole file. See the header: the render body
   * is synchronous, so resolving a waiter in a microtask would chain the next
   * render directly onto the current one without ever returning to the event
   * loop, and the finished render's framebuffer is reclaimed only when the loop
   * turns. Resolving a waiter *is* the reclaim point.
   */
  private drain(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (this.available < head.units) return;
      this.queue.shift();
      if (head.settled) continue;
      head.settled = true;
      clearTimeout(head.timer);
      this.available -= head.units;
      const release = this.makeRelease(head.units);
      // Deliberately not `unref`ed, unlike the queue timeout below: a caller is
      // awaiting this, so letting the process exit out from under it would
      // strand a render that was already admitted.
      setTimeout(() => head.resolve(release), 0);
    }
  }
}

/** Process-wide gate. One machine, one memory limit, one budget. */
export const renderGate = new RenderGate(deriveBudget(), deriveTimeoutMs());
