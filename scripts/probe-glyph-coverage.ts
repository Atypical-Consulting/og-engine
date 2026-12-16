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
 *   - whether the rasterized glyph carries *colour* — the fill is white, so a
 *     monochrome `glyf` outline comes back r==g==b everywhere, while a COLR/CPAL
 *     glyph does not. Without this, "colour emoji" is an assumption, not a
 *     measurement (ATY-282).
 *
 * Multi-codepoint sequences (ZWJ families, regional-indicator flags) are probed
 * as strings. For those the interesting question is not "is there ink" but "is
 * it ONE glyph or several", which is read off the advance width against the sum
 * of the parts drawn individually. That comparison is reported, never enforced:
 * a negative result is a real answer too.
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
import { canvasVersionLine } from './lib/canvas-version';

const FONTS_DIR = join(import.meta.dir, '..', 'fonts');
const OUT_PATH = process.argv[2] ?? join(import.meta.dir, '..', 'out', 'glyph-probe.png');

/** Plane-15 private use. No real font maps this; it is the "no glyph" control. */
const TOFU_CONTROL = 0xf0000;

interface Probe {
  /** Single-codepoint probes set this. Mutually exclusive with `text`. */
  cp?: number;
  /**
   * Multi-codepoint sequences set this instead (ZWJ family, flag pair). Whether
   * `@napi-rs/canvas` applies the font's GSUB ligature substitution in
   * `fillText` is the open question, so these are measured, not asserted.
   */
  text?: string;
  label: string;
  /** Required = the probe fails if this codepoint has no glyph or draws tofu. */
  required: boolean;
  where: string;
  /**
   * A family that does cover this codepoint, named explicitly. Separates
   * "the renderer cannot rasterize this font" from "the renderer will not fall
   * back to it" — two diagnoses with opposite fixes.
   */
  coveringFamily?: string;
  /** The deliberately-unmapped codepoint the tofu comparison is built on. */
  control?: boolean;
  /**
   * Consequence 3 on ATY-240. Measured and summarised separately, never
   * required: GLYPH_FALLBACK_CHAIN deliberately excludes the CJK/Arabic
   * families, so tofu under the default Latin family is the documented
   * behaviour rather than a regression. The `direct` column is the one that
   * matters here — it says whether `style.font: "Noto Sans JP"` works.
   */
  multilingual?: boolean;
}

/** The string a probe draws — a lone codepoint, or a whole sequence. */
function probeText(probe: Probe): string {
  if (probe.text !== undefined) return probe.text;
  if (probe.cp === undefined) throw new Error(`probe ${probe.label} has neither cp nor text`);
  return String.fromCodePoint(probe.cp);
}

/** Codepoints a probe is made of, in order. */
function probeCodepoints(probe: Probe): number[] {
  return [...probeText(probe)].map((ch) => ch.codePointAt(0) as number);
}

const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/** Codepoints that never carry ink of their own, so a tofu stand-in must keep them. */
const DEFAULT_IGNORABLE = new Set([0x200d, 0xfe0e, 0xfe0f]);

/**
 * The probe's cluster with every ink-bearing codepoint swapped for the tofu
 * control — i.e. what this exact cluster looks like when nothing resolves.
 *
 * A single `▯` is the wrong comparison for a sequence: four tofu boxes hash
 * differently from one, so a sequence that resolved to nothing would score
 * GLYPH. For a single-codepoint probe this is just the tofu control, so the
 * existing verdicts are unchanged.
 */
function tofuAnalogue(probe: Probe): string {
  return probeCodepoints(probe)
    .map((cp) => String.fromCodePoint(DEFAULT_IGNORABLE.has(cp) ? cp : TOFU_CONTROL))
    .join('');
}

const PROBES: Probe[] = [
  {
    cp: 0x1f4c5,
    label: '📅 U+1F4C5',
    required: true,
    where: 'event template date row',
    coveringFamily: '"Noto Color Emoji"',
  },
  {
    cp: 0x1f4cd,
    label: '📍 U+1F4CD',
    required: true,
    where: 'event template location row',
    coveringFamily: '"Noto Color Emoji"',
  },
  {
    cp: 0x1f680,
    label: '🚀 U+1F680',
    required: true,
    where: 'published example string in compare/satori.mdx and compare/vercel-og.mdx',
    coveringFamily: '"Noto Color Emoji"',
  },
  {
    cp: 0x2605,
    label: '★ U+2605',
    required: true,
    where: 'event.ts speaker, github-repo.ts stars',
    coveringFamily: 'Inter',
  },
  { cp: 0x2713, label: '✓ U+2713', required: true, where: 'pricing template feature list', coveringFamily: 'Outfit' },
  { cp: 0x0041, label: 'A U+0041', required: true, where: 'control — must always work', coveringFamily: 'Outfit' },

  // Consequence 3 on ATY-240: the docs claim CJK and Arabic "render correctly
  // from the bundled Noto fonts". Those are separate *families*, and the
  // fallback chain does not include them, so a caller who leaves `style.font`
  // at the Latin default should get tofu. Measure it rather than assume it.
  {
    cp: 0x65e5,
    label: '日 U+65E5',
    required: false,
    multilingual: true,
    where: 'Japanese — docs multilingual claim',
    coveringFamily: '"Noto Sans JP"',
  },
  {
    cp: 0x4e2d,
    label: '中 U+4E2D',
    required: false,
    multilingual: true,
    where: 'Simplified Chinese — docs multilingual claim',
    coveringFamily: '"Noto Sans SC"',
  },
  {
    cp: 0xd55c,
    label: '한 U+D55C',
    required: false,
    multilingual: true,
    where: 'Korean — docs multilingual claim',
    coveringFamily: '"Noto Sans KR"',
  },
  {
    cp: 0x0639,
    label: 'ع U+0639',
    required: false,
    multilingual: true,
    where: 'Arabic — docs multilingual claim',
    coveringFamily: '"Noto Sans Arabic"',
  },

  {
    cp: TOFU_CONTROL,
    label: '▯ U+F0000',
    required: false,
    control: true,
    where: 'control — must never work',
  },
  // Sequences. Not required: whether @napi-rs/canvas applies GSUB in fillText is
  // the thing being measured, and either answer is publishable (ATY-282).
  {
    // Codepoints spelled out: the ZWJs are invisible in an editor, and a lost one
    // silently turns this into a different measurement.
    text: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}',
    label: '👨‍👩‍👧‍👦 family, 7 cp',
    required: false,
    where: 'ZWJ ligature support — unclaimed in docs either way',
    coveringFamily: '"Noto Color Emoji"',
  },
  {
    text: '\u{1F1EB}\u{1F1F7}',
    label: '🇫🇷 RI pair',
    required: false,
    where: 'regional-indicator flag composition',
    coveringFamily: '"Noto Color Emoji"',
  },
  {
    // U+FE0F is absent from every bundled cmap, so this is the case where the
    // variation selector itself could be the thing that breaks.
    text: '❤️',
    label: '❤️ VS16 pair',
    required: false,
    where: 'emoji-presentation selector — the VS16 path specifically',
    coveringFamily: '"Noto Color Emoji"',
  },
];

interface Raster {
  /** Non-transparent pixel count. */
  ink: number;
  /** FNV-1a over the alpha channel — the tofu comparison, unchanged. */
  hash: string;
  /**
   * Pixels whose channels are not all equal. The fill is '#ffffff', so a
   * monochrome outline is r==g==b at every covered pixel and this stays 0.
   * Anything above 0 means the rasterizer emitted a colour table (COLR/CPAL or
   * an embedded bitmap), not a silhouette.
   */
  colourPixels: number;
  /** Advance width of the drawn string, used for the one-glyph-or-several test. */
  width: number;
}

/** Rasterize `text` and report ink, an alpha hash, colour presence, and advance. */
function renderGlyph(text: string, fontFamily: string): Raster {
  const canvas = createCanvas(140, 140);
  const ctx = canvas.getContext('2d');
  ctx.font = `100px ${fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, 10, 70);

  const { data } = ctx.getImageData(0, 0, 140, 140);
  let ink = 0;
  let colourPixels = 0;
  let hash = 2166136261;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 0) {
      ink++;
      if (data[i] !== data[i + 1] || data[i + 1] !== data[i + 2]) colourPixels++;
    }
    hash = Math.imul(hash ^ data[i + 3], 16777619);
  }

  return { ink, colourPixels, width: ctx.measureText(text).width, hash: (hash >>> 0).toString(16) };
}

async function main() {
  const loaded = await registerFonts(FONTS_DIR);
  const totalFiles = (await listFontFiles(FONTS_DIR)).length;
  const family = 'Outfit'; // the default family, i.e. what a caller gets by default

  console.log(`\nfonts dir : ${FONTS_DIR}`);
  console.log(`font files: ${totalFiles}`);
  console.log(`families  : ${loaded.length} selectable`);
  console.log(canvasVersionLine());
  console.log(`probing with font-family: ${family}\n`);

  const control = renderGlyph(String.fromCodePoint(TOFU_CONTROL), family);
  console.log(`tofu control U+F0000 → ink=${control.ink} hash=${control.hash}\n`);

  /**
   * Draw `text` in `spec`, and score it against the same cluster drawn entirely
   * in tofu *in that same spec*. Comparing against one fixed control would
   * mis-score two things: a sequence (wrong box count) and a family whose
   * `.notdef` differs in shape from Outfit's.
   */
  const judge = (probe: Probe, spec: string) => {
    const r = renderGlyph(probeText(probe), spec);
    const tofu = renderGlyph(tofuAnalogue(probe), spec);
    return { ...r, verdict: r.hash === tofu.hash ? 'TOFU' : r.ink > 0 ? 'GLYPH' : 'BLANK' };
  };

  const rows: string[] = [];
  let failures = 0;
  let bareFails = 0;
  let directWorks = 0;
  const colourful: string[] = [];
  const monochrome: string[] = [];
  const multilingual: { label: string; stack: string; direct: string }[] = [];

  console.log(
    `${'codepoint'.padEnd(20)} | coverage | ${'bare'.padEnd(5)} | ${'stack'.padEnd(5)} | ${'direct'.padEnd(6)} | ${'colour'.padEnd(6)} | where`,
  );

  for (const probe of PROBES) {
    const codepoints = probeCodepoints(probe);

    // Coverage is per codepoint. For a sequence the honest summary is the
    // weakest link — one uncovered component is enough to break the whole
    // cluster — so report the minimum and name what is missing.
    const coveringPer = await Promise.all(codepoints.map((cp) => filesCoveringCodepoint(FONTS_DIR, cp)));
    const minCovering = Math.min(...coveringPer.map((c) => c.length));
    const covering = coveringPer[0];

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
    const bare = judge(probe, family);
    const stack = judge(probe, fontFamilyStack(family));
    const direct = probe.coveringFamily ? judge(probe, probe.coveringFamily) : null;

    const asBare = bare.verdict;
    const asStack = stack.verdict;
    const asDirect = direct ? direct.verdict : '-';

    // Colour is judged on the shipped stack — that is what a customer gets. A
    // monochrome silhouette under a white fill has colourPixels === 0.
    const colour = asStack === 'GLYPH' ? (stack.colourPixels > 0 ? 'COLOUR' : 'MONO') : '-';
    if (colour === 'COLOUR') colourful.push(probe.label);
    if (colour === 'MONO') monochrome.push(probe.label);

    rows.push(
      `${probe.label.padEnd(20)} | ${String(minCovering).padStart(3)}/${String(totalFiles).padEnd(4)} | ${asBare.padEnd(5)} | ${asStack.padEnd(5)} | ${asDirect.padEnd(6)} | ${colour.padEnd(6)} | ${probe.where}`,
    );

    if (codepoints.length > 1) {
      rows.push(
        `${''.padEnd(20)} |   parts: ${codepoints.map((cp, i) => `${hex(cp)}×${coveringPer[i].length}`).join(' ')}`,
      );
      const uncovered = codepoints.filter((_, i) => coveringPer[i].length === 0);
      if (uncovered.length > 0) {
        rows.push(`${''.padEnd(20)} |   NOT in any bundled cmap: ${uncovered.map(hex).join(', ')}`);
      }
    } else if (covering.length > 0 && covering.length <= 6) {
      rows.push(`${''.padEnd(20)} |   covered by: ${covering.map((p) => p.split('/').pop()).join(', ')}`);
    }

    if (asStack === 'GLYPH') {
      rows.push(
        `${''.padEnd(20)} |   ink=${stack.ink} colourPixels=${stack.colourPixels} (${((stack.colourPixels / stack.ink) * 100).toFixed(1)}% of inked)`,
      );
    }

    // One glyph or several? Compare the sequence's advance against the sum of
    // its parts drawn individually. Advance width on its own lies about glyph
    // *existence* (see font-coverage.ts), but the ratio between the whole and
    // the parts is still the cheapest available signal for GSUB substitution —
    // and the PNG below lets a human check it by eye.
    if (codepoints.length > 1) {
      const parts = codepoints.map((cp) => renderGlyph(String.fromCodePoint(cp), fontFamilyStack(family)));
      const sumParts = parts.reduce((total, p) => total + p.width, 0);
      const ratio = sumParts > 0 ? stack.width / sumParts : Number.NaN;
      // Only meaningful when at least two parts carry advance of their own.
      // ❤️ is U+2764 plus a zero-width VS16, so the ratio is 1.00 by
      // construction and says nothing about substitution either way.
      const inkBearing = parts.filter((p) => p.width > 0).length;
      const shaped =
        inkBearing < 2
          ? 'n/a — only one part carries advance, ratio cannot distinguish'
          : ratio <= 0.6
            ? 'ONE GLYPH (GSUB applied)'
            : 'SEVERAL GLYPHS (no GSUB)';
      rows.push(
        `${''.padEnd(20)} |   width: sequence=${stack.width.toFixed(1)}px  sum of parts=${sumParts.toFixed(1)}px  ratio=${ratio.toFixed(2)} → ${shaped}`,
      );
      rows.push(
        `${''.padEnd(20)} |   part widths: ${codepoints.map((cp, i) => `${hex(cp)}=${parts[i].width.toFixed(1)}`).join(' ')}`,
      );
    }

    if (probe.required) {
      if (asStack !== 'GLYPH') failures++;
      if (asBare !== 'GLYPH') bareFails++;
      if (asDirect === 'GLYPH') directWorks++;
    }
    if (probe.multilingual) {
      multilingual.push({ label: probe.label, stack: asStack, direct: asDirect });
    }
    if (probe.control && asStack === 'GLYPH') {
      rows.push(`${''.padEnd(20)} |   WARNING: control codepoint drew a glyph — tofu detection is unreliable here`);
    }
  }

  console.log(rows.join('\n'));

  console.log('\n--- diagnosis ---');
  console.log(`shipped stack: ${fontFamilyStack(family)}`);
  console.log(`required codepoints that fail under the SHIPPED STACK  : ${failures}  <- the one that matters`);
  console.log(`...that would have failed under the bare family alone  : ${bareFails}`);
  console.log(`...that rasterize when their family is named directly  : ${directWorks}`);
  console.log(`\ncolour under the shipped stack (white fill, so MONO means a silhouette):`);
  console.log(`  COLOUR: ${colourful.join(', ') || 'none'}`);
  console.log(`  MONO  : ${monochrome.join(', ') || 'none'}`);
  if (bareFails > 0 && failures === 0) {
    console.log(
      '\nNote: the bare family still cannot reach these glyphs. That is a property of\n' +
        '@napi-rs/canvas in this image (no implicit cross-family fallback), not a defect\n' +
        'in this build — GLYPH_FALLBACK_CHAIN is what closes the gap. See ATY-240.',
    );
  }

  // The multilingual claim, stated as a verdict rather than left to be inferred
  // from the table. Informational by design: the chain deliberately excludes the
  // CJK/Arabic families, because silently handing a Latin-default caller
  // Japanese glyphs is a product decision, not a bug fix.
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
  const sequences = PROBES.filter((p) => p.text);
  const singles = PROBES.filter((p) => p.cp !== undefined);
  // Derived from PROBES, not spelled out: adding a row above must not leave the
  // picture or its caption describing the previous probe set (ATY-282).
  const SAMPLE = [...singles, ...sequences].map(probeText).join(' ');
  const modes: [string, string][] = [
    [`bare family — "${family}" (diagnostic: no implicit fallback in this image)`, family],
    [`shipped stack — "${fontFamilyStack(family)}"`, fontFamilyStack(family)],
    ['direct — "Noto Color Emoji"', '"Noto Color Emoji"'],
    ['direct — "Noto Sans JP" (what a caller gets only by naming it)', '"Noto Sans JP"'],
  ];

  // Wide enough for the worst case: both sequences drawn unligated.
  const canvas = createCanvas(1900, 150 + modes.length * 150);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b0f19';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffff';
  ctx.font = `28px ${family}`;
  ctx.fillText('Glyph probe — rendered inside this image', 40, 56);
  ctx.font = `18px ${family}`;
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.fillText(`expected per row: ${singles.map((p) => p.label.split(' ')[0]).join(' ')} in that order,`, 40, 86);
  ctx.fillText(`then the ${sequences.length} multi-codepoint clusters — one glyph each, or several, by eye`, 40, 110);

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
