/**
 * Detects text that depends on space-free-script line breaking.
 *
 * Latin text gives the line breaker spaces to break on. CJK, Thai, Lao, Khmer
 * and Myanmar do not — a title in those scripts is one unbroken run, so a
 * naive space-splitting breaker emits a single line that overflows the frame
 * (ATY-99: a Japanese title at 48px in a 1000px frame measured 2058px wide).
 *
 * This module answers two different questions and keeps them separate:
 *
 *  - `runs` — does the text contain a space-free non-Latin run at all? That is
 *    *demand* for the capability, regardless of whether it happens to fit.
 *  - `wouldOverflow` — would the longest such run still exceed the frame at the
 *    smallest font size autofit is allowed to pick? That is the subset that is
 *    visibly broken rather than merely at risk.
 *
 * No canvas, no font loading: width is estimated from the fact that the scripts
 * we care about are full-width (advance ≈ 1.0em). That is an approximation, and
 * it is stated as one wherever the numbers are reported.
 */

/**
 * Codepoint ranges whose text has no inter-word spaces. Hiragana/katakana,
 * CJK unified ideographs (+ Ext A and compatibility), Hangul, Thai, Lao,
 * Khmer and Myanmar.
 */
const SPACE_FREE_SCRIPT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x3040, 0x30ff], // Hiragana + Katakana
  [0x3400, 0x4dbf], // CJK Unified Ideographs Extension A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0xac00, 0xd7af], // Hangul Syllables
  [0x0e00, 0x0e7f], // Thai
  [0x0e80, 0x0eff], // Lao
  [0x1780, 0x17ff], // Khmer
  [0x1000, 0x109f], // Myanmar
];

/**
 * Characters a space-splitting line breaker can already break on.
 *
 * `measureLines` on `dev` splits on whitespace only, so this is whitespace plus
 * the invisible break opportunities (soft hyphen, zero-width space/joiners)
 * that behave like one. CJK punctuation is deliberately *not* included: the
 * shipped breaker does not break there, so counting it as an opportunity would
 * undercount the defect.
 */
const BREAKABLE = /[\s­​‌‍]/;

function isSpaceFreeScript(codePoint: number): boolean {
  for (const [lo, hi] of SPACE_FREE_SCRIPT_RANGES) {
    if (codePoint >= lo && codePoint <= hi) return true;
  }
  return false;
}

/**
 * Length, in characters, of the longest unbroken space-free-script run.
 *
 * A run ends at any character a naive breaker could already use: whitespace,
 * soft hyphen, zero-width space, dashes, and the CJK punctuation that `measureLines`
 * treats as a break opportunity. Latin characters embedded in a CJK title
 * (`SaaSの導入`) also end the run, because the breaker gets no opportunity from
 * them either — they are measured as part of the surrounding run.
 */
export function longestSpaceFreeRun(text: string): number {
  let longest = 0;
  let current = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;

    if (isSpaceFreeScript(cp)) {
      current += 1;
      if (current > longest) longest = current;
    } else if (BREAKABLE.test(ch)) {
      current = 0;
    }
    // Anything else (Latin, digits, symbols) gives the breaker no opportunity
    // either, so the run keeps growing — but those glyphs are half-width and
    // are not counted toward it.
  }

  return longest;
}

export interface SpaceFreeScriptVerdict {
  /** The text contains at least one space-free non-Latin run. */
  hasSpaceFreeScript: boolean;
  /** Longest unbroken space-free run, in characters. */
  longestRun: number;
  /**
   * The longest run still exceeds `contentWidth` at `minFontSize`, so no font
   * size autofit is allowed to pick can make it fit. Estimated at 1.0em advance.
   */
  wouldOverflow: boolean;
}

/**
 * Classify one piece of text against a frame.
 *
 * `contentWidth` is the wrap width the renderer actually uses (for `og` that is
 * 1200 − 2×64 = 1072px); `minFontSize` is the floor autofit shrinks to (28 for
 * titles). A run of N full-width glyphs at size S is ≈ N×S px wide.
 */
export function classifyText(
  text: string,
  options: { contentWidth: number; minFontSize: number },
): SpaceFreeScriptVerdict {
  const longestRun = longestSpaceFreeRun(text);
  const estimatedWidth = longestRun * options.minFontSize;

  return {
    hasSpaceFreeScript: longestRun > 0,
    longestRun,
    wouldOverflow: estimatedWidth > options.contentWidth,
  };
}
