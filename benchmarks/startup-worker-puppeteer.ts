/**
 * Cold-start probe for Puppeteer.
 *
 * The mirror of `startup-worker-og.ts`: same runtime, same spawn mechanism, same
 * epoch-denominated marks, same definition of done — a process that did not
 * exist a moment ago now has a rendered PNG in hand.
 *
 * ## Why this is not the same as the existing cold figure
 *
 * `puppeteer-baseline.ts` already reports a 657.55ms cold P50, but it measures
 * `launch -> screenshot -> close` from inside a process that has been running
 * for minutes and has already imported Puppeteer. That is a *browser* cold start
 * inside a warm process. A serverless invocation pays for the process too. The
 * difference is the `Runtime boot` and `Module load` rows below, and until this
 * file existed we had no figure for either side of them.
 *
 * `browser.close()` is deliberately outside the measured window. Shutdown is not
 * start-up, and charging Chrome for it would overstate the gap.
 *
 * Usage: bun benchmarks/startup-worker-puppeteer.ts <scenario-slug> <out.json>
 */

import { writeFileSync } from 'node:fs';
import type { StartupWorkerResult } from './startup-protocol';

/** Epoch milliseconds, at `performance.now()` resolution. */
function mark(): number {
  return performance.timeOrigin + performance.now();
}

const workerEntry = mark();

const [slug, outPath] = process.argv.slice(2);
if (!slug || !outPath) {
  throw new Error('usage: startup-worker-puppeteer.ts <scenario-slug> <out.json>');
}

// ── Module load ───────────────────────────────────────────────────────────────
const moduleLoadStart = mark();
const [{ default: puppeteer }, { SCENARIOS, puppeteerHtml }] = await Promise.all([
  import('puppeteer'),
  import('./scenarios'),
]);
const moduleLoadEnd = mark();

const scenario = SCENARIOS.find((s) => s.slug === slug);
if (!scenario) throw new Error(`unknown scenario: ${slug}`);
const html = puppeteerHtml(scenario.options.title, scenario.options.description);

// ── Browser launch ────────────────────────────────────────────────────────────
// The row that has no counterpart on our side at all. `registerFonts` is the
// nearest thing we pay, and the report puts them side by side for that reason.
const launchStart = mark();
const browser = await puppeteer.launch({ headless: true });
const launchEnd = mark();

// ── First render ──────────────────────────────────────────────────────────────
// Same work as `puppeteer-baseline.ts` does per warm iteration, so the cost of a
// browser's *first* page is directly comparable to its steady-state page cost.
const renderStart = mark();
const page = await browser.newPage();
await page.setViewport({ width: 1200, height: 630 });
await page.setContent(html, { waitUntil: 'load' });
const screenshot = await page.screenshot({ type: 'png' });
const renderEnd = mark();

await page.close();
await browser.close();

if (screenshot.byteLength === 0) {
  throw new Error('cold render produced no PNG bytes — the measurement would be meaningless');
}

const workerResult: StartupWorkerResult = {
  engine: 'puppeteer',
  scenarioSlug: slug,
  timeOrigin: performance.timeOrigin,
  workerEntry,
  phases: [
    { name: 'Module load', start: moduleLoadStart, end: moduleLoadEnd },
    { name: 'Browser launch', start: launchStart, end: launchEnd },
    { name: 'First render', start: renderStart, end: renderEnd },
  ],
  readyAt: renderEnd,
  bytesOut: screenshot.byteLength,
  width: 1200,
  height: 630,
};

writeFileSync(outPath, JSON.stringify(workerResult));
