/**
 * Text-layout-only benchmark.
 *
 * `bench:full` is dominated by PNG encoding (>99% of the pipeline), which makes
 * it a slow and noisy way to measure the one phase that actually replaces the
 * browser engine. This harness measures only the word-wrap pass, so each sample
 * costs microseconds instead of tens of milliseconds and a full run finishes in
 * seconds even on a busy machine.
 *
 * It reports `min` alongside `p50`: text layout is pure CPU with no I/O, so on a
 * contended machine the minimum is the closest estimate of the uncontended cost,
 * while p50 carries whatever scheduling delay the machine is under.
 */

import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { registerFonts } from '../src/engine/fonts';
import { getFontByName } from '../src/engine/fonts';
import { FORMATS } from '../src/engine/formats';
import { clearMeasureCache, measureLines } from '../src/engine/text-measure';
import { getMachineInfo, type MachineInfo } from './machine-info';
import { SCENARIOS } from './scenarios';
import { computeStats, formatMs } from './stats';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', 'fonts');

const WARMUP = 50;
const ITERATIONS = 1000;

export interface TextLayoutResult {
  scenarioName: string;
  scenarioSlug: string;
  titleLines: number;
  descLines: number;
  stats: ReturnType<typeof computeStats>;
}

/**
 * One layout pass over a scenario's title and description, matching what the
 * built-in templates do. The cache is cleared first so every sample pays the
 * full word-wrap cost, as a render of a never-seen-before title would.
 */
function layoutOnce(
  title: string,
  description: string,
  titleFont: string,
  descFont: string,
  contentWidth: number,
): { titleLines: number; descLines: number } {
  clearMeasureCache();
  const t = measureLines(title, titleFont, contentWidth);
  const d = measureLines(description, descFont, contentWidth);
  return { titleLines: t.length, descLines: d.length };
}

export async function runTextLayoutBenchmark(): Promise<TextLayoutResult[]> {
  await registerFonts(FONTS_DIR);

  const results: TextLayoutResult[] = [];

  for (const scenario of SCENARIOS) {
    const o = scenario.options;
    const fmt = FORMATS[o.format];
    if (!fmt) throw new Error(`Unknown format: ${o.format}`);

    // Same derivation the built-in templates use: scale by the long edge, then
    // inset by the horizontal padding on both sides.
    const s = Math.max(fmt.w, fmt.h) / 1200;
    const contentWidth = fmt.w - Math.round(64 * s) * 2;
    const family = getFontByName(o.fontName).family;
    const titleFont = `800 ${Math.round(o.titleSize * s)}px ${family}`;
    const descFont = `400 ${Math.round(o.descSize * s)}px ${family}`;

    for (let i = 0; i < WARMUP; i++) {
      layoutOnce(o.title, o.description, titleFont, descFont, contentWidth);
    }

    const samples: number[] = [];
    let titleLines = 0;
    let descLines = 0;

    for (let i = 0; i < ITERATIONS; i++) {
      const t0 = performance.now();
      const shape = layoutOnce(o.title, o.description, titleFont, descFont, contentWidth);
      samples.push(performance.now() - t0);
      titleLines = shape.titleLines;
      descLines = shape.descLines;
    }

    if (titleLines === 0) {
      throw new Error(`${scenario.name}: layout produced no title lines — measurement is broken`);
    }

    results.push({
      scenarioName: scenario.name,
      scenarioSlug: scenario.slug,
      titleLines,
      descLines,
      stats: computeStats(samples),
    });
  }

  return results;
}

/** The results table, shared by the console output and the committed report. */
function resultTable(results: TextLayoutResult[]): string[] {
  const lines = ['| Scenario | Lines (title/desc) | Min | P50 | P95 |', '|---|---|---|---|---|'];
  for (const r of results) {
    lines.push(
      `| ${r.scenarioName} | ${r.titleLines}/${r.descLines} | ${formatMs(r.stats.min)} | ${formatMs(r.stats.p50)} | ${formatMs(r.stats.p95)} |`,
    );
  }
  return lines;
}

/**
 * Writes the report the docs site cites, so every published text-layout figure
 * is traceable to a named machine and a committed file.
 */
export async function writeTextLayoutReport(
  machine: MachineInfo,
  results: TextLayoutResult[],
): Promise<string> {
  const date = machine.timestamp.slice(0, 10);
  const lines = [
    `# OG Engine Text Layout Report — ${date}`,
    '',
    'Word-wrap only: no Canvas compositing and no PNG encoding. This is the phase that',
    'replaces the browser engine, measured on its own so PNG encoding cannot drown it out.',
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
    `- ${ITERATIONS} iterations per scenario, ${WARMUP} warmup (discarded)`,
    '- The line cache is cleared before every sample, so each one pays the full word-wrap cost as a never-seen-before title would',
    '- `min` is reported alongside `p50`: layout is pure CPU, so the minimum is the closest estimate of the uncontended cost while `p50` carries the machine load above',
    '',
    '## Results',
    '',
    ...resultTable(results),
    '',
    '---',
    '',
    '*Generated by `bun run bench:text`. See `benchmarks/README.md` for methodology.*',
    '',
  ];

  const path = join(__dirname, 'results', `${date}-text-layout.md`);
  await Bun.write(path, lines.join('\n'));
  return path;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const machine = getMachineInfo();
  console.log(`\nText layout benchmark (${ITERATIONS} iterations, ${WARMUP} warmup)`);
  console.log(`Machine: ${machine.os} / ${machine.cpu} / ${machine.cores} cores / ${machine.ram}`);
  console.log(`Bun ${machine.bunVersion} | @napi-rs/canvas ${machine.canvasVersion}`);
  console.log(`Load average (1/5/15m): ${machine.loadAverage}\n`);

  const results = await runTextLayoutBenchmark();

  for (const line of resultTable(results)) console.log(line);
  console.log('');
  console.log(`Report: ${await writeTextLayoutReport(machine, results)}`);
  console.log('');
}
