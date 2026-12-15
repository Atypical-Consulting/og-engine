/**
 * Cold-start probe for OG Engine.
 *
 * One process, one measurement: this file is spawned fresh by `startup.ts` for
 * every iteration, because a cold start is by definition something a process
 * can only do once. Anything reused between iterations — a warm module cache, a
 * registered font, a JIT-compiled render path — is the thing being measured, so
 * it cannot survive into the next sample.
 *
 * ## Why the phases are dynamic imports
 *
 * A static `import { renderCard } from '../src/engine/renderer'` is hoisted and
 * resolved before the first line of this file runs, which would put the entire
 * module-load cost — including dlopen of the `@napi-rs/canvas` native binding —
 * inside the interpreter-boot figure where it is invisible. Importing inside the
 * measured window is the only way to attribute it. The cost is real either way;
 * this just decides whether the report can see it.
 *
 * ## What the phase boundaries mean
 *
 * `performance.timeOrigin` is epoch milliseconds at JS-runtime init, so the
 * parent can subtract its own pre-spawn timestamp and recover the `exec` + dyld
 * cost that nothing inside this process can observe. Every mark written here is
 * `timeOrigin + performance.now()`: sub-millisecond resolution, but denominated
 * in an epoch both processes agree on.
 *
 * Usage: bun benchmarks/startup-worker-og.ts <scenario-slug> <out.json>
 */

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StartupWorkerResult } from './startup-protocol';

/** Epoch milliseconds, at `performance.now()` resolution. */
function mark(): number {
  return performance.timeOrigin + performance.now();
}

const workerEntry = mark();

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', 'fonts');

const [slug, outPath] = process.argv.slice(2);
if (!slug || !outPath) {
  throw new Error('usage: startup-worker-og.ts <scenario-slug> <out.json>');
}

// ── Module load ───────────────────────────────────────────────────────────────
// Scenario definitions come in with the engine rather than before it: `scenarios`
// imports `RenderOptions` as a type only, so pulling it in early would not
// pre-warm the native binding, and keeping all three together matches what a
// server's entrypoint actually pays for.
const moduleLoadStart = mark();
const [{ registerFonts }, { renderCard }, { SCENARIOS }] = await Promise.all([
  import('../src/engine/fonts'),
  import('../src/engine/renderer'),
  import('./scenarios'),
]);
const moduleLoadEnd = mark();

const scenario = SCENARIOS.find((s) => s.slug === slug);
if (!scenario) throw new Error(`unknown scenario: ${slug}`);

// ── Font registration ─────────────────────────────────────────────────────────
// This is the "font cache" cost. A production container pays it once at boot,
// before the first request, which is exactly where it sits here.
const fontsStart = mark();
await registerFonts(FONTS_DIR);
const fontsEnd = mark();

// ── First render ──────────────────────────────────────────────────────────────
// The first render in a process is not the published 21.57ms P50: it pays for
// JIT compilation of the render path and for faulting in the glyphs it touches.
// Reported as its own phase precisely so the gap against the warm figure is
// visible instead of averaged away.
const renderStart = mark();
const result = await renderCard({ ...scenario.options, timing: false });
const renderEnd = mark();

if (result.buffer.byteLength === 0) {
  throw new Error('cold render produced no PNG bytes — the measurement would be meaningless');
}

const workerResult: StartupWorkerResult = {
  engine: 'og-engine',
  scenarioSlug: slug,
  timeOrigin: performance.timeOrigin,
  workerEntry,
  phases: [
    { name: 'Module load', start: moduleLoadStart, end: moduleLoadEnd },
    { name: 'Font registration', start: fontsStart, end: fontsEnd },
    { name: 'First render', start: renderStart, end: renderEnd },
  ],
  readyAt: renderEnd,
  bytesOut: result.buffer.byteLength,
  width: result.width,
  height: result.height,
};

writeFileSync(outPath, JSON.stringify(workerResult));
