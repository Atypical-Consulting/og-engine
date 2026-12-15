/**
 * Template-level glyph guard. Built to be run *inside the production container*:
 *
 *   docker build -t og-engine:probe .
 *   docker run --rm og-engine:probe bun run scripts/assert-template-glyphs.ts
 *
 * `scripts/probe-glyph-coverage.ts` answers "can the shipped font stack reach
 * this codepoint at 100px?" for a hand-written list. This script answers the
 * question that actually matters to a customer: **does every character every
 * built-in template draws come out as a real glyph, at the exact `ctx.font`
 * string that template sets?** Weight included — `600 28px <stack>` and
 * `100px <stack>` are different font resolutions.
 *
 * It does that without duplicating any template's internals: each template runs
 * against a recording context (see `scripts/lib/template-draws.ts`), and every
 * codepoint it drew is re-rendered on its own with that exact font string and
 * compared, byte for byte, against a deliberately-unmapped control codepoint
 * rendered the same way. Identical ink means the customer gets `▯`.
 *
 * Why this is not a unit test: @napi-rs/canvas on macOS borrows the OS font
 * stack, so every one of these assertions passes on a dev laptop even with the
 * fonts removed. `oven/bun:1` has no system fonts, does no implicit
 * cross-family fallback, and is the only honest judge. The cmap-level version
 * that does run on every PR is `tests/engine/template-glyphs.test.ts`.
 * See ATY-240.
 *
 * Exits non-zero when any drawn codepoint rasterizes to the tofu box.
 */

import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { fontFamilyStack } from '../src/engine/font-catalog';
import { getFontByName, registerFonts } from '../src/engine/fonts';
import { renderSchema } from '../src/schemas/request';
import { canvasVersionLine } from './lib/canvas-version';
import { drawnCodepoints, TEMPLATE_NAMES } from './lib/template-draws';

const FONTS_DIR = join(import.meta.dir, '..', 'fonts');

/** Plane-15 private use. No bundled font maps this; it is the "no glyph" control. */
const TOFU_CONTROL = 0xf0000;

/**
 * The family a caller gets when they send no `style.font`, read off the request
 * schema so it cannot drift from the API's actual default.
 *
 * This guard covers that one family. Sweeping all 53 curated families across 13
 * templates would be ~700 template runs; the default is the one every
 * copy-paste example and every gallery card uses.
 */
const DEFAULT_FONT_NAME = renderSchema.shape.style.parse(undefined).font;

/** Alpha-channel hash + ink count for one codepoint drawn at one font string. */
function renderGlyph(cp: number, font: string): { ink: number; hash: string } {
  const canvas = createCanvas(400, 400);
  const ctx = canvas.getContext('2d');
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(String.fromCodePoint(cp), 20, 200);

  const { data } = ctx.getImageData(0, 0, 400, 400);
  let ink = 0;
  let hash = 2166136261;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 0) ink++;
    hash = Math.imul(hash ^ data[i + 3], 16777619);
  }

  return { ink, hash: (hash >>> 0).toString(16) };
}

interface Failure {
  template: string;
  cp: number;
  font: string;
}

async function main() {
  await registerFonts(FONTS_DIR);

  const bare = getFontByName(DEFAULT_FONT_NAME).family;
  const stack = fontFamilyStack(bare);

  console.log(`\ndefault family : ${bare}`);
  console.log(`shipped stack  : ${stack}`);
  console.log(`templates      : ${TEMPLATE_NAMES.length}`);
  console.log(canvasVersionLine());
  console.log('');

  // Cache per (font, codepoint): the 13-template sweep repeats the same pairs
  // hundreds of times and each render is a 400x400 rasterization.
  const tofuByFont = new Map<string, string>();
  const verdicts = new Map<string, boolean>();

  const isTofu = (cp: number, font: string): boolean => {
    const key = `${font} ${cp}`;
    const cached = verdicts.get(key);
    if (cached !== undefined) return cached;

    let control = tofuByFont.get(font);
    if (control === undefined) {
      control = renderGlyph(TOFU_CONTROL, font).hash;
      tofuByFont.set(font, control);
    }

    const tofu = renderGlyph(cp, font).hash === control;
    verdicts.set(key, tofu);
    return tofu;
  };

  const failures: Failure[] = [];
  /** Same check against the bare family: what the chain is actually buying. */
  let savedByChain = 0;
  let pairs = 0;

  console.log(`${'template'.padEnd(14)} | pairs | tofu under stack | only works via chain`);

  for (const template of TEMPLATE_NAMES) {
    const drawn = drawnCodepoints(template, stack);
    let templateFailures = 0;
    let templateSaved = 0;

    for (const { cp, font } of drawn) {
      if (isTofu(cp, font)) {
        failures.push({ template, cp, font });
        templateFailures++;
      } else if (font.includes(stack) && isTofu(cp, font.replace(stack, bare))) {
        // Reaches the glyph under the shipped stack but not without the chain,
        // i.e. this pixel exists only because GLYPH_FALLBACK_CHAIN names the
        // covering family.
        templateSaved++;
      }
    }

    pairs += drawn.length;
    savedByChain += templateSaved;
    console.log(
      `${template.padEnd(14)} | ${String(drawn.length).padStart(5)} | ` +
        `${String(templateFailures).padStart(16)} | ${String(templateSaved).padStart(20)}`,
    );
  }

  console.log(`\nchecked ${pairs} (font, codepoint) pairs across ${TEMPLATE_NAMES.length} templates`);
  console.log(`${savedByChain} of them render only because GLYPH_FALLBACK_CHAIN names the covering family`);

  if (failures.length > 0) {
    console.error(`\nFAIL: ${failures.length} drawn codepoint(s) rasterize to the tofu box:\n`);
    for (const f of failures) {
      const hex = f.cp.toString(16).toUpperCase().padStart(4, '0');
      console.error(`  ${f.template.padEnd(14)} U+${hex} ${String.fromCodePoint(f.cp)}  at  ${f.font}`);
    }
    console.error(
      '\nA customer gets ▯ for each of these. Either the codepoint has no glyph\n' +
        'source in fonts/, or no family in the ctx.font list carries it — add the\n' +
        'covering family to GLYPH_FALLBACK_CHAIN.',
    );
    process.exit(1);
  }

  if (savedByChain === 0) {
    console.warn(
      '\nWARNING: no drawn codepoint needed the fallback chain. Either a template\n' +
        'stopped drawing ★/emoji, or this is running somewhere with an OS font\n' +
        'stack (macOS) where the result means nothing. Check you are in the container.',
    );
  }

  console.log('\nPASS: every codepoint every built-in template draws rasterizes to a real glyph.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
