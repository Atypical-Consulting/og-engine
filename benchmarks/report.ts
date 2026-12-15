import { writeFile, mkdir } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import type { ScenarioResult } from './run';
import type { PuppeteerResult } from './puppeteer-baseline';
import type { MachineInfo } from './machine-info';
import { startupNotes, startupTable, type StartupResult } from './startup';
import { formatMs } from './stats';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, 'results');

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function writeJsonReport(
  machine: MachineInfo,
  ogResults: ScenarioResult[],
  puppeteerResults: PuppeteerResult[],
  startupResults: StartupResult[] = [],
): Promise<string> {
  await mkdir(RESULTS_DIR, { recursive: true });

  const data = {
    machine,
    methodology: {
      ogEngine: { iterations: 1000, warmup: 50 },
      puppeteer: { warmIterations: 50, coldIterations: 10, warmup: 5 },
      startup: { iterationsPerEngine: startupResults[0]?.iterations ?? 0, warmup: 0 },
    },
    startup: startupResults,
    scenarios: Object.fromEntries(
      ogResults.map((r) => [
        r.scenario.slug,
        {
          ogEngine: {
            phases: {
              textMeasure: r.raw.textMeasure,
              canvasDraw: r.raw.canvasDraw,
              pngEncode: r.raw.pngEncode,
            },
            textMeasureCallsPerRender: r.measureCallsPerRender,
            textMeasureCacheHitsPerRender: r.measureCacheHitsPerRender,
            fullPipeline: r.raw.fullPipeline,
          },
          puppeteer: puppeteerResults.find((p) => p.scenarioSlug === r.scenario.slug) ?? null,
        },
      ]),
    ),
  };

  const path = join(RESULTS_DIR, `${today()}-raw.json`);
  await writeFile(path, JSON.stringify(data, null, 2));
  return path;
}

export async function writeMarkdownReport(
  machine: MachineInfo,
  ogResults: ScenarioResult[],
  puppeteerResults: PuppeteerResult[],
  startupResults: StartupResult[] = [],
): Promise<string> {
  await mkdir(RESULTS_DIR, { recursive: true });

  const lines: string[] = [];
  lines.push(`# OG Engine Benchmark Report — ${today()}`);
  lines.push('');
  lines.push('## Machine');
  lines.push('');
  lines.push(`| | |`);
  lines.push(`|---|---|`);
  lines.push(`| **OS** | ${machine.os} |`);
  lines.push(`| **CPU** | ${machine.cpu} |`);
  lines.push(`| **Cores** | ${machine.cores} |`);
  lines.push(`| **RAM** | ${machine.ram} |`);
  lines.push(`| **Bun** | ${machine.bunVersion} |`);
  lines.push(`| **Node.js** | ${machine.nodeVersion} |`);
  lines.push(`| **@napi-rs/canvas** | ${machine.canvasVersion} |`);
  lines.push(`| **Puppeteer** | ${machine.puppeteerVersion} |`);
  lines.push(`| **Load average (1/5/15m)** | ${machine.loadAverage} |`);
  lines.push('');
  lines.push('## Methodology');
  lines.push('');
  lines.push('- OG Engine: 1000 iterations per scenario, 50 warmup (discarded)');
  lines.push('- Puppeteer warm: 50 iterations, browser reused, 5 warmup');
  lines.push('- Puppeteer cold: 10 iterations, fresh browser per render');
  lines.push('- All times in milliseconds');
  if (startupResults.length > 0) {
    lines.push(
      `- Cold start: ${startupResults[0].iterations} freshly spawned processes per engine, no warmup discarded — a discarded warmup would warm exactly what is being measured`,
    );
  }
  lines.push(
    '- Text Measure is accumulated inside the measurement module (word-wrap + glyph widths); Canvas Draw has that time subtracted back out, so the phases are additive',
  );
  lines.push(
    '- The line cache is cleared before every iteration, so each render pays the full layout cost as it would for a unique title',
  );
  lines.push('');

  lines.push('## OG Engine Results');
  lines.push('');
  lines.push('| Scenario | Text Measure (P50) | Canvas Draw (P50) | PNG Encode (P50) | Full Pipeline (P50) | Full Pipeline (P95) |');
  lines.push('|---|---|---|---|---|---|');

  for (const r of ogResults) {
    lines.push(
      `| ${r.scenario.name} | ${formatMs(r.stats.textMeasure.p50)} | ${formatMs(r.stats.canvasDraw.p50)} | ${formatMs(r.stats.pngEncode.p50)} | **${formatMs(r.stats.fullPipeline.p50)}** | ${formatMs(r.stats.fullPipeline.p95)} |`,
    );
  }

  lines.push('');
  lines.push('### Text-measurement provenance');
  lines.push('');
  lines.push('| Scenario | Measure calls / render | Served from cache / render |');
  lines.push('|---|---|---|');
  for (const r of ogResults) {
    lines.push(
      `| ${r.scenario.name} | ${r.measureCallsPerRender.toFixed(1)} | ${r.measureCacheHitsPerRender.toFixed(1)} |`,
    );
  }
  lines.push('');

  if (puppeteerResults.length > 0) {
    lines.push('## Puppeteer Baseline');
    lines.push('');
    lines.push('| Scenario | Warm P50 | Warm P95 | Cold P50 | Cold P95 |');
    lines.push('|---|---|---|---|---|');

    for (const r of puppeteerResults) {
      lines.push(
        `| ${r.scenarioName} | **${formatMs(r.warm.stats.p50)}** | ${formatMs(r.warm.stats.p95)} | ${formatMs(r.cold.stats.p50)} | ${formatMs(r.cold.stats.p95)} |`,
      );
    }

    lines.push('');

    lines.push('## Speedup Comparison');
    lines.push('');
    lines.push('| Scenario | OG Engine (P50) | Puppeteer Warm (P50) | Speedup |');
    lines.push('|---|---|---|---|');

    for (const pr of puppeteerResults) {
      const ogr = ogResults.find((o) => o.scenario.slug === pr.scenarioSlug);
      if (ogr) {
        const speedup = (pr.warm.stats.p50 / ogr.stats.fullPipeline.p50).toFixed(0);
        lines.push(
          `| ${pr.scenarioName} | **${formatMs(ogr.stats.fullPipeline.p50)}** | ${formatMs(pr.warm.stats.p50)} | **${speedup}x** |`,
        );
      }
    }

    lines.push('');
  }

  if (startupResults.length > 0) {
    lines.push('## Cold Start');
    lines.push('');
    lines.push(
      'Time from process spawn to an image in hand, in a process that did not exist when the',
      'clock started. This is a different measurement from the Puppeteer cold figure above,',
      'which launches a browser from inside a process that has been running for minutes with',
      'Puppeteer already imported.',
    );
    lines.push('');
    lines.push(...startupTable(startupResults));
    lines.push('');
    lines.push(...startupNotes(startupResults));
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('*Generated by `bun run bench:full`. See `benchmarks/README.md` for methodology.*');

  const path = join(RESULTS_DIR, `${today()}-report.md`);
  await writeFile(path, lines.join('\n'));
  return path;
}
