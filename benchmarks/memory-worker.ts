/**
 * Render worker for the memory benchmark.
 *
 * Runs in its own process so that `memory.ts` can watch this process's RSS with
 * `ps` while the renders are in flight. `renderCard` blocks the event loop for
 * the whole render, so nothing inside this process could take that reading.
 *
 * Communication is deliberately a result file rather than stdout parsing: the
 * parent segments its RSS series by the phase timestamps recorded here, and a
 * pipe that buffers would shift those boundaries by an unknown amount. Epoch
 * milliseconds written to disk mean the same thing in both processes.
 *
 * ## Why three phases and not one
 *
 * The first version of this harness rendered N times in a tight loop and
 * reported peak-minus-baseline as "added per render". That number was garbage —
 * literally. 200 renders of a 2.88 MB framebuffer drove RSS to 688 MB and it
 * fell back to 295 MB once the process went idle, because a tight render loop
 * never yields long enough for the collector to keep up. Dividing a GC backlog
 * by a render count produces a per-render figure of 451 MB for a 2.88 MB buffer,
 * which is obviously wrong and was obviously wrong in the direction that
 * flatters nobody.
 *
 * So the phases measure three different, separately defensible things:
 *
 * - **floor** — RSS with fonts loaded and the heap collected, idle. The fixed
 *   cost of being ready to serve.
 * - **probes** — one render at a time, each bracketed by a forced collection, so
 *   the observed growth is that single render's transient and nothing else.
 *   This is the only phase that supports a "per render" claim.
 * - **sustained** — N renders flat out, which is the provisioning figure: what
 *   RSS actually reaches when the collector is behind. Not a per-render cost.
 *
 * Usage: bun benchmarks/memory-worker.ts <scenario-slug> <renders> <out.json>
 */

import { writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { registerFonts } from '../src/engine/fonts';
import { renderCard } from '../src/engine/renderer';
import { SCENARIOS } from './scenarios';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', 'fonts');

/** Renders discarded before any reading, to fault in fonts and let the JIT settle. */
const WARMUP = 50;

/**
 * How long the process idles on each side of a measured phase.
 *
 * The parent needs a stretch of samples where nothing is being allocated, both
 * to establish a floor and to see where RSS lands afterwards. 800ms at a 5ms
 * poll is ~160 samples, enough to take a median rather than trust one reading.
 */
const IDLE_MS = 800;

/** Single-render probes, and the idle on each side of each one. */
const PROBES = 20;
const PROBE_IDLE_MS = 150;

export interface PhaseWindow {
  start: number;
  end: number;
}

export interface ProbeWindow {
  /** Idle-after-collection window: the floor this probe is measured against. */
  before: PhaseWindow;
  /** The single render. */
  render: PhaseWindow;
}

export interface WorkerResult {
  scenarioSlug: string;
  /** Renders in the sustained phase. */
  sustainedRenders: number;
  probeCount: number;
  /** Phase boundaries in epoch milliseconds — the parent's segmentation keys. */
  floor: PhaseWindow;
  probes: ProbeWindow[];
  sustained: PhaseWindow;
  settled: PhaseWindow;
  /** Total PNG bytes produced, as proof the renders actually happened. */
  bytesOut: number;
  /** Dimensions actually rendered, so the framebuffer cost can be checked. */
  width: number;
  height: number;
}

const [slug, rendersArg, outPath] = process.argv.slice(2);
if (!slug || !rendersArg || !outPath) {
  throw new Error('usage: memory-worker.ts <scenario-slug> <renders> <out.json>');
}

const scenario = SCENARIOS.find((s) => s.slug === slug);
if (!scenario) throw new Error(`unknown scenario: ${slug}`);
const sustainedRenders = Number(rendersArg);
if (!Number.isFinite(sustainedRenders) || sustainedRenders < 1) {
  throw new Error(`bad render count: ${rendersArg}`);
}

await registerFonts(FONTS_DIR);

let bytesOut = 0;
let width = 0;
let height = 0;

/**
 * A unique title per render: identical input would let any layout cache serve
 * the whole batch from one entry, which is not how real traffic behaves and
 * would understate the footprint.
 */
let renderSeq = 0;
async function render(): Promise<void> {
  const result = await renderCard({
    ...scenario.options,
    title: `${scenario.options.title} ${renderSeq++}`,
  });
  bytesOut += result.buffer.byteLength;
  width = result.width;
  height = result.height;
}

/**
 * Settles the heap before a floor reading.
 *
 * `Bun.gc(true)` is synchronous and does not return memory the allocator has
 * decided to keep mapped, so this is a best effort, not a guarantee — which is
 * precisely why each probe takes its own floor immediately beforehand instead of
 * reusing one global baseline. A drifting floor is then visible rather than
 * silently folded into the per-render number.
 */
async function collect(): Promise<void> {
  Bun.gc(true);
  await Bun.sleep(0);
  Bun.gc(true);
}

// ── Warmup ────────────────────────────────────────────────────────────────────
for (let i = 0; i < WARMUP; i++) await render();

// ── Floor ─────────────────────────────────────────────────────────────────────
await collect();
const floorStart = Date.now();
await Bun.sleep(IDLE_MS);
const floor: PhaseWindow = { start: floorStart, end: Date.now() };

// ── Single-render probes ──────────────────────────────────────────────────────
const probes: ProbeWindow[] = [];
for (let i = 0; i < PROBES; i++) {
  await collect();
  const beforeStart = Date.now();
  await Bun.sleep(PROBE_IDLE_MS);
  const before: PhaseWindow = { start: beforeStart, end: Date.now() };

  const renderStart = Date.now();
  await render();
  const renderWindow: PhaseWindow = { start: renderStart, end: Date.now() };

  // Let the sampler catch the tail of the render's allocation before the next
  // collection erases it.
  await Bun.sleep(PROBE_IDLE_MS);

  probes.push({ before, render: renderWindow });
}

// ── Sustained load ────────────────────────────────────────────────────────────
await collect();
const sustainedStart = Date.now();
for (let i = 0; i < sustainedRenders; i++) await render();
const sustained: PhaseWindow = { start: sustainedStart, end: Date.now() };

// ── Settled ───────────────────────────────────────────────────────────────────
await collect();
const settledStart = Date.now();
await Bun.sleep(IDLE_MS);
const settled: PhaseWindow = { start: settledStart, end: Date.now() };

const result: WorkerResult = {
  scenarioSlug: slug,
  sustainedRenders,
  probeCount: probes.length,
  floor,
  probes,
  sustained,
  settled,
  bytesOut,
  width,
  height,
};

writeFileSync(outPath, JSON.stringify(result));
