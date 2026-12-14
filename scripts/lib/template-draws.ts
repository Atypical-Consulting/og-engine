/**
 * Runs a built-in template against a recording 2D context and reports every
 * `(ctx.font, text)` pair it drew.
 *
 * Shared by two guards that ask different questions of the same data:
 *   - `scripts/assert-template-glyphs.ts` — rasterizes each codepoint in the
 *     container and fails if it comes out as the tofu box. The honest answer,
 *     but it only runs on font-touching PRs because it needs a Docker build.
 *   - `tests/engine/template-glyphs.test.ts` — checks the same codepoints
 *     against the bundled fonts' cmaps. Weaker (coverage is not rasterization)
 *     but runs on every PR and on a laptop.
 *
 * Recording beats hardcoding a codepoint list: a template that starts drawing a
 * new glyph is covered without anyone remembering to update a constant.
 */

import { type SKRSContext2D, createCanvas } from '@napi-rs/canvas';
import { FORMATS } from '../../src/engine/formats';
import { TEMPLATE_NAMES, getTemplate } from '../../src/engine/templates';

export { TEMPLATE_NAMES };

/**
 * Content fed to every template. Deliberately Latin plus emoji the shipped
 * fallback chain covers — these guards are about the glyphs og-engine
 * promises for a default-font caller, not about CJK, which
 * GLYPH_FALLBACK_CHAIN intentionally excludes and
 * `scripts/probe-glyph-coverage.ts` reports on separately.
 */
export const CONTENT = {
  title: 'Shipping on time 🚀',
  description: 'Server-side image generation at ~22ms. No browser dependencies. 🎉',
  author: 'Anders Hejlsberg',
  tag: 'Release',
};

/** Every variable any built-in template reads, so no row is silently skipped. */
export const VARIABLES: Record<string, string> = {
  badge: 'New',
  bio: 'Creator of TypeScript.',
  brand: 'Atypical',
  category: 'Engineering',
  company: 'Microsoft',
  cta: 'Start free',
  date: 'October 3–4, 2026',
  features: 'Unlimited renders\nWebP output\nCustom templates',
  language: 'TypeScript',
  location: 'Seattle, WA',
  name: 'Anders Hejlsberg',
  owner: 'atypical-consulting',
  period: '/month',
  plan: 'Pro',
  price: '$19',
  quote: 'It replaced our entire Puppeteer fleet.',
  role: 'Creator of TypeScript',
  source: 'The Register',
  speaker: 'Anders Hejlsberg',
  speakerRole: 'Creator of TypeScript',
  stars: '4.2k',
  subtitle: 'Now generally available',
  tag: 'Release',
};

export interface Draw {
  font: string;
  text: string;
}

/**
 * A 2D context that behaves exactly like the real one but records the font in
 * force at every `fillText`/`strokeText`.
 *
 * The font is tracked from the assignment rather than read back off the
 * context, so the guards test the family list the template actually wrote and
 * not whatever normalisation the canvas chooses to report.
 */
export function recordingContext(ctx: SKRSContext2D, out: Draw[]): SKRSContext2D {
  let currentFont = ctx.font;

  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'fillText' || prop === 'strokeText') {
        const fn = Reflect.get(target, prop, target) as (...args: unknown[]) => unknown;
        return (text: string, ...rest: unknown[]) => {
          out.push({ font: currentFont, text: String(text) });
          return fn.call(target, text, ...rest);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, prop, value) {
      if (prop === 'font') currentFont = String(value);
      Reflect.set(target, prop, value, target);
      return true;
    },
  }) as SKRSContext2D;
}

/** Run one template against a recording context and return everything it drew. */
export function drawsOf(template: string, fontFamily: string): Draw[] {
  const fmt = FORMATS.og;
  const canvas = createCanvas(fmt.w, fmt.h);
  const draws: Draw[] = [];

  getTemplate(template)({
    canvas,
    ctx: recordingContext(canvas.getContext('2d'), draws),
    width: fmt.w,
    height: fmt.h,
    format: fmt,
    content: CONTENT,
    style: {
      accent: '#3b82f6',
      layout: 'left',
      fontFamily,
      titleSize: 64,
      descSize: 30,
      gradient: '',
    },
    bgImage: null,
    overlayOpacity: 0.5,
    variables: VARIABLES,
    namedImages: {},
  });

  return draws;
}

/**
 * Codepoints that legitimately put no ink on the page. A blank render is not
 * tofu, but it is also not evidence of anything, so these are skipped rather
 * than counted as passes.
 */
export function isInvisible(cp: number): boolean {
  if (cp < 0x20) return true;
  if (/\s/u.test(String.fromCodePoint(cp))) return true;
  // Variation selectors, ZWJ/ZWNJ, soft hyphen, BOM — zero-width by design.
  return cp === 0x00ad || cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff || cp === 0xfe0f;
}

/** Distinct codepoints a template draws, each paired with the font it drew under. */
export function drawnCodepoints(template: string, fontFamily: string): { cp: number; font: string }[] {
  const seen = new Set<string>();
  const out: { cp: number; font: string }[] = [];

  for (const draw of drawsOf(template, fontFamily)) {
    for (const ch of draw.text) {
      const cp = ch.codePointAt(0);
      if (cp === undefined || isInvisible(cp)) continue;

      const key = `${draw.font} ${cp}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ cp, font: draw.font });
    }
  }

  return out;
}
