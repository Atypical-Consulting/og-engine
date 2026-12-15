/**
 * Process start-up benchmark — the cold start neither engine had a figure for.
 *
 * ## What was wrong with the old numbers
 *
 * `/compare/puppeteer/` used to publish `~2-5s` for Puppeteer against `~50ms`
 * for us, and `40-100x faster` on top. Neither operand traced to a benchmark, so
 * both were deleted. The advantage behind them is real; the measurement was not.
 *
 * `puppeteer-baseline.ts` does report a cold P50, but it means something
 * narrower: `launch -> screenshot -> close` from inside a process that has been
 * running for minutes with Puppeteer already imported. That is a *browser* cold
 * start inside a warm process. A serverless invocation, a scaled-up container, a
 * restarted machine — each pays for the process as well, and nothing in
 * `benchmarks/` measured that for either side.
 *
 * ## What this measures
 *
 * Time from `spawn()` to **an image in hand**, in a process that did not exist
 * when the clock started. The same instrument on both sides: same Bun runtime,
 * same spawn mechanism, same scenario, same iteration count, same P50/P95
 * discipline as the rest of the suite.
 *
 * It decomposes rather than reporting one number, because a single total cannot
 * answer the question the comparison page actually asks. Our cost is runtime
 * boot plus module load plus font registration plus a first render. Puppeteer's
 * is runtime boot plus module load plus a browser launch plus a first page. Put
 * side by side, the rows show *where* the difference comes from, which is the
 * difference between a claim we can defend and a multiplier we cannot.
 *
 * ## Deliberate omissions
 *
 * - **Only the baseline scenario.** Start-up is fixed cost; it does not depend on
 *   the title. Running every scenario would double the wall clock to re-measure
 *   the same constant. Content variation is `bench`'s job.
 * - **Shutdown is excluded.** `browser.close()` sits outside the measured window.
 *   Charging Chrome for teardown would overstate the gap.
 * - **This is not a container cold start.** It measures a process on a warm
 *   machine with a warm page cache and Chrome already on disk. A cold Fly machine
 *   additionally pays image pull and kernel boot, which this says nothing about.
 */

import { mkdir, readFile, rm } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { getMachineInfo, type MachineInfo } from './machine-info';
import { SCENARIOS } from './scenarios';
import type { StartupWorkerResult } from './startup-protocol';
import { computeStats, formatMs, type Stats } from './stats';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, 'results');

/**
 * Overridable so the harness can be smoke-tested without paying for a full run.
 * Published reports are always generated at the default.
 *
 * The same count for both engines on purpose: an asymmetric sample size makes
 * the two P50s mean subtly different things, and a cold-start comparison is
 * exactly the place that would go unnoticed.
 */
const ITERATIONS = Number(process.env.BENCH_STARTUP_ITERATIONS ?? 20);

/** Start-up is content-independent, so one scenario is the whole measurement. */
const SCENARIO_SLUG = 'baseline';

interface EngineSpec {
  engine: 'og-engine' | 'puppeteer';
  label: string;
  worker: string;
  /** Printed when the worker cannot start, so the fix is in the error. */
  hint: string;
}

const ENGINES: EngineSpec[] = [
  {
    engine: 'og-engine',
    label: 'OG Engine',
    worker: 'startup-worker-og.ts',
    hint: 'Fonts missing? Run `bun run fonts:download`.',
  },
  {
    engine: 'puppeteer',
    label: 'Puppeteer',
    worker: 'startup-worker-puppeteer.ts',
    hint: 'No Chrome binary? Run `npx puppeteer browsers install chrome`.',
  },
];

export interface StartupPhaseStats {
  name: string;
  stats: Stats;
}

export interface StartupResult {
  engine: 'og-engine' | 'puppeteer';
  label: string;
  scenarioSlug: string;
  scenarioName: string;
  iterations: number;
  /** Spawn to image in hand. The headline. */
  total: Stats;
  /**
   * Spawn to `performance.timeOrigin`: `exec`, dyld, interpreter init. Nothing
   * inside the child can see this, which is why the parent timestamps the spawn.
   */
  runtimeBoot: Stats;
  phases: StartupPhaseStats[];
  /**
   * Total minus boot minus every phase. Published rather than silently dropped:
   * if the phases do not add up, the decomposition is wrong and the reader
   * should be able to tell.
   */
  unattributed: Stats;
  /** Bytes of image produced across all iterations — proof the renders ran. */
  bytesOut: number;
  width: number;
  height: number;
}

async function runOne(spec: EngineSpec, iteration: number): Promise<StartupWorkerResult & { spawnAt: number }> {
  const outPath = join(RESULTS_DIR, `.startup-${spec.engine}-${iteration}.json`);

  const spawnAt = performance.timeOrigin + performance.now();
  const proc = Bun.spawn(['bun', join(__dirname, spec.worker), SCENARIO_SLUG, outPath], {
    cwd: join(__dirname, '..'),
    // The OG worker's `registerFonts` logs, and Chrome writes to stderr on
    // launch. Neither is a measurement, and both would bury the progress line.
    stdout: 'ignore',
    stderr: 'pipe',
  });

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `${spec.label} start-up probe ${iteration} exited ${exitCode}. ${spec.hint}\n${stderr.trim()}`,
    );
  }

  const parsed = JSON.parse(await readFile(outPath, 'utf8')) as StartupWorkerResult;
  await rm(outPath, { force: true });
  return { ...parsed, spawnAt };
}

function summarise(spec: EngineSpec, samples: (StartupWorkerResult & { spawnAt: number })[]): StartupResult {
  const scenario = SCENARIOS.find((s) => s.slug === SCENARIO_SLUG);
  if (!scenario) throw new Error(`unknown scenario: ${SCENARIO_SLUG}`);

  const totals = samples.map((s) => s.readyAt - s.spawnAt);
  const boots = samples.map((s) => s.timeOrigin - s.spawnAt);

  // Phase names are fixed by the worker, so the first sample defines the order
  // and every other sample is expected to match it.
  const phaseNames = samples[0].phases.map((p) => p.name);
  const phases: StartupPhaseStats[] = phaseNames.map((name, i) => {
    const durations = samples.map((s) => {
      const phase = s.phases[i];
      if (!phase || phase.name !== name) {
        throw new Error(`phase order changed between iterations: expected ${name}, got ${phase?.name}`);
      }
      return phase.end - phase.start;
    });
    return { name, stats: computeStats(durations) };
  });

  const unattributed = samples.map((s, idx) => {
    const accounted = boots[idx] + s.phases.reduce((sum, p) => sum + (p.end - p.start), 0);
    return totals[idx] - accounted;
  });

  return {
    engine: spec.engine,
    label: spec.label,
    scenarioSlug: SCENARIO_SLUG,
    scenarioName: scenario.name,
    iterations: samples.length,
    total: computeStats(totals),
    runtimeBoot: computeStats(boots),
    phases,
    unattributed: computeStats(unattributed),
    bytesOut: samples.reduce((sum, s) => sum + s.bytesOut, 0),
    width: samples[0].width,
    height: samples[0].height,
  };
}

export async function runStartupBenchmarks(): Promise<StartupResult[]> {
  await mkdir(RESULTS_DIR, { recursive: true });

  const results: StartupResult[] = [];

  for (const spec of ENGINES) {
    process.stdout.write(`  ${spec.label} cold start (${ITERATIONS} fresh processes)...`);
    const samples: (StartupWorkerResult & { spawnAt: number })[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      samples.push(await runOne(spec, i));
    }
    const result = summarise(spec, samples);
    if (result.bytesOut === 0) {
      throw new Error(`${spec.label}: no image bytes produced — the probes did not render`);
    }
    console.log(` ${formatMs(result.total.p50)} (P50)`);
    results.push(result);
  }

  return results;
}

/** Both bounds of the ratio between two engines, never just the flattering one. */
export interface StartupComparison {
  fasterLabel: string;
  slowerLabel: string;
  p50Ratio: number;
  p95Ratio: number;
}

export function compareStartup(results: StartupResult[]): StartupComparison | null {
  const og = results.find((r) => r.engine === 'og-engine');
  const pup = results.find((r) => r.engine === 'puppeteer');
  if (!og || !pup) return null;
  return {
    fasterLabel: og.label,
    slowerLabel: pup.label,
    p50Ratio: pup.total.p50 / og.total.p50,
    p95Ratio: pup.total.p95 / og.total.p95,
  };
}

/**
 * The breakdown table.
 *
 * Exported so `report.ts` renders exactly the same rows for `bench:full` as
 * `bench:startup` writes on its own. Two formatters for one measurement is how
 * the site ends up citing a figure that no longer exists.
 */
export function startupTable(results: StartupResult[]): string[] {
  const lines = [
    '| Engine | Spawn → runtime ready | Module load | Launch / font registration | First render | Unattributed | **Spawn → first image (P50)** | P95 |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    const byName = (needle: string) => r.phases.find((p) => p.name === needle)?.stats.p50;
    const setup = byName('Browser launch') ?? byName('Font registration');
    lines.push(
      `| ${r.label} | ${formatMs(r.runtimeBoot.p50)} | ${formatMs(byName('Module load') ?? 0)} | ${setup === undefined ? '—' : formatMs(setup)} | ${formatMs(byName('First render') ?? 0)} | ${formatMs(r.unattributed.p50)} | **${formatMs(r.total.p50)}** | ${formatMs(r.total.p95)} |`,
    );
  }
  return lines;
}

export function startupNotes(results: StartupResult[]): string[] {
  const comparison = compareStartup(results);
  const lines = [
    'Every row is the median of the per-iteration figure, so the rows do not have to sum',
    'to the total column exactly — each is an independent median. **Unattributed** is the',
    'per-iteration remainder after boot and all phases are subtracted, published so that a',
    'broken decomposition is visible rather than hidden.',
    '',
    '- **Spawn → runtime ready** is `exec`, dyld and interpreter init, timestamped by the parent before the spawn. Nothing inside the child can observe it, and both engines pay the identical cost here because both workers run under the same Bun binary.',
    '- **Launch / font registration** is the column where the architectures differ. Puppeteer starts a browser; OG Engine reads TTFs off disk and registers them with `@napi-rs/canvas`. These are not the same operation — they are each engine\'s "get ready to serve" step, which is what makes them comparable.',
    '- **First render** is not the published steady-state P50. The first render in a process pays for JIT compilation and for faulting in glyphs. The gap against the warm figure is the point of reporting it separately.',
  ];

  if (comparison) {
    lines.push(
      `- **Ratio:** ${comparison.slowerLabel} takes **${comparison.p50Ratio.toFixed(1)}x** longer than ${comparison.fasterLabel} to reach a first image at P50, and **${comparison.p95Ratio.toFixed(1)}x** at P95. Both bounds, because a single multiplier picked from the flattering percentile is how the figures this benchmark replaces got written.`,
    );
  }

  return lines;
}

export async function writeStartupReport(
  machine: MachineInfo,
  results: StartupResult[],
): Promise<string> {
  await mkdir(RESULTS_DIR, { recursive: true });

  const date = machine.timestamp.slice(0, 10);
  const og = results.find((r) => r.engine === 'og-engine');

  const lines = [
    `# OG Engine Cold Start Report — ${date}`,
    '',
    'Time from process spawn to a rendered image, for a process that did not exist when',
    'the clock started. Measured with the same instrument on both engines.',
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
    `| **Puppeteer** | ${machine.puppeteerVersion} |`,
    '',
    '## Methodology',
    '',
    `- ${ITERATIONS} iterations per engine, each a freshly spawned process. No warmup is discarded, because a discarded warmup would warm exactly what is being measured.`,
    `- Scenario: ${og?.scenarioName ?? SCENARIO_SLUG} for both engines — the same content the latency tables use.`,
    '- Both workers run under the same Bun binary, spawned the same way, so the runtime-boot row is a shared constant rather than a variable.',
    '- Phase marks are `performance.timeOrigin + performance.now()`, i.e. epoch milliseconds at sub-millisecond resolution, so the parent and child timestamps are directly subtractable.',
    '- P50 (median) for headline numbers, P95 alongside. Same discipline as the rest of the suite.',
    '- Shutdown excluded: `browser.close()` is outside the measured window.',
    '',
    '## Results',
    '',
    ...startupTable(results),
    '',
    ...startupNotes(results),
    '',
    '## Scope — what this does not measure',
    '',
    '- **Container cold start.** This is a process on a warm machine, with a warm page cache and Chrome already on disk. A cold Fly machine additionally pays image pull and kernel boot. No figure here supports a claim about deploy-time or scale-to-zero latency.',
    '- **The API server\'s cold start.** The worker imports the render engine, not `src/index.ts`. Production runs `bun run src/index.ts` (`Dockerfile:58`), which additionally transpiles and loads every route plus Hono, Stripe, Resend and `better-sqlite3`. The OG Engine figure here is therefore a **lower bound** on what a cold Fly machine takes to serve its first render, not an estimate of it.',
    '- **Per-request latency.** Only the first render in each process is timed. Steady-state figures come from `bun run bench`.',
    '- **CPU time.** Wall clock only. Nothing here measures CPU seconds consumed, so it cannot source a "less CPU" claim.',
    '',
    ...(results.length > 0
      ? [
          `Image bytes produced across all probes: ${results.map((r) => `${r.label} ${r.bytesOut.toLocaleString()}`).join(', ')}.`,
          'A probe that produced zero bytes fails the run rather than reporting a fast start-up for work that never happened.',
          '',
        ]
      : []),
    '---',
    '',
    '*Generated by `bun run bench:startup`. See `benchmarks/README.md` for methodology.*',
    '',
  ];

  const path = join(RESULTS_DIR, `${date}-startup.md`);
  await Bun.write(path, lines.join('\n'));
  return path;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const machine = getMachineInfo();
  console.log('\nCold start benchmark');
  console.log(`Machine: ${machine.os} / ${machine.cpu} / ${machine.cores} cores / ${machine.ram}`);
  console.log(`Bun ${machine.bunVersion} | Puppeteer ${machine.puppeteerVersion}\n`);

  const results = await runStartupBenchmarks();

  console.log('');
  for (const line of startupTable(results)) console.log(line);
  console.log('');
  console.log(`Report: ${await writeStartupReport(machine, results)}`);
  console.log('');
}
