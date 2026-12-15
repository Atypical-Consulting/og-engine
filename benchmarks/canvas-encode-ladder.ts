/**
 * @napi-rs/canvas PNG encode ladder — ATY-397.
 *
 * Deliberately self-contained: it imports nothing from src/, so it can be
 * dropped into a throwaway directory where a single, arbitrary version of
 * @napi-rs/canvas has been installed. That is what makes a version ladder
 * possible — each rung is a separate install, same script, same content.
 *
 * Content mirrors what the default template actually draws (a two-stop linear
 * gradient background plus text), because the 1.0.12 regression shows up on
 * gradient fills specifically.
 *
 * Usage: bun run canvas-encode-ladder.ts [iterations]
 * Emits one line of JSON on stdout so a CI step can collect rungs.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';

const W = 1200;
const H = 630;
const ITERATIONS = Number(process.argv[2] ?? 60);
const WARMUP = 5;

function drawCard(ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>) {
  const bg = ctx.createLinearGradient(0, 0, W * 0.3, H);
  bg.addColorStop(0, '#0f172a');
  bg.addColorStop(1, '#4338ca');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 64px sans-serif';
  ctx.fillText('Ship OG images in one API call', 80, 260);

  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.font = '32px sans-serif';
  ctx.fillText('1200x630 - PNG - measured, not estimated', 80, 330);

  ctx.fillStyle = '#22d3ee';
  ctx.fillRect(80, 420, 180, 8);
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] as number;
}

function measure(mime: 'image/png' | 'image/webp'): { p50: number; p95: number; bytes: number } {
  const canvas = createCanvas(W, H);
  drawCard(canvas.getContext('2d'));

  for (let i = 0; i < WARMUP; i++) canvas.toBuffer(mime);

  const samples: number[] = [];
  let bytes = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    const buf = canvas.toBuffer(mime);
    samples.push(performance.now() - t0);
    bytes = buf.length;
  }
  samples.sort((a, b) => a - b);
  return { p50: percentile(samples, 50), p95: percentile(samples, 95), bytes };
}

// The installed version, not the requested range — the whole point of the ladder.
const installed = JSON.parse(
  readFileSync(join(process.cwd(), 'node_modules/@napi-rs/canvas/package.json'), 'utf8'),
).version as string;

console.log(
  JSON.stringify({
    version: installed,
    platform: `${process.platform}/${process.arch}`,
    iterations: ITERATIONS,
    png: measure('image/png'),
    webp: measure('image/webp'),
  }),
);
