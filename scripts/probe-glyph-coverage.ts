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
import { fontFamilyStack } from '../src/engine/font-catalog';
import { filesCoveringCodepoint, listFontFiles } from '../src/engine/font-coverage';
import { registerFonts } from '../src/engine/fonts';

const FONTS_DIR = join(import.meta.dir, '..', 'fonts');
const OUT_PATH = process.argv[2] ?? join(import.meta.dir, '..', 'out', 'glyph-probe.png');

/** Plane-15 private use. No real font maps this; it is the "no glyph" control. */
const TOFU_CONTROL = 0xf0000;

/**
 * - `required`     — the probe FAILS the job if this draws tofu under the stack
 *                    the renderer actually ships. These are the codepoints a
 *                    built-in template hardcodes.
 * - `informational` — measured and reported, never fails. Used for the
 *                    multilingual claim: GLYPH_FALLBACK_CHAIN deliberately
 *                    excludes the CJK/Arabic families, so tofu under the
 *                    default Latin family is the *documented* behaviour, not a
 *                    regression. The `direct` column is the interesting one —
 *                    it says whether `style.font: "Noto Sans JP"` works.
 * - `control`      — the deliberately-unmapped codepoint the others are
 *                    compared against.
 */
type ProbeKind = 'required' | 'informational' | 'control';

interface Probe {
  cp: number;
  label: string;
  kind: ProbeKind;
  where: string;
  /**
   * A family that does cover this codepoint, named explicitly. Separates
   * "the renderer cannot rasterize this font" from "the renderer will not fall
   * back to it" — two diagnoses with opposite fixes.
   */
  coveringFamily?: string;
}

const PROBES: Probe[] = [
  {
    cp: 0x1f4c5,
    label: '📅 U+1F4C5',
    kind: 'required',
    where: 'event template date row',
    coveringFamily: '"Noto Color Emoji"',
  },
  {
    cp: 0x1f4cd,
    label: '📍 U+1F4CD',
    kind: 'required',
    where: 'event template location row',
    coveringFamily: '"Noto Color Emoji"',
  },
  {
    cp: 0x2605,
    label: '★ U+2605',
    kind: 'required',
    where: 'event.ts speaker, github-repo.ts stars',
    coveringFamily: 'Inter',
  },
  { cp: 0x2713, label: '✓ U+2713', kind: 'required', where: 'pricing template feature list', coveringFamily: 'Outfit' },
  { cp: 0x0041, label: 'A U+0041', kind: 'required', where: 'control — must always work', coveringFamily: 'Outfit' },

  // Consequence 3 on ATY-240: the docs claim CJK and Arabic "render correctly
  // from the bundled Noto fonts". Those are separate *families*, and the
  // fallback chain does not include them, so a caller who leaves `style.font`
  // at the Latin default should get tofu. Measure it rather than assume it.
  {
    cp: 0x65e5,
    label: '日 U+65E5',
    kind: 'informational',
    where: 'Japanese — docs multilingual claim',
    coveringFamily: '"Noto Sans JP"',
  },
  {
    cp: 0x4e2d,
    label: '中 U+4E2D',
    kind: 'informational',
    where: 'Simplified Chinese — docs multilingual claim',
    coveringFamily: '"Noto Sans SC"',
  },
  {
    cp: 0xd55c,
    label: '한 U+D55C',
    kind: 'informational',
    where: 'Korean — docs multilingual claim',
    coveringFamily: '"Noto Sans KR"',
  },
  {
    cp: 0x0639,
    label: 'ع U+0639',
    kind: 'informational',
    where: 'Arabic — docs multilingual claim',
    coveringFamily: '"Noto Sans Arabic"',
  },

  { cp: TOFU_CONTROL, label: '▯ U+F0000', kind: 'control', where: 'control — must never work' },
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

  const verdictOf = (r: { ink: number; hash: string }) =>
    r.hash === control.hash ? 'TOFU' : r.ink > 0 ? 'GLYPH' : 'BLANK';

  const rows: string[] = [];
  let failures = 0;
  let bareFails = 0;
  let directWorks = 0;
  const multilingual: { label: string; stack: string; direct: string }[] = [];

  console.log(
    `${'codepoint'.padEnd(12)} | coverage | ${'bare'.padEnd(5)} | ${'stack'.padEnd(5)} | ${'direct'.padEnd(6)} | where`,
  );

  for (const probe of PROBES) {
    const covering = await filesCoveringCodepoint(FONTS_DIR, probe.cp);

    // Three ways of asking for the same glyph:
    //   bare   — the primary family alone. Diagnostic only: this is a property
    //            of @napi-rs/canvas, not of our code, and it does NOT fail the
    //            probe. Inside the container it is tofu for anything Outfit
    //            itself lacks, because there is no implicit cross-family
    //            fallback there.
    //   stack  — what renderCard() actually sets ctx.font to. THIS is the
    //            pass/fail criterion: it is what a customer gets.
    //   direct — the covering family named on its own, to prove the glyph
    //            rasterizes at all and separate "cannot rasterize" from
    //            "will not fall back".
    const asBare = verdictOf(renderGlyph(probe.cp, family));
    const asStack = verdictOf(renderGlyph(probe.cp, fontFamilyStack(family)));
    const asDirect = probe.coveringFamily ? verdictOf(renderGlyph(probe.cp, probe.coveringFamily)) : '-';

    rows.push(
      `${probe.label.padEnd(12)} | ${String(covering.length).padStart(3)}/${String(totalFiles).padEnd(4)} | ${asBare.padEnd(5)} | ${asStack.padEnd(5)} | ${asDirect.padEnd(6)} | ${probe.where}`,
    );

    if (covering.length > 0 && covering.length <= 6) {
      rows.push(`${''.padEnd(12)} |   covered by: ${covering.map((p) => p.split('/').pop()).join(', ')}`);
    }

    if (probe.kind === 'required') {
      if (asStack !== 'GLYPH') failures++;
      if (asBare !== 'GLYPH') bareFails++;
      if (asDirect === 'GLYPH') directWorks++;
    }
    if (probe.kind === 'informational') {
      multilingual.push({ label: probe.label, stack: asStack, direct: asDirect });
    }
    if (probe.kind === 'control' && asStack === 'GLYPH') {
      rows.push(`${''.padEnd(12)} |   WARNING: control codepoint drew a glyph — tofu detection is unreliable here`);
    }
  }

  console.log(rows.join('\n'));

  console.log('\n--- diagnosis ---');
  console.log(`shipped stack: ${fontFamilyStack(family)}`);
  console.log(`required codepoints that fail under the SHIPPED STACK  : ${failures}  <- the one that matters`);
  console.log(`...that would have failed under the bare family alone  : ${bareFails}`);
  console.log(`...that rasterize when their family is named directly  : ${directWorks}`);
  if (bareFails > 0 && failures === 0) {
    console.log(
      '\nNote: the bare family still cannot reach these glyphs. That is a property of\n' +
        '@napi-rs/canvas in this image (no implicit cross-family fallback), not a defect\n' +
        'in this build — GLYPH_FALLBACK_CHAIN is what closes the gap. See ATY-240.',
    );
  }

  // The multilingual claim, stated as a verdict rather than left to be inferred
  // from the table. Never fails the job: the CJK/Arabic families are
  // deliberately not in GLYPH_FALLBACK_CHAIN, so this reports what the docs are
  // allowed to say, not whether the build is broken.
  if (multilingual.length > 0) {
    const defaultWorks = multilingual.filter((m) => m.stack === 'GLYPH').length;
    const namedWorks = multilingual.filter((m) => m.direct === 'GLYPH').length;

    console.log('\n--- multilingual (informational, never fails) ---');
    for (const m of multilingual) {
      console.log(`  ${m.label.padEnd(12)} default stack: ${m.stack.padEnd(5)}  named family: ${m.direct}`);
    }
    console.log(
      `\n  ${defaultWorks}/${multilingual.length} render with style.font left at the Latin default` +
        `\n  ${namedWorks}/${multilingual.length} render when the caller sets style.font to the covering family`,
    );
    if (defaultWorks < multilingual.length && namedWorks === multilingual.length) {
      console.log(
        '\n  Verdict: CJK/Arabic render ONLY when the caller names the Noto family.\n' +
          '  Any doc that says they "render correctly from the bundled Noto fonts"\n' +
          '  without that condition is wrong for a default-font caller.',
      );
    }
  }

  // Visual artifact: the same string drawn three ways, so the difference
  // between "no glyph anywhere" and "glyph exists, renderer won't reach it" is
  // visible rather than inferred.
  const SAMPLE = '📅 📍 ★ ✓ A 日 ع \u{F0000}';
  const modes: [string, string][] = [
    [`bare family — "${family}" (diagnostic: no implicit fallback in this image)`, family],
    [`shipped stack — "${fontFamilyStack(family)}"`, fontFamilyStack(family)],
    ['direct — "Noto Color Emoji"', '"Noto Color Emoji"'],
    ['direct — "Noto Sans JP" (what a caller gets only by naming it)', '"Noto Sans JP"'],
  ];

  const canvas = createCanvas(1200, 150 + modes.length * 150);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b0f19';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffff';
  ctx.font = `28px ${family}`;
  ctx.fillText('Glyph probe — rendered inside this image', 40, 56);
  ctx.font = `18px ${family}`;
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.fillText('expected per row: calendar, pin, star, check, A, 日, ع, then one tofu/blank', 40, 86);

  let y = 150;
  for (const [caption, fontSpec] of modes) {
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.font = `18px ${family}`;
    ctx.fillText(caption, 40, y);
    ctx.fillStyle = '#ffffff';
    ctx.font = `80px ${fontSpec}`;
    ctx.fillText(SAMPLE, 40, y + 80);
    y += 150;
  }

  await writeFile(OUT_PATH, canvas.toBuffer('image/png'));
  console.log(`\nwrote ${OUT_PATH}`);

  if (failures > 0) {
    console.error(`\nFAIL: ${failures} required codepoint(s) have no usable glyph under the shipped stack.`);
    if (directWorks > 0) {
      console.error(
        'The glyphs EXIST in the registered collection and rasterize when their family is named ' +
          'directly, so this is a font-fallback failure, not a rasterization failure.',
      );
    }
    process.exit(1);
  }
  console.log('\nPASS: every required codepoint rasterized to a real glyph under the shipped stack.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
