import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { drawnCodepoints, TEMPLATE_NAMES } from '../../scripts/lib/template-draws';
import { fontFamilyStack, GLYPH_FALLBACK_CHAIN } from '../../src/engine/font-catalog';
import { filesCoveringCodepoint } from '../../src/engine/font-coverage';
import { getFontByName, registerFonts } from '../../src/engine/fonts';
import { renderSchema } from '../../src/schemas/request';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dirname, '..', '..', 'fonts');

/**
 * Every codepoint the 13 built-in templates draw, at the default font, must
 * have a glyph source in a family the `ctx.font` list actually names.
 *
 * This is the cheap half of the ATY-240 guard. It runs on every PR and on a
 * laptop, and it catches the case that cost us production ★: a template draws a
 * codepoint, some bundled font happens to carry it, and nobody notices the
 * renderer will never reach that font. The expensive half —
 * `scripts/assert-template-glyphs.ts`, which rasterizes the same codepoints
 * inside the container and compares the pixels to a tofu control — is the only
 * one that can prove the glyph actually comes out, because @napi-rs/canvas on
 * macOS borrows the OS font stack and makes every pixel assertion here pass
 * regardless of what is in fonts/.
 *
 * The codepoint list is not hardcoded. Each template is run against a recording
 * canvas, so a template that starts drawing a new glyph is covered without
 * anyone updating a constant.
 */
describe('built-in template glyph coverage', () => {
  const defaultFontName = renderSchema.shape.style.parse(undefined).font;
  const primary = getFontByName(defaultFontName).family;
  const stack = fontFamilyStack(primary);

  /** Families the renderer will actually consult, in order. */
  const namedFamilies = [primary, ...GLYPH_FALLBACK_CHAIN.filter((f) => f !== primary)];

  beforeAll(async () => {
    await registerFonts(FONTS_DIR);
  });

  it('runs every registered template', () => {
    expect(TEMPLATE_NAMES.length).toBeGreaterThanOrEqual(13);
  });

  it('draws at least one non-ASCII codepoint, so this guard has something to guard', () => {
    const exotic = TEMPLATE_NAMES.flatMap((t) => drawnCodepoints(t, stack)).filter((d) => d.cp > 0x7f);

    expect(exotic.length, 'no template drew a non-ASCII codepoint — did the recording context break?').toBeGreaterThan(
      0,
    );
  });

  it.each(TEMPLATE_NAMES)('%s draws nothing the named font families lack', async (template) => {
    const drawn = drawnCodepoints(template, stack);
    expect(drawn.length).toBeGreaterThan(0);

    const unreachable: string[] = [];

    for (const { cp } of drawn) {
      const covering = await filesCoveringCodepoint(FONTS_DIR, cp);
      const slugs = namedFamilies.map((f) => `/${f.toLowerCase().replace(/\s+/g, '-')}/`);

      if (!covering.some((file) => slugs.some((slug) => file.includes(slug)))) {
        unreachable.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')} ${String.fromCodePoint(cp)}`);
      }
    }

    expect(
      unreachable,
      `${template} draws codepoints no family in "${stack}" carries: ${unreachable.join(', ')}. ` +
        'Registering a font does not make the canvas reach it — the family has to be named. ' +
        'Add the covering family to GLYPH_FALLBACK_CHAIN.',
    ).toEqual([]);
  });
});
