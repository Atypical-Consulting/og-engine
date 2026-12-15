/**
 * Memory benchmark.
 *
 * The docs claim "10MB vs 200-500MB" per-render memory and "500+ concurrent
 * renders". Until this harness existed, neither had a measurement behind it —
 * `bench:full` times renders and nothing else.
 *
 * What this measures, precisely:
 *
 * - **Transient footprint**: peak RSS growth while N renders are in flight at
 *   once, divided by N. This is the number the "10MB per render" claim is about:
 *   how much memory one in-flight render adds. It is measured concurrently
 *   because that is the only way to see N renders' buffers coexist.
 * - **Concurrency ceiling**: the harness runs an escalating ladder, so the
 *   reported figures state the concurrency actually sustained rather than
 *   asserting a round number.
 * - **Steady state**: whether RSS plateaus when the *same* batch is repeated.
 *   This is the leak test, and it is deliberately not "RSS after a forced GC".
 *   RSS does not fall when an allocator frees pages without returning them to
 *   the OS, and `@napi-rs/canvas` holds pixel buffers outside the JS heap where
 *   `Bun.gc()` cannot touch them — so a single post-GC reading cannot tell
 *   "freed but still mapped" from "leaked". Growth that continues batch after
 *   batch can.
 *
 * What it does NOT measure: end-to-end HTTP concurrency. This exercises the
 * render engine in-process, not the Hono server, its queueing, or its event-loop
 * behaviour under real traffic. A claim about concurrent *requests* needs a load
 * test against the running service, not this file.
 */

import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { registerFonts } from '../src/engine/fonts';
import { renderCard } from '../src/engine/renderer';
import { clearMeasureCache } from '../src/engine/text-measure';
import { getMachineInfo, type MachineInfo } from './machine-info';
import { SCENARIOS } from './scenarios';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', 'fonts');

/** Concurrency levels to probe, smallest first. */
const LADDER = [1, 10, 50, 100, 250, 500];

/** Renders used to warm the process before any measurement is taken. */
const WARMUP = 50;

/** Steady-state pass: repeat an identical batch and watch for drift. */
const STEADY_CONCURRENCY = 50;
const STEADY_BATCHES = 10;

const MB = 1024 * 1024;

export interface MemoryResult {
  concurrency: number;
  /** Peak RSS growth over the pre-batch baseline, in MB. */
  peakGrowthMb: number;
  /** Peak growth divided by concurrency, in MB — the per-render transient cost. */
  perRenderMb: number;
  /** Total bytes of PNG actually produced, as proof the renders really ran. */
  bytesOut: number;
}

/** Repeated identical batches, to tell a plateau from unbounded growth. */
export interface SteadyStateResult {
  concurrency: number;
  batches: number;
  /** RSS in MB after each batch, measured at the same point in each cycle. */
  rssAfterEachBatchMb: number[];
  /** Growth from the first batch to the last, in MB. */
  driftMb: number;
  /** Drift expressed per render, in MB. ~0 means a plateau, not a leak. */
  driftPerRenderMb: number;
}

/**
 * Settles memory before a reading.
 *
 * A single `Bun.gc(true)` is NOT enough here, and getting this wrong produces a
 * convincing false positive. `@napi-rs/canvas` frees its pixel buffers from
 * deferred native finalizers, which need the event loop to turn before they run.
 * Collecting without yielding leaves every batch's buffers still mapped at
 * measurement time, so RSS appears to climb by the full framebuffer size per
 * render, batch after batch, exactly as an unbounded leak would. Yielding between
 * collections shows the real behaviour: a high-water mark that then stays flat.
 */
async function settle(): Promise<void> {
  if (typeof Bun === 'undefined' || typeof Bun.gc !== 'function') {
    throw new Error('No synchronous GC available — memory figures would be meaningless');
  }
  for (let i = 0; i < 3; i++) {
    Bun.gc(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  Bun.gc(true);
}

function rssMb(): number {
  return process.memoryUsage().rss / MB;
}

async function measureAtConcurrency(concurrency: number): Promise<MemoryResult> {
  // Always the baseline scenario: the claim is about a standard OG render, and
  // mixing formats would make per-render MB depend on which format won the race.
  const opts = SCENARIOS[0].options;

  await settle();
  const baseline = rssMb();
  let peak = baseline;

  // Sample RSS while the batch is in flight. renderCard is async, so a timer on
  // the same loop gets scheduled between renders and sees the buffers coexist.
  let sampling = true;
  const sampler = setInterval(() => {
    if (!sampling) return;
    const now = rssMb();
    if (now > peak) peak = now;
  }, 1);

  let bytesOut = 0;
  try {
    // Unique titles so the line cache cannot serve the batch from one entry, and
    // so each render allocates its own layout result as real traffic would.
    const results = await Promise.all(
      Array.from({ length: concurrency }, (_, i) =>
        renderCard({ ...opts, title: `${opts.title} #${i}`, timing: false }),
      ),
    );
    for (const r of results) bytesOut += r.buffer.byteLength;
    const afterBatch = rssMb();
    if (afterBatch > peak) peak = afterBatch;
  } finally {
    sampling = false;
    clearInterval(sampler);
  }

  const peakGrowth = Math.max(0, peak - baseline);

  return {
    concurrency,
    peakGrowthMb: peakGrowth,
    perRenderMb: peakGrowth / concurrency,
    bytesOut,
  };
}

/**
 * Runs the same batch `batches` times and reports RSS after each one. A process
 * that frees what it allocates plateaus here even if RSS never falls, because the
 * allocator reuses the pages it already holds. A process that leaks keeps climbing.
 */
async function measureSteadyState(concurrency: number, batches: number): Promise<SteadyStateResult> {
  const opts = SCENARIOS[0].options;
  const rssAfterEachBatchMb: number[] = [];

  for (let b = 0; b < batches; b++) {
    const results = await Promise.all(
      Array.from({ length: concurrency }, (_, i) =>
        renderCard({ ...opts, title: `batch ${b} item ${i}`, timing: false }),
      ),
    );
    // Touch the buffers so the renders cannot be optimised away, then drop them.
    let bytes = 0;
    for (const r of results) bytes += r.buffer.byteLength;
    if (bytes === 0) throw new Error(`batch ${b}: no PNG bytes produced`);

    // Clear the line cache each cycle so its bounded growth does not masquerade
    // as drift, and settle before reading so the comparison is like-for-like.
    clearMeasureCache();
    await settle();
    rssAfterEachBatchMb.push(rssMb());
  }

  const drift = rssAfterEachBatchMb[batches - 1] - rssAfterEachBatchMb[0];
  return {
    concurrency,
    batches,
    rssAfterEachBatchMb,
    driftMb: drift,
    driftPerRenderMb: drift / (concurrency * (batches - 1)),
  };
}

export async function runMemoryBenchmark(): Promise<{
  ladder: MemoryResult[];
  steadyState: SteadyStateResult;
}> {
  await registerFonts(FONTS_DIR);

  const opts = SCENARIOS[0].options;
  for (let i = 0; i < WARMUP; i++) {
    await renderCard({ ...opts, title: `warmup ${i}`, timing: false });
  }

  const ladder: MemoryResult[] = [];
  for (const concurrency of LADDER) {
    const r = await measureAtConcurrency(concurrency);
    if (r.bytesOut === 0) {
      throw new Error(`concurrency ${concurrency}: no PNG bytes produced — renders did not run`);
    }
    ladder.push(r);
    console.log(
      `  ${String(concurrency).padStart(4)} in flight  peak +${r.peakGrowthMb.toFixed(1)}MB` +
        `  (${r.perRenderMb.toFixed(2)}MB/render)`,
    );
  }

  console.log(`\n  steady state: ${STEADY_BATCHES} x ${STEADY_CONCURRENCY} renders...`);
  const steadyState = await measureSteadyState(STEADY_CONCURRENCY, STEADY_BATCHES);
  console.log(
    `  RSS after each batch (MB): ${steadyState.rssAfterEachBatchMb.map((v) => v.toFixed(0)).join(' -> ')}`,
  );
  console.log(
    `  drift ${steadyState.driftMb.toFixed(1)}MB over ${(STEADY_BATCHES - 1) * STEADY_CONCURRENCY} renders` +
      ` (${(steadyState.driftPerRenderMb * 1024).toFixed(1)}KB/render)`,
  );

  return { ladder, steadyState };
}

function ladderTable(results: MemoryResult[]): string[] {
  const lines = [
    '| Renders in flight | Peak RSS growth | Per render |',
    '|---|---|---|',
  ];
  for (const r of results) {
    lines.push(
      `| ${r.concurrency} | ${r.peakGrowthMb.toFixed(1)} MB | **${r.perRenderMb.toFixed(2)} MB** |`,
    );
  }
  return lines;
}

function steadyStateTable(s: SteadyStateResult): string[] {
  const lines = ['| Batch | Renders completed | RSS after batch |', '|---|---|---|'];
  s.rssAfterEachBatchMb.forEach((mb, i) => {
    lines.push(`| ${i + 1} | ${(i + 1) * s.concurrency} | ${mb.toFixed(1)} MB |`);
  });
  return lines;
}

export async function writeMemoryReport(
  machine: MachineInfo,
  results: MemoryResult[],
  steadyState: SteadyStateResult,
): Promise<string> {
  const date = machine.timestamp.slice(0, 10);
  const max = results[results.length - 1];
  const lines = [
    `# OG Engine Memory Report — ${date}`,
    '',
    'Per-render memory footprint and in-process concurrency, measured on the baseline',
    'OG scenario (1200x630 PNG).',
    '',
    '## Machine',
    '',
    '| | |',
    '|---|---|',
    `| **OS** | ${machine.os} |`,
    `| **CPU** | ${machine.cpu} |`,
    `| **Cores** | ${machine.cores} |`,
    `| **RAM** | ${machine.ram} |`,
    `| **Bun** | ${machine.bunVersion} |`,
    `| **@napi-rs/canvas** | ${machine.canvasVersion} |`,
    `| **Load average (1/5/15m)** | ${machine.loadAverage} |`,
    '',
    '## Methodology',
    '',
    `- ${WARMUP} warmup renders before any measurement`,
    '- RSS sampled on a 1ms timer while the batch is in flight, so concurrent buffers are observed coexisting',
    '- Before every reading: 3 x (`Bun.gc(true)` + a 50ms event-loop yield), then a final collect. The yields matter — `@napi-rs/canvas` frees pixel buffers from deferred native finalizers, and collecting without yielding makes a plateau look like an unbounded leak',
    '- Line cache cleared each cycle, so its bounded growth is not counted as drift',
    '- Every render uses a unique title, so the line cache cannot serve a batch from one entry',
    '',
    '## Transient Footprint',
    '',
    'How much memory one in-flight render adds, measured by holding N renders open at once.',
    '',
    ...ladderTable(results),
    '',
    `Sustained **${max.concurrency} concurrent in-process renders** at a peak of`,
    `${max.peakGrowthMb.toFixed(1)}MB over baseline — about`,
    `${max.perRenderMb.toFixed(2)}MB per render, which is close to the`,
    '1200x630x4 = 3.02MB an RGBA framebuffer for this format has to cost.',
    '',
    '## Steady State',
    '',
    `The same batch of ${steadyState.concurrency} renders, repeated ${steadyState.batches} times.`,
    'This is the leak test. RSS is not expected to *fall*: an allocator that frees pages',
    'without returning them to the OS keeps RSS flat at its high-water mark. What matters is',
    'whether the figure plateaus or keeps climbing — a plateau means the process reuses the',
    'memory it already holds, which is what lets it run indefinitely.',
    '',
    ...steadyStateTable(steadyState),
    '',
    `Drift from first batch to last: **${steadyState.driftMb.toFixed(1)}MB** over`,
    `${(steadyState.batches - 1) * steadyState.concurrency} renders`,
    `(${(steadyState.driftPerRenderMb * 1024).toFixed(1)}KB per render).`,
    '',
    '## Scope',
    '',
    'This exercises `renderCard` in-process. It is **not** an HTTP concurrency test: it says',
    'nothing about the Hono server, request queueing, or event-loop behaviour under real',
    'traffic. A claim about concurrent *requests* needs a load test against the running',
    'service.',
    '',
    'It also does not compare against Puppeteer. The "200-500MB per render" figure published',
    'for headless Chrome is not measured by this harness and remains unverified.',
    '',
    '---',
    '',
    '*Generated by `bun run bench:memory`. See `benchmarks/README.md` for methodology.*',
    '',
  ];

  const path = join(__dirname, 'results', `${date}-memory.md`);
  await Bun.write(path, lines.join('\n'));
  return path;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const machine = getMachineInfo();
  console.log('\nMemory benchmark');
  console.log(`Machine: ${machine.os} / ${machine.cpu} / ${machine.cores} cores / ${machine.ram}`);
  console.log(`Bun ${machine.bunVersion} | @napi-rs/canvas ${machine.canvasVersion}`);
  console.log(`Load average (1/5/15m): ${machine.loadAverage}\n`);

  const { ladder, steadyState } = await runMemoryBenchmark();

  console.log('');
  for (const line of ladderTable(ladder)) console.log(line);
  console.log('');
  console.log(`Report: ${await writeMemoryReport(machine, ladder, steadyState)}`);
  console.log('');
}
