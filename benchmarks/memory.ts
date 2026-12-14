/**
 * Memory benchmark — resident footprint, og-engine vs Puppeteer.
 *
 * Until this harness existed, `benchmarks/` measured exactly one thing: render
 * latency. The "10MB vs 200-500MB per render" figure published across the site
 * had no measurement anywhere in the repo, and the homepage footnote credited
 * `bun run bench:full` with producing it. This is that measurement.
 *
 * ## The three numbers, and why "per render" is the least useful of them
 *
 * Both engines are measured with the same instrument — `ps`, driven from a
 * process that is not the one doing the work, see `rss.ts` — and reported in
 * three parts:
 *
 * - **Floor**: resident set with the engine loaded, warm, collected and idle.
 *   The fixed cost of being ready to serve. For og-engine this is a Bun process
 *   with the bundled fonts registered; for Puppeteer it is a launched, warmed-up
 *   Chrome that is not currently rendering. **This is the column to size a
 *   deployment from.**
 * - **Per render**: growth from the floor caused by exactly one render, measured
 *   one render at a time with a forced collection before each. Anything larger
 *   measured over a batch is a collector backlog, not a per-render cost.
 * - **Sustained peak**: where RSS actually goes when renders arrive flat out and
 *   the collector falls behind. Not divisible by the render count, and the
 *   number that decides whether a container OOMs.
 *
 * ## What is NOT measured
 *
 * End-to-end HTTP behaviour. This exercises the render path, not the Hono
 * server, its queueing, or its event loop under real traffic. Nothing here
 * licenses a claim about concurrent *requests*; that needs a load test against
 * the running service. The concurrency figures previously published alongside
 * the memory ones are not produced by this harness and must not be sourced to
 * it.
 */

import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';
import { SCENARIOS, puppeteerHtml } from './scenarios';
import type { WorkerResult } from './memory-worker';
import {
  MB,
  RssSampler,
  type Sample,
  formatMb,
  medianRss,
  peakRss,
  samplesBetween,
  snapshotTree,
} from './rss';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Renders in the sustained phase. Overridable only to smoke-test the harness. */
const SUSTAINED_RENDERS = Number(process.env.BENCH_MEMORY_RENDERS ?? 200);

/** Puppeteer is ~4x slower per render, so its sustained phase is shorter. */
const PUPPETEER_SUSTAINED_RENDERS = Number(process.env.BENCH_MEMORY_PUPPETEER_RENDERS ?? 50);

/** Single-render probes on the Puppeteer side. */
const PUPPETEER_PROBES = Number(process.env.BENCH_MEMORY_PUPPETEER_PROBES ?? 20);

/**
 * Scenarios to measure. `story` is here because it is the largest framebuffer we
 * ship, and self-hosting sizing advice has to survive the worst case.
 */
const MEMORY_SCENARIOS = ['baseline', 'story'];

const POLL_MS = 5;
const IDLE_MS = 800;
const PROBE_IDLE_MS = 150;

export interface MemoryResult {
  engine: 'og-engine' | 'puppeteer';
  scenarioSlug: string;
  scenarioName: string;
  /** Resident set when loaded, warm, collected and idle, in bytes. */
  floorBytes: number;
  /**
   * Lower bound on the idle footprint: RSS of the largest single process in the
   * tree. Equal to `floorBytes` for a single-process engine; for Chrome the two
   * bracket the true unique footprint, because summing per-process RSS counts a
   * shared page once per process that maps it.
   */
  floorLargestProcessBytes: number;
  /** Median growth over the floor caused by a single render, in bytes. */
  perRenderBytes: number;
  /** Highest single-render growth observed across the probes, in bytes. */
  perRenderMaxBytes: number;
  probeCount: number;
  /** Highest RSS observed with renders arriving flat out, in bytes. */
  sustainedPeakBytes: number;
  sustainedRenders: number;
  /** RSS after the sustained phase, collected and idle — accumulation check. */
  settledBytes: number;
  /** Processes in the tree at peak. >1 means shared pages are double-counted. */
  peakProcessCount: number;
  /** Framebuffer implied by the output dimensions, in bytes (RGBA). */
  framebufferBytes: number;
  /** Total output bytes produced, as proof the renders ran. */
  bytesOut: number;
  samples: number;
}

function framebufferBytes(width: number, height: number): number {
  return width * height * 4;
}

/** Median of the per-sample largest-process readings, the unique-footprint lower bound. */
function medianLargestProcess(samples: Sample[]): number {
  if (samples.length === 0) return 0;
  const sorted = samples.map((s) => s.maxProcessRssBytes).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Reduces the per-probe windows to one per-render figure.
 *
 * Each probe contributes `peak during the render` minus `median while idle
 * immediately before it`. Taking the floor per probe rather than once globally
 * means a drifting floor shows up as noise across probes instead of being
 * silently added to the per-render number.
 */
function perRenderGrowth(
  samples: Sample[],
  probes: { before: { start: number; end: number }; render: { start: number; end: number } }[],
): number[] {
  const growths: number[] = [];
  for (const probe of probes) {
    const before = samplesBetween(samples, probe.before.start, probe.before.end);
    // Include a short tail: the render's allocation is still resident just after
    // the synchronous call returns, and at a 5ms poll a ~30ms render may yield
    // only a handful of in-window samples.
    const during = samplesBetween(samples, probe.render.start, probe.render.end + PROBE_IDLE_MS);
    if (before.length === 0 || during.length === 0) continue;
    growths.push(Math.max(0, peakRss(during) - medianRss(before)));
  }
  return growths;
}

/** Measures og-engine by rendering in a child process and sampling it from here. */
async function measureOgEngine(slug: string): Promise<MemoryResult> {
  const scenario = SCENARIOS.find((s) => s.slug === slug);
  if (!scenario) throw new Error(`unknown scenario: ${slug}`);

  const dir = mkdtempSync(join(tmpdir(), 'og-mem-'));
  const outPath = join(dir, 'result.json');

  try {
    process.stdout.write(`  og-engine · ${scenario.name}...`);

    const child = Bun.spawn(
      ['bun', join(__dirname, 'memory-worker.ts'), slug, String(SUSTAINED_RENDERS), outPath],
      { cwd: join(__dirname, '..'), stdout: 'pipe', stderr: 'pipe' },
    );

    const sampler = new RssSampler(child.pid, POLL_MS);
    sampler.start();

    const exitCode = await child.exited;
    const samples = await sampler.stop();

    if (exitCode !== 0) {
      const stderr = await new Response(child.stderr).text();
      throw new Error(`memory worker exited ${exitCode}:\n${stderr}`);
    }

    const worker = JSON.parse(readFileSync(outPath, 'utf-8')) as WorkerResult;

    const floorSamples = samplesBetween(samples, worker.floor.start, worker.floor.end);
    const sustainedSamples = samplesBetween(samples, worker.sustained.start, worker.sustained.end);
    const settleSamples = samplesBetween(samples, worker.settled.start, worker.settled.end);
    const growths = perRenderGrowth(samples, worker.probes);

    if (floorSamples.length === 0 || sustainedSamples.length === 0) {
      throw new Error(
        `sampling produced no data for a phase (floor=${floorSamples.length}, sustained=${sustainedSamples.length}) — the sampler never saw the worker process`,
      );
    }
    if (growths.length === 0) {
      throw new Error('no single-render probe produced samples — cannot report a per-render figure');
    }
    if (worker.bytesOut === 0) {
      throw new Error('worker produced no output bytes — renders did not run');
    }

    const result: MemoryResult = {
      engine: 'og-engine',
      scenarioSlug: slug,
      scenarioName: scenario.name,
      floorBytes: medianRss(floorSamples),
      floorLargestProcessBytes: medianLargestProcess(floorSamples),
      perRenderBytes: median(growths),
      perRenderMaxBytes: Math.max(...growths),
      probeCount: growths.length,
      sustainedPeakBytes: peakRss(sustainedSamples),
      sustainedRenders: worker.sustainedRenders,
      settledBytes: medianRss(settleSamples),
      peakProcessCount: Math.max(...sustainedSamples.map((s) => s.processCount)),
      framebufferBytes: framebufferBytes(worker.width, worker.height),
      bytesOut: worker.bytesOut,
      samples: samples.length,
    };

    console.log(
      ` floor ${formatMb(result.floorBytes)} · +${formatMb(result.perRenderBytes)}/render · sustained peak ${formatMb(result.sustainedPeakBytes)}`,
    );
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Measures Puppeteer by sampling the Chrome process tree.
 *
 * Chrome is out-of-process, so this does not need a worker — but it does need
 * the tree walk, because a single Chrome "process" is really a parent plus a
 * renderer, a GPU process and several utility processes, and only the sum is
 * comparable to og-engine's single-process footprint.
 *
 * There is no `Bun.gc()` equivalent to force Chrome to release between probes.
 * Closing the page is the available lever, and the probe idle gives Chrome time
 * to act on it. Where that is not enough, it inflates Puppeteer's per-render
 * figure — so this is an upper bound on Puppeteer's per-render cost, measured
 * the way a self-hoster would experience it.
 */
async function measurePuppeteer(slug: string): Promise<MemoryResult | null> {
  const scenario = SCENARIOS.find((s) => s.slug === slug);
  if (!scenario) throw new Error(`unknown scenario: ${slug}`);

  // The Puppeteer HTML template is fixed at 1200x630, so only the og-format
  // scenarios have a comparable baseline. Measuring `story` against a 1200x630
  // screenshot would be a different image, not a bigger one.
  if (scenario.options.format !== 'og') return null;

  process.stdout.write(`  puppeteer · ${scenario.name}...`);

  const html = puppeteerHtml(scenario.options.title, scenario.options.description ?? '');
  const browser = await puppeteer.launch({ headless: true });
  const browserProcess = browser.process();
  if (!browserProcess?.pid) {
    await browser.close();
    throw new Error('puppeteer gave no browser process pid — cannot sample its RSS');
  }

  let bytesOut = 0;
  const renderOnce = async () => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 630 });
    await page.setContent(html, { waitUntil: 'load' });
    const shot = await page.screenshot({ type: 'png' });
    await page.close();
    bytesOut += shot.byteLength;
  };

  try {
    // Warm up: the first render pays for renderer-process startup, which belongs
    // in the floor rather than in the per-render delta.
    for (let i = 0; i < 5; i++) await renderOnce();

    const sampler = new RssSampler(browserProcess.pid, POLL_MS);
    sampler.start();

    const floorStart = Date.now();
    await Bun.sleep(IDLE_MS);
    const floor = { start: floorStart, end: Date.now() };

    const probes: { before: { start: number; end: number }; render: { start: number; end: number } }[] =
      [];
    for (let i = 0; i < PUPPETEER_PROBES; i++) {
      const beforeStart = Date.now();
      await Bun.sleep(PROBE_IDLE_MS);
      const before = { start: beforeStart, end: Date.now() };

      const renderStart = Date.now();
      await renderOnce();
      const render = { start: renderStart, end: Date.now() };

      await Bun.sleep(PROBE_IDLE_MS);
      probes.push({ before, render });
    }

    const sustainedStart = Date.now();
    for (let i = 0; i < PUPPETEER_SUSTAINED_RENDERS; i++) await renderOnce();
    const sustained = { start: sustainedStart, end: Date.now() };

    const settledStart = Date.now();
    await Bun.sleep(IDLE_MS);
    const settled = { start: settledStart, end: Date.now() };

    const samples = await sampler.stop();

    const floorSamples = samplesBetween(samples, floor.start, floor.end);
    const sustainedSamples = samplesBetween(samples, sustained.start, sustained.end);
    const settleSamples = samplesBetween(samples, settled.start, settled.end);
    const growths = perRenderGrowth(samples, probes);

    if (floorSamples.length === 0 || sustainedSamples.length === 0) {
      throw new Error('sampling produced no data for a phase — Chrome tree was never observed');
    }
    if (growths.length === 0) {
      throw new Error('no single-render probe produced samples — cannot report a per-render figure');
    }
    if (bytesOut === 0) throw new Error('puppeteer produced no output bytes');

    const result: MemoryResult = {
      engine: 'puppeteer',
      scenarioSlug: slug,
      scenarioName: scenario.name,
      floorBytes: medianRss(floorSamples),
      floorLargestProcessBytes: medianLargestProcess(floorSamples),
      perRenderBytes: median(growths),
      perRenderMaxBytes: Math.max(...growths),
      probeCount: growths.length,
      sustainedPeakBytes: peakRss(sustainedSamples),
      sustainedRenders: PUPPETEER_SUSTAINED_RENDERS,
      settledBytes: medianRss(settleSamples),
      peakProcessCount: Math.max(...sustainedSamples.map((s) => s.processCount)),
      framebufferBytes: framebufferBytes(1200, 630),
      bytesOut,
      samples: samples.length,
    };

    console.log(
      ` floor ${formatMb(result.floorBytes)} · +${formatMb(result.perRenderBytes)}/render · sustained peak ${formatMb(result.sustainedPeakBytes)} · ${result.peakProcessCount} procs`,
    );
    return result;
  } finally {
    await browser.close();
  }
}

export async function runMemoryBenchmarks(options?: {
  includePuppeteer?: boolean;
}): Promise<MemoryResult[]> {
  const includePuppeteer = options?.includePuppeteer ?? true;
  const results: MemoryResult[] = [];

  for (const slug of MEMORY_SCENARIOS) {
    results.push(await measureOgEngine(slug));
  }

  if (includePuppeteer) {
    for (const slug of MEMORY_SCENARIOS) {
      const r = await measurePuppeteer(slug);
      if (r) results.push(r);
    }
  }

  return results;
}

/** Allow direct execution: `bun run bench:memory`. */
if (import.meta.url === `file://${process.argv[1]}`) {
  // Fail loudly rather than silently reporting zeros if `ps` is unusable here.
  const selfCheck = await snapshotTree(process.pid);
  if (selfCheck.rssBytes <= 0) {
    throw new Error('ps reported no RSS for this process — cannot measure memory on this platform');
  }

  console.log('\nOG Engine Memory Benchmark\n');
  const results = await runMemoryBenchmarks({
    includePuppeteer: process.env.BENCH_MEMORY_SKIP_PUPPETEER !== '1',
  });

  console.log('\n--- Results ---\n');
  for (const r of results) {
    console.log(`${r.engine} · ${r.scenarioName}`);
    console.log(
      `  floor (warm, collected, idle):  ${formatMb(r.floorBytes)}  (largest single process ${formatMb(r.floorLargestProcessBytes)})`,
    );
    console.log(
      `  per render (median of ${r.probeCount}):      ${formatMb(r.perRenderBytes)}  (max ${formatMb(r.perRenderMaxBytes)})`,
    );
    console.log(
      `  sustained peak (${r.sustainedRenders} renders):  ${formatMb(r.sustainedPeakBytes)}`,
    );
    console.log(`  settled after batch:            ${formatMb(r.settledBytes)}`);
    console.log(
      `  framebuffer (RGBA):             ${(r.framebufferBytes / MB).toFixed(2)} MB  ·  ${r.peakProcessCount} process(es)  ·  ${r.samples} samples`,
    );
    console.log('');
  }
}
