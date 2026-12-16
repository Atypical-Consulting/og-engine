import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { batchRoute } from '../src/api/batch';
import { registerFonts } from '../src/engine/fonts';
import { getMachineInfo } from './machine-info';
import { computeStats, formatMs, type Stats } from './stats';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', 'fonts');
const RESULTS_DIR = join(__dirname, 'results');

const WARMUP = 3;

// `batchSchema` caps `items` at 50 (src/schemas/request.ts:89), so 50 is the
// largest batch the route will accept. Sizes above that return 400 and cannot
// be measured.
const SIZES: { items: number; iterations: number }[] = [
  { items: 1, iterations: 20 },
  { items: 10, iterations: 20 },
  { items: 25, iterations: 10 },
  { items: 50, iterations: 10 },
];

const app = new Hono();
app.route('/', batchRoute);

/** One item per index, matching the `Baseline (og, 1 line, Outfit)` scenario in scenarios.ts. */
function buildItems(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    format: 'og',
    title: `Hello, OG Engine ${i + 1}`,
    description: 'Generated without a browser.',
    author: 'OG Engine',
    tag: 'Benchmark',
    style: { accent: '#38ef7d', layout: 'left', titleSize: 48, descSize: 22, gradient: 'void', font: 'Outfit' },
  }));
}

async function postBatch(count: number): Promise<{ serverMs: number; wallMs: number; bytes: number }> {
  const body = JSON.stringify({ items: buildItems(count) });
  const t0 = performance.now();
  const res = await app.request('/render/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  const buf = await res.arrayBuffer();
  const wallMs = performance.now() - t0;

  if (res.status !== 200) {
    throw new Error(`batch of ${count} returned ${res.status}: ${new TextDecoder().decode(buf).slice(0, 200)}`);
  }
  const header = res.headers.get('X-Render-Time-Ms');
  if (!header) throw new Error('batch response carried no X-Render-Time-Ms header');

  return { serverMs: Number(header), wallMs, bytes: buf.byteLength };
}

export interface BatchSizeResult {
  items: number;
  iterations: number;
  server: Stats;
  wall: Stats;
  perImageP50: number;
  zipBytes: number;
}

export async function runBatchBenchmarks(): Promise<BatchSizeResult[]> {
  await registerFonts(FONTS_DIR);

  const results: BatchSizeResult[] = [];

  for (const { items, iterations } of SIZES) {
    process.stdout.write(`  ${items} image${items === 1 ? '' : 's'}...`);

    for (let i = 0; i < WARMUP; i++) await postBatch(items);

    const server: number[] = [];
    const wall: number[] = [];
    let zipBytes = 0;
    for (let i = 0; i < iterations; i++) {
      const r = await postBatch(items);
      server.push(r.serverMs);
      wall.push(r.wallMs);
      zipBytes = r.bytes;
    }

    const serverStats = computeStats(server);
    const result: BatchSizeResult = {
      items,
      iterations,
      server: serverStats,
      wall: computeStats(wall),
      perImageP50: serverStats.p50 / items,
      zipBytes,
    };
    console.log(` ${formatMs(serverStats.p50)} (P50 server, ${formatMs(result.perImageP50)}/image)`);
    results.push(result);
  }

  return results;
}

function buildReport(results: BatchSizeResult[]): string {
  const m = getMachineInfo();
  const date = m.timestamp.slice(0, 10);

  const rows = results
    .map(
      (r) =>
        `| ${r.items} | **${formatMs(r.server.p50)}** | ${formatMs(r.server.p95)} | ${formatMs(r.wall.p50)} | ${formatMs(r.perImageP50)} | ${r.iterations} |`,
    )
    .join('\n');

  return `# OG Engine — Batch Rendering Benchmark

Generated: ${m.timestamp}

## Machine

| Field | Value |
|---|---|
| OS | ${m.os} |
| CPU | ${m.cpu} |
| Cores | ${m.cores} |
| RAM | ${m.ram} |
| Bun | ${m.bunVersion} |
| @napi-rs/canvas | ${m.canvasVersion} |

## Results

Server time is the \`X-Render-Time-Ms\` response header, which the route measures
across all renders plus the ZIP build (src/api/batch.ts:38,70). Wall time adds
Hono request handling and response buffering.

| Items | Server (P50) | Server (P95) | Wall (P50) | Per image (P50) | Iterations |
|---|---|---|---|---|---|
${rows}

## Methodology

- Every item is the \`Baseline (og, 1 line, Outfit)\` scenario from \`scenarios.ts\`, so
  per-image cost is comparable to the single-render phase breakdown.
- ${WARMUP} warmup batches per size, discarded.
- The route is driven in-process via \`app.request()\` — no network, no auth
  middleware, no rate limiter. This measures render + ZIP, not HTTP transport.
- \`batchSchema\` caps \`items\` at 50 (\`src/schemas/request.ts:89\`). Batch sizes
  above 50 return \`400 invalid_request\` and are not measurable.

## Run It Yourself

\`\`\`bash
bun run fonts:download
bun run bench:batch
\`\`\`

Results are written to \`benchmarks/results/${date}-batch.md\`.
`;
}

// Allow direct execution
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log('\nOG Engine Batch Benchmark\n');
  const results = await runBatchBenchmarks();

  const report = buildReport(results);
  const date = new Date().toISOString().slice(0, 10);
  const path = join(RESULTS_DIR, `${date}-batch.md`);
  writeFileSync(path, report);
  console.log(`\nReport written to ${path}\n`);
}
