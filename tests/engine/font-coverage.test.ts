import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GlobalFonts } from '@napi-rs/canvas';
import { beforeAll, describe, expect, it } from 'vitest';
import { FALLBACK_FONTS, fontFamilyStack, GLYPH_FALLBACK_CHAIN } from '../../src/engine/font-catalog';
import { filesCoveringCodepoint, fontCoversCodepoint, listFontFiles } from '../../src/engine/font-coverage';
import { registerFonts } from '../../src/engine/fonts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', '..', 'fonts');

beforeAll(async () => {
  await registerFonts(FONTS_DIR);
});

/**
 * Regression guard for the emoji-font gap.
 *
 * These assert on glyph coverage, never on `measureText` advance width.
 * Advance width is non-zero for a codepoint the renderer will draw as `▯`,
 * which is exactly why this defect shipped unnoticed.
 *
 * They are also deliberately NOT pixel assertions: on macOS @napi-rs/canvas
 * silently borrows Apple Color Emoji from the OS font stack, so a pixel test
 * passes on a dev laptop even with zero emoji fonts in fonts/. Coverage over
 * the bundled files is the one signal that means the same thing on a laptop
 * and in `oven/bun:1`. In-container rasterization is proven separately by
 * `scripts/probe-glyph-coverage.ts`.
 */
describe('bundled font glyph coverage', () => {
  it('reads cmap format 4 — Latin "A" is covered by the Latin families', async () => {
    const outfit = await readFile(join(FONTS_DIR, 'outfit', 'outfit-regular.ttf'));
    expect(fontCoversCodepoint(outfit, 0x0041)).toBe(true);
  });

  it('reports no coverage for an unmapped private-use codepoint', async () => {
    const outfit = await readFile(join(FONTS_DIR, 'outfit', 'outfit-regular.ttf'));
    expect(fontCoversCodepoint(outfit, 0xf0000)).toBe(false);
  });

  it.each([
    ['📅', 0x1f4c5, 'event template date row'],
    ['📍', 0x1f4cd, 'event template location row'],
  ])('%s U+%s has a glyph source in fonts/ (%s)', async (_char, codepoint, _where) => {
    const covering = await filesCoveringCodepoint(FONTS_DIR, codepoint);

    expect(
      covering,
      `No bundled font covers U+${codepoint.toString(16).toUpperCase()}. ` +
        'The deployed image has no OS font stack, so this renders as ▯ for every caller. ' +
        'Run `bun run fonts:download` — and if the font is gone from FALLBACK_FONTS, put it back.',
    ).not.toHaveLength(0);
  });

  it('★ U+2605 has a glyph source (event speaker, github-repo stars)', async () => {
    const covering = await filesCoveringCodepoint(FONTS_DIR, 0x2605);
    expect(covering).not.toHaveLength(0);
  });

  it('✓ U+2713 is covered by Outfit itself, not only by fallback', async () => {
    const outfit = await readFile(join(FONTS_DIR, 'outfit', 'outfit-regular.ttf'));
    expect(fontCoversCodepoint(outfit, 0x2713)).toBe(true);
  });
});

describe('fallback font registration', () => {
  it('registers every FALLBACK_FONTS family into the canvas collection', () => {
    for (const entry of FALLBACK_FONTS) {
      expect(GlobalFonts.has(entry.family), `${entry.family} was not registered — ${entry.reason}`).toBe(true);
    }
  });

  it('keeps fallback families out of the selectable font list', async () => {
    const { FONTS, isValidFont } = await import('../../src/engine/fonts');

    for (const entry of FALLBACK_FONTS) {
      expect(FONTS.map((f) => f.name)).not.toContain(entry.name);
      expect(isValidFont(entry.name)).toBe(false);
    }
  });

  it('finds the fallback .ttf on disk for every declared family', async () => {
    const files = await listFontFiles(FONTS_DIR);

    for (const entry of FALLBACK_FONTS) {
      expect(files.filter((f) => f.includes(`/${entry.slug}/`))).not.toHaveLength(0);
    }
  });
});

/**
 * Registering a font does not make the canvas reach for it. Measured inside the
 * production image: with all 115 files registered, `100px Outfit` drew ★ U+2605
 * as a tofu box identical to an unmapped control, while the same codepoint drew
 * a real glyph under `Outfit, "Noto Color Emoji", Inter`. These guard the
 * family list that makes the difference.
 */
describe('fontFamilyStack', () => {
  it('puts the caller’s family first', () => {
    expect(fontFamilyStack('Outfit').startsWith('Outfit,')).toBe(true);
  });

  it('appends every fallback family, quoting the multi-word ones', () => {
    const stack = fontFamilyStack('Outfit');
    expect(stack).toBe('Outfit, "Noto Color Emoji", Inter');
  });

  it('quotes a multi-word primary family too', () => {
    expect(fontFamilyStack('Plus Jakarta Sans').startsWith('"Plus Jakarta Sans",')).toBe(true);
  });

  it('never repeats the primary family when it is already in the chain', () => {
    const stack = fontFamilyStack('Inter');
    expect(stack.split(',').filter((f) => f.trim() === 'Inter')).toHaveLength(1);
  });

  it('keeps every chain family covered by a real file on disk', async () => {
    for (const family of GLYPH_FALLBACK_CHAIN) {
      const slug = family.toLowerCase().replace(/\s+/g, '-');
      const files = await listFontFiles(FONTS_DIR);
      expect(
        files.filter((f) => f.includes(`/${slug}/`)),
        `${family} has no .ttf in fonts/`,
      ).not.toHaveLength(0);
    }
  });

  it('reaches a font covering ★ U+2605, which Outfit lacks', async () => {
    const { readFile } = await import('node:fs/promises');
    const outfit = await readFile(join(FONTS_DIR, 'outfit', 'outfit-regular.ttf'));
    const inter = await readFile(join(FONTS_DIR, 'inter', 'inter-regular.ttf'));

    // The premise: Outfit really does not have it, Inter really does.
    expect(fontCoversCodepoint(outfit, 0x2605)).toBe(false);
    expect(fontCoversCodepoint(inter, 0x2605)).toBe(true);
    expect(fontFamilyStack('Outfit')).toContain('Inter');
  });
});
