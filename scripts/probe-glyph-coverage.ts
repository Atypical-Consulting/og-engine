/**
 * Glyph coverage + rasterization probe for the fonts actually present in this
 * environment. Built to be run *inside the production container*:
 *
 *   docker build -t og-engine:probe .
 *   docker run --rm -v "$PWD/out:/out" og-engine:probe \
 *     bun run scripts/probe-glyph-coverage.ts /out/probe.png
 *
 * A render on the macOS host proves nothing — the host has an OS font stack
 * that `oven/bun:1` does not. Only the container answers the question.
 *
 * Reports, per codepoint:
 *   - how many of the bundled font files have a glyph for it (cmap coverage)
 *   - whether the canvas actually puts ink on the page for it, and whether that
 *     ink differs from a deliberately-unmapped control codepoint (i.e. not `▯`)
 *
 * Exits non-zero if any required codepoint has no glyph source or rasterizes
 * identically to the tofu control.
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { filesCoveringCodepoint, listFontFiles } from '../src/engine/font-coverage';
import { registerFonts } from '../src/engine/fonts';

const FONTS_DIR = join(import.meta.dir, '..', 'fonts');
const OUT_PATH = process.argv[2] ?? join(import.meta.dir, '..', 'out', 'glyph-probe.png');

/** Plane-15 private use. No real font maps this; it is the "no glyph" control. */
const TOFU_CONTROL = 0xf0000;

interface Probe {
  cp: number;
  label: string;
  /** Required = the probe fails if this codepoint has no glyph or draws tofu. */
  required: boolean;
  where: string;
}

const PROBES: Probe[] = [
  { cp: 0x1f4c5, label: '📅 U+1F4C5', required: true, where: 'event template date row' },
  { cp: 0x1f4cd, label: '📍 U+1F4CD', required: true, where: 'event template location row' },
  { cp: 0x2605, label: '★ U+2605', required: true, where: 'event.ts speaker, github-repo.ts stars' },
  { cp: 0x2713, label: '✓ U+2713', required: true, where: 'pricing template feature list' },
  { cp: 0x0041, label: 'A U+0041', required: true, where: 'control — must always work' },
  { cp: TOFU_CONTROL, label: '▯ U+F0000', required: false, where: 'control — must never work' },
];

/** Count of non-transparent pixels, plus a hash of the pixel buffer. */
function renderGlyph(cp: number, fontFamily: string): { ink: number; hash: string } {
  const canvas = createCanvas(140, 140);
  const ctx = canvas.getContext('2d');
  ctx.font = `100px ${fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(String.fromCodePoint(cp), 10, 70);

  const { data } = ctx.getImageData(0, 0, 140, 140);
  let ink = 0;
  let hash = 2166136261;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 0) ink++;
    hash = Math.imul(hash ^ data[i + 3], 16777619);
  }

  return { ink, hash: (hash >>> 0).toString(16) };
}

async function main() {
  const loaded = await registerFonts(FONTS_DIR);
  const totalFiles = (await listFontFiles(FONTS_DIR)).length;
  const family = 'Outfit'; // the default family, i.e. what a caller gets by default

  console.log(`\nfonts dir : ${FONTS_DIR}`);
  console.log(`font files: ${totalFiles}`);
  console.log(`families  : ${loaded.length} selectable`);
  console.log(`probing with font-family: ${family}\n`);

  const control = renderGlyph(TOFU_CONTROL, family);
  console.log(`tofu control U+F0000 → ink=${control.ink} hash=${control.hash}\n`);

  const rows: string[] = [];
  let failures = 0;

  for (const probe of PROBES) {
    const covering = await filesCoveringCodepoint(FONTS_DIR, probe.cp);
    const { ink, hash } = renderGlyph(probe.cp, family);
    const isTofu = hash === control.hash;
    const drawn = ink > 0 && !isTofu;

    const verdict = drawn ? 'GLYPH' : isTofu ? 'TOFU' : 'BLANK';
    rows.push(
      `${probe.label.padEnd(12)} | ${String(covering.length).padStart(3)}/${totalFiles} files | ink=${String(ink).padStart(5)} | ${verdict.padEnd(5)} | ${probe.where}`,
    );

    if (covering.length > 0 && covering.length <= 6) {
      rows.push(`${''.padEnd(12)} |   covered by: ${covering.map((p) => p.split('/').pop()).join(', ')}`);
    }

    if (probe.required && !drawn) failures++;
    if (!probe.required && drawn) {
      rows.push(`${''.padEnd(12)} |   WARNING: control codepoint drew a glyph — tofu detection is unreliable here`);
    }
  }

  console.log(rows.join('\n'));

  // Visual artifact: the same glyphs drawn large, so a human can confirm by eye.
  const canvas = createCanvas(1200, 300);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b0f19';
  ctx.fillRect(0, 0, 1200, 300);
  ctx.fillStyle = '#ffffff';
  ctx.font = `28px ${family}`;
  ctx.fillText('Glyph probe — rendered inside this image', 40, 60);
  ctx.font = `90px ${family}`;
  ctx.fillText('📅 📍 ★ ✓ A \u{F0000}', 40, 180);
  ctx.font = `20px ${family}`;
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.fillText('expected: calendar, pin, star, check, A, then one tofu/blank', 40, 240);

  await writeFile(OUT_PATH, canvas.toBuffer('image/png'));
  console.log(`\nwrote ${OUT_PATH}`);

  if (failures > 0) {
    console.error(`\nFAIL: ${failures} required codepoint(s) have no usable glyph.`);
    process.exit(1);
  }
  console.log('\nPASS: every required codepoint rasterized to a real glyph.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
