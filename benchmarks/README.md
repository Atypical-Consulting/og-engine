# OG Engine Benchmarks

Reproducible performance benchmarks comparing OG Engine against Puppeteer.

## Quick Start

```bash
# Download fonts first (if not already done)
bun run fonts:download

# Run the full benchmark suite
bun run bench:full
```

## What It Measures

### OG Engine — Phase Breakdown

Each render is broken into three phases:

| Phase | What it does |
|-------|-------------|
| **Text measurement** | `measureLines()` — word-wrap computation |
| **Canvas draw** | Gradient, grid, glow, text, decorations |
| **PNG encode** | `canvas.toBuffer('image/png')` |
| **Full pipeline** | All three combined (= real API response time) |

### Puppeteer Baseline

Same content rendered via headless Chrome for apples-to-apples comparison:

- **Warm:** Browser reused between renders (best case for Puppeteer)
- **Cold:** Fresh browser launch per render (realistic for serverless)

### Cold Start

`bun run bench:startup` measures time from **process spawn to an image in hand**, for a
process that did not exist when the clock started. This is not the same thing as the
Puppeteer "cold" figure above: that one launches a browser from inside a process which has
been running for minutes with Puppeteer already imported. A serverless invocation, a
scaled-up container or a restarted machine pays for the process too, and nothing in
`benchmarks/` measured that for either engine until this harness existed.

Both engines are spawned the same way, under the same Bun binary, with the same scenario,
so the runtime-boot row is a shared constant rather than a variable. The run reports a
decomposition rather than one number, because a single total cannot say *where* the
difference comes from:

| Row | OG Engine | Puppeteer |
|---|---|---|
| **Spawn → runtime ready** | `exec`, dyld, interpreter init — timestamped by the parent, because nothing inside the child can observe it | same |
| **Module load** | transpile `src/`, `dlopen` the `@napi-rs/canvas` binding | resolve and load `puppeteer` |
| **Launch / font registration** | read TTFs off disk, register with `@napi-rs/canvas` | `puppeteer.launch()` |
| **First render** | first `renderCard` — pays JIT and glyph faulting, so it is *not* the published steady-state P50 | first `newPage` → `screenshot` |
| **Unattributed** | total minus boot minus all phases, published so a broken decomposition is visible | same |

It does **not** measure container cold start (no image pull, no kernel boot — the machine
is warm and Chrome is already on disk), per-request latency, or CPU seconds. No figure it
produces can source a "less CPU" claim.

## Methodology

- **OG Engine:** 1000 iterations per scenario, 50 warmup (discarded)
- **Puppeteer warm:** 50 iterations, browser reused, 5 warmup
- **Puppeteer cold:** 10 iterations, fresh browser per render
- **Cold start:** 20 freshly spawned processes per engine, **no warmup discarded** — a
  discarded warmup would warm exactly what is being measured. Override with
  `BENCH_STARTUP_ITERATIONS` for a smoke test; published reports use the default.
- All times measured with `performance.now()`; cross-process marks use
  `performance.timeOrigin + performance.now()` so parent and child timestamps subtract
  directly
- Machine info captured in every report

## Scenarios

| Scenario | Description |
|----------|-------------|
| Baseline | Short title, OG format (1200x630), Outfit font |
| Long text | 150+ char title causing overflow, OG format |
| Story | Long text, Story format (1080x1920) |
| CJK | Japanese text, OG format, Noto Sans JP |

### Batch Throughput

`bun run bench:batch` drives the real `/render/batch` route in-process via
`app.request()` and records the `X-Render-Time-Ms` the route itself reports, so the
figure is the same one a caller sees. It is what `/guides/batch-rendering/` cites.

- Sizes: 1, 10, 25, 50 items. `batchSchema` caps `items` at 50
  (`src/schemas/request.ts:89`) — 51 or more returns `400 invalid_request`, so larger
  batches are not measurable.
- 3 warmup batches per size, discarded.
- Every item is the `Baseline (og, 1 line, Outfit)` scenario, so per-image cost is
  directly comparable to the single-render phase breakdown.

## Output

- `results/YYYY-MM-DD-report.md` — human-readable report (committed)
- `results/YYYY-MM-DD-batch.md` — batch throughput report (committed)
- `results/YYYY-MM-DD-startup.md` — cold start report (committed)
- `results/YYYY-MM-DD-raw.json` — full raw timings (gitignored, for audit)

## Running Individual Benchmarks

```bash
# OG Engine only
bun run benchmarks/run.ts

# Puppeteer only
bun run benchmarks/puppeteer-baseline.ts

# Batch throughput only
bun run benchmarks/batch.ts

# Cold start only (needs Chrome for the Puppeteer side)
bun run benchmarks/startup.ts
```
