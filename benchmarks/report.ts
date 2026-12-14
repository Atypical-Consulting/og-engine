import { writeFile, mkdir } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import type { ScenarioResult } from './run';
import type { PuppeteerResult } from './puppeteer-baseline';
import type { MemoryResult } from './memory';
import type { MachineInfo } from './machine-info';
import { MB, formatMb } from './rss';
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
  memoryResults: MemoryResult[] = [],
): Promise<string> {
  await mkdir(RESULTS_DIR, { recursive: true });

  const data = {
    machine,
    methodology: {
      ogEngine: { iterations: 1000, warmup: 50 },
      puppeteer: { warmIterations: 50, coldIterations: 10, warmup: 5 },
    },
    memory: memoryResults,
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
  memoryResults: MemoryResult[] = [],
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
  lines.push('');
  lines.push('## Methodology');
  lines.push('');
  lines.push('- OG Engine: 1000 iterations per scenario, 50 warmup (discarded)');
  lines.push('- Puppeteer warm: 50 iterations, browser reused, 5 warmup');
  lines.push('- Puppeteer cold: 10 iterations, fresh browser per render');
  lines.push('- All times in milliseconds');
  if (memoryResults.length > 0) {
    lines.push(
      '- Memory: resident set sampled with `ps` every 5ms from outside the measured process, so a blocked event loop cannot hide the peak',
    );
    lines.push(
      '- Memory floor: median RSS over an 800ms idle window after warmup and a forced collection',
    );
    lines.push(
      '- Memory per render: median over 20 single-render probes, each taking its own floor immediately beforehand',
    );
  }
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

  if (memoryResults.length > 0) {
    lines.push('## Memory');
    lines.push('');
    lines.push(
      '| Engine | Scenario | Floor (warm, idle) | Floor, largest single process | Per render (median) | Per render (max) | Sustained peak | Settled after batch | Processes at peak |',
    );
    lines.push('|---|---|---|---|---|---|---|---|---|');

    for (const r of memoryResults) {
      lines.push(
        `| ${r.engine} | ${r.scenarioName} | **${formatMb(r.floorBytes)}** | ${formatMb(r.floorLargestProcessBytes)} | **${formatMb(r.perRenderBytes)}** | ${formatMb(r.perRenderMaxBytes)} | ${formatMb(r.sustainedPeakBytes)} | ${formatMb(r.settledBytes)} | ${r.peakProcessCount} |`,
      );
    }

    lines.push('');
    lines.push('Reading these figures:');
    lines.push('');
    lines.push(
      '- **Floor** is the resident set with the engine loaded, warm, collected and idle — the fixed cost of being ready to serve. For both engines it dominates the per-render cost by two orders of magnitude. **Size a deployment from this column.**',
    );
    lines.push(
      '- **Per render** is growth over the floor caused by exactly one render, measured one render at a time with a forced collection before each. Measuring it over a batch instead produces a collector backlog divided by a render count, which is not a per-render cost — an earlier version of this harness reported 451 MB per render for a 2.88 MB framebuffer that way.',
    );
    lines.push(
      '- **Sustained peak** is where RSS actually goes when renders arrive flat out and the collector falls behind. It is not divisible by the render count, and it is the number that decides whether a container OOMs.',
    );
    lines.push(
      "- **Processes at peak** above 1 means shared pages are counted once per process, so the floor is an upper bound on that engine's unique footprint. Chrome forks renderer, GPU and utility processes; og-engine does not. The **largest single process** column is the matching lower bound: the truth is between the two, and for a single-process engine they are the same number. Reported both ways rather than guessing at a correction, because the double counting runs in og-engine's favour and we would rather it be visible.",
    );
    lines.push(
      '- **Settled after batch** against floor is the accumulation check. RSS is not expected to fall back exactly: an allocator that frees pages without returning them to the OS keeps RSS flat, and `@napi-rs/canvas` holds pixel buffers outside the JS heap where the collector cannot reach them.',
    );

    for (const r of memoryResults) {
      lines.push('');
      lines.push(
        `*${r.engine} · ${r.scenarioName}: per-render figure is the median of ${r.probeCount} single-render probes against a ${(r.framebufferBytes / MB).toFixed(2)} MB RGBA framebuffer for the output dimensions; sustained peak is over ${r.sustainedRenders} renders. ${r.bytesOut.toLocaleString()} bytes of image output actually produced.*`,
      );
    }

    lines.push('');
    lines.push(
      '**Not measured here:** concurrent HTTP request handling. This harness exercises the render path in-process, not the Hono server, its queueing, or its event-loop behaviour under real traffic. No concurrency figure on the site is sourced to this benchmark.',
    );
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('*Generated by `bun run bench:full`. See `benchmarks/README.md` for methodology.*');

  const path = join(RESULTS_DIR, `${today()}-report.md`);
  await writeFile(path, lines.join('\n'));
  return path;
}
