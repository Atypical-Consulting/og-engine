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

### Memory

Resident footprint for both engines, reported in three parts:

| Figure | What it is |
|--------|-----------|
| **Floor** | RSS with the engine loaded, warm, collected and idle — the fixed cost of being ready to serve. **Size a deployment from this.** |
| **Per render** | Growth over the floor caused by exactly one render, measured one render at a time with a forced collection before each |
| **Sustained peak** | Where RSS goes with renders arriving flat out and the collector behind. Not divisible by the render count |

Two measurement traps this harness exists to avoid, both of which produce
confident numbers that are wrong by two orders of magnitude:

- **Sampling from inside the measured process.** `renderCard` is synchronous
  end to end — `canvas.toBuffer()` encodes the PNG on the calling thread — so an
  in-process `setInterval` cannot fire while the allocation it is meant to
  observe is live, and samples only the troughs between renders. Chrome fails
  the same test from the other side: it is a separate process tree, so the
  benchmark's own `process.memoryUsage()` never sees it at all. Both are sampled
  with `ps` from a process that is not doing the work.
- **Dividing a batch by its render count.** An earlier version of this harness
  rendered 200 times in a loop and called peak-minus-baseline the per-render
  cost. That reported 451 MB per render against a 2.88 MB framebuffer, because a
  tight render loop never yields long enough for the collector to keep up. What
  it measured was a GC backlog. Hence the single-render probes.

Summing per-process RSS counts a shared page once per process that maps it, so
for Chrome's ~19-process tree the floor is an upper bound. The report publishes
the largest single process alongside it as the matching lower bound rather than
guessing at a correction — the double counting runs in og-engine's favour.

**Not measured:** concurrent HTTP request handling. This exercises the render
path in-process, not the Hono server under real traffic. No concurrency figure
anywhere in this project is sourced to it.

## Methodology

- **OG Engine:** 1000 iterations per scenario, 50 warmup (discarded)
- **Puppeteer warm:** 50 iterations, browser reused, 5 warmup
- **Puppeteer cold:** 10 iterations, fresh browser per render
- **Memory:** RSS sampled every 5ms via `ps` from outside the measured process;
  floor is the median over an 800ms idle window after a forced collection;
  per-render is the median of 20 single-render probes
- All times measured with `performance.now()`
- Machine info captured in every report

## Scenarios

| Scenario | Description |
|----------|-------------|
| Baseline | Short title, OG format (1200x630), Outfit font |
| Long text | 150+ char title causing overflow, OG format |
| Story | Long text, Story format (1080x1920) |
| CJK | Japanese text, OG format, Noto Sans JP |

## Output

- `results/YYYY-MM-DD-report.md` — human-readable report (committed)
- `results/YYYY-MM-DD-raw.json` — full raw timings (gitignored, for audit)

## Running Individual Benchmarks

```bash
# OG Engine only
bun run benchmarks/run.ts

# Puppeteer only
bun run benchmarks/puppeteer-baseline.ts

# Memory only (both engines)
bun run bench:memory

# Memory, og-engine only — no Chrome binary needed
BENCH_MEMORY_SKIP_PUPPETEER=1 bun run bench:memory
```

`bench:memory` needs `ps`, so it runs on macOS and Linux but not on Windows
without a POSIX layer.
