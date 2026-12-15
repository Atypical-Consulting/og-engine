import { registerFonts } from '../src/engine/fonts';
import { renderCard } from '../src/engine/renderer';
import { clearMeasureCache } from '../src/engine/text-measure';
import { SCENARIOS, type Scenario } from './scenarios';
import { computeStats, formatMs, type Stats } from './stats';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', 'fonts');

// Overridable so the harness itself can be smoke-tested without paying for a
// full run. Published reports are always generated at the defaults.
const WARMUP = Number(process.env.BENCH_WARMUP ?? 50);
const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 1000);

export interface PhaseResults {
  textMeasure: number[];
  canvasDraw: number[];
  pngEncode: number[];
  fullPipeline: number[];
}

export interface ScenarioResult {
  scenario: Scenario;
  raw: PhaseResults;
  /** Proof that text measurement ran: average measurement calls per render. */
  measureCallsPerRender: number;
  /** Of those, how many were served from the line cache. */
  measureCacheHitsPerRender: number;
  stats: {
    textMeasure: Stats;
    canvasDraw: Stats;
    pngEncode: Stats;
    fullPipeline: Stats;
  };
}

async function runScenario(scenario: Scenario): Promise<ScenarioResult> {
  const opts = { ...scenario.options, timing: true };

  // Warmup
  for (let i = 0; i < WARMUP; i++) {
    await renderCard(opts);
  }

  const raw: PhaseResults = {
    textMeasure: [],
    canvasDraw: [],
    pngEncode: [],
    fullPipeline: [],
  };

  let measureCalls = 0;
  let measureCacheHits = 0;

  for (let i = 0; i < ITERATIONS; i++) {
    // Every iteration renders identical text, so the line cache would turn text
    // measurement into a map lookup after the first render. Real traffic renders
    // a different title per page, so clear it and pay the layout cost each time.
    clearMeasureCache();

    const result = await renderCard(opts);
    const p = result.phases;
    if (!p) throw new Error('renderCard returned no phases — benchmark needs timing: true');
    if (p.textMeasureCalls === 0) {
      throw new Error(
        `${scenario.name}: render performed no text measurement — phase instrumentation is broken`,
      );
    }
    raw.textMeasure.push(p.textMeasureMs);
    raw.canvasDraw.push(p.canvasDrawMs);
    raw.pngEncode.push(p.pngEncodeMs);
    raw.fullPipeline.push(p.totalMs);
    measureCalls += p.textMeasureCalls;
    measureCacheHits += p.textMeasureCacheHits;
  }

  return {
    scenario,
    raw,
    measureCallsPerRender: measureCalls / ITERATIONS,
    measureCacheHitsPerRender: measureCacheHits / ITERATIONS,
    stats: {
      textMeasure: computeStats(raw.textMeasure),
      canvasDraw: computeStats(raw.canvasDraw),
      pngEncode: computeStats(raw.pngEncode),
      fullPipeline: computeStats(raw.fullPipeline),
    },
  };
}

export async function runOgBenchmarks(): Promise<ScenarioResult[]> {
  await registerFonts(FONTS_DIR);

  const results: ScenarioResult[] = [];

  for (const scenario of SCENARIOS) {
    process.stdout.write(`  ${scenario.name}...`);
    const result = await runScenario(scenario);
    const p50 = result.stats.fullPipeline.p50;
    console.log(` ${formatMs(p50)} (P50)`);
    results.push(result);
  }

  return results;
}

// Allow direct execution
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(`\nOG Engine Benchmark (${ITERATIONS} iterations, ${WARMUP} warmup)\n`);
  const results = await runOgBenchmarks();

  console.log('\n--- Detailed Results ---\n');
  for (const r of results) {
    console.log(`${r.scenario.name}`);
    console.log(`  Text measure:  ${formatMs(r.stats.textMeasure.p50)} (P50)  ${formatMs(r.stats.textMeasure.p95)} (P95)`);
    console.log(`  Canvas draw:   ${formatMs(r.stats.canvasDraw.p50)} (P50)  ${formatMs(r.stats.canvasDraw.p95)} (P95)`);
    console.log(`  PNG encode:    ${formatMs(r.stats.pngEncode.p50)} (P50)  ${formatMs(r.stats.pngEncode.p95)} (P95)`);
    console.log(`  Full pipeline: ${formatMs(r.stats.fullPipeline.p50)} (P50)  ${formatMs(r.stats.fullPipeline.p95)} (P95)`);
    console.log('');
  }
}
