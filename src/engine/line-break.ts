/**
 * Break opportunities for line wrapping.
 *
 * Latin-script text breaks on whitespace, which is what every caller assumed
 * until CJK showed up: Japanese and Chinese put no spaces between characters,
 * so a whitespace split yields one unbreakable token and the text never wraps.
 *
 * For text containing a space-free script we segment with `Intl.Segmenter`
 * (`granularity: 'word'`), which Bun backs with full ICU. ICU's dictionary
 * segmentation gives real word boundaries for Han, Kana, Thai, Lao, Khmer and
 * Burmese, so lines break between words rather than mid-word.
 *
 * Korean is the exception that needs the second tier below. ICU has no Hangul
 * dictionary for `granularity: 'word'`: Hangul syllables are UAX #29 ALetter,
 * so a Korean run written without spaces segments as exactly one word no matter
 * how long it is. Spaced Korean breaks on its spaces like Latin; a space-free
 * Korean title has to break inside the token or not at all. `splitWithinToken`
 * is that last resort, and matches what a browser does with the default
 * `word-break: normal`, which permits a break between Hangul syllables.
 */

export interface BreakToken {
  /** The text of this token. */
  text: string;
  /** Whitespace before this token, dropped when a line breaks here. */
  sepBefore: string;
}

/**
 * Scripts that do not delimit words with spaces, so whitespace wrapping fails
 * on them. Anything outside these ranges keeps the original whitespace path.
 */
const SPACE_FREE_SCRIPT = new RegExp(
  '[' +
    '\\u2E80-\\u303F' + // CJK radicals, Kangxi radicals, CJK symbols and punctuation
    '\\u3040-\\u30FF' + // Hiragana, Katakana
    '\\u3400-\\u4DBF' + // CJK unified ideographs extension A
    '\\u4E00-\\u9FFF' + // CJK unified ideographs
    '\\uF900-\\uFAFF' + // CJK compatibility ideographs
    '\\uFE30-\\uFE4F' + // CJK compatibility forms
    '\\uFF00-\\uFF60\\uFFE0-\\uFFE6' + // Fullwidth forms
    '\\u0E00-\\u0EFF' + // Thai, Lao
    '\\u1000-\\u109F' + // Myanmar
    '\\u1780-\\u17FF' + // Khmer
    '\\u1100-\\u11FF\\u3130-\\u318F\\uA960-\\uA97F' + // Hangul Jamo, compatibility Jamo, Jamo ext. A
    '\\uAC00-\\uD7A3\\uD7B0-\\uD7FF' + // Hangul syllables, Jamo ext. B
    ']|[\\u{20000}-\\u{2FA1F}]', // CJK unified ideographs extension B onwards
  'u',
);

/**
 * Kinsoku shori, line-start prohibition: characters that may not open a line.
 * A break before one of these is illegal, so it stays glued to the token in
 * front of it. Sentence punctuation, closing brackets and quotes, small kana,
 * iteration marks, the prolonged sound mark, dashes and ellipses.
 */
const NO_LINE_START = new Set(
  '、。，．・：；？！‼⁇⁈⁉' +
    '）〕］｝〉》」』】〗〙〟｠»’”)]}>' +
    'ゝゞヽヾー' +
    'ァィゥェォッャュョヮヵヶ' +
    'ぁぃぅぇぉっゃゅょゎ々〻' +
    '‐–—〜～…‥',
);

/**
 * Kinsoku shori, line-end prohibition: characters that may not close a line.
 * A break after one of these is illegal, so the next token is glued onto it.
 * Opening brackets and quotes.
 */
const NO_LINE_END = new Set('（〔［｛〈《「『【〖〘〝｟«‘“([{<');

let wordSegmenter: Intl.Segmenter | null = null;
let graphemeSegmenter: Intl.Segmenter | null = null;

/** One ICU segmenter for the process; constructing one per call is not free. */
function segmenter(): Intl.Segmenter {
  if (!wordSegmenter) wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  return wordSegmenter;
}

/** Grapheme segmenter, so a split never lands between a base and its combining jamo. */
function graphemes(): Intl.Segmenter {
  if (!graphemeSegmenter) graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return graphemeSegmenter;
}

/** True when `text` contains a script that needs script-aware segmentation. */
export function needsScriptAwareBreaking(text: string): boolean {
  return SPACE_FREE_SCRIPT.test(text);
}

/** Last code point of a string, not the last UTF-16 unit. */
function lastChar(s: string): string {
  const cp = s.length > 1 ? s.codePointAt(s.length - 2) : undefined;
  if (cp !== undefined && cp > 0xffff) return s.slice(-2);
  return s.slice(-1);
}

/** First code point of a string, not the first UTF-16 unit. */
function firstChar(s: string): string {
  return String.fromCodePoint(s.codePointAt(0) ?? 0);
}

/**
 * Split one paragraph (no newlines) into tokens that may each start a line.
 *
 * Latin-only text takes the whitespace path, unchanged from the original
 * implementation, so nothing about existing wrapping moves. Text containing a
 * space-free script goes through ICU word segmentation with kinsoku applied.
 */
export function breakTokens(para: string): BreakToken[] {
  const tokens: BreakToken[] = [];

  if (!needsScriptAwareBreaking(para)) {
    for (const word of para.split(/\s+/)) {
      if (word) tokens.push({ text: word, sepBefore: ' ' });
    }
    return tokens;
  }

  let pendingSep = '';

  for (const { segment } of segmenter().segment(para)) {
    if (!segment.trim()) {
      pendingSep += segment;
      continue;
    }

    const prev = tokens[tokens.length - 1];
    // Only glue across a zero-width boundary: whitespace is always a legal break.
    if (prev && !pendingSep && (NO_LINE_START.has(firstChar(segment)) || NO_LINE_END.has(lastChar(prev.text)))) {
      prev.text += segment;
      continue;
    }

    tokens.push({ text: segment, sepBefore: pendingSep });
    pendingSep = '';
  }

  return tokens;
}

/**
 * Last-resort break opportunities *inside* one token, for the case where the
 * token is wider than the whole wrap width and so cannot start a line that
 * fits. Pieces are graphemes, with the same kinsoku glue as `breakTokens`, so a
 * piece never opens with closing punctuation or closes with an opening bracket.
 *
 * Callers must only reach for this when the token overflows on its own —
 * splitting a token that fits would break text mid-word for no reason.
 */
export function splitWithinToken(text: string): string[] {
  const pieces: string[] = [];

  for (const { segment } of graphemes().segment(text)) {
    const prev = pieces[pieces.length - 1];
    if (prev && (NO_LINE_START.has(firstChar(segment)) || NO_LINE_END.has(lastChar(prev)))) {
      pieces[pieces.length - 1] = prev + segment;
      continue;
    }
    pieces.push(segment);
  }

  return pieces;
}
