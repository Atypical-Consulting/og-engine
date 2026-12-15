import { createCanvas } from '@napi-rs/canvas';
import { LRUCache } from './cache';
import { breakTokens, needsScriptAwareBreaking, splitWithinToken } from './line-break';

export interface MeasuredLine {
  text: string;
  width: number;
}

const measureCanvas = createCanvas(1, 1);
const measureCtx = measureCanvas.getContext('2d');

const lineCache = new LRUCache<string, MeasuredLine[]>(2000);

export interface TextMeasureProfile {
  /** Wall time spent inside text measurement, in milliseconds. */
  ms: number;
  /** Number of measurement entry points called. */
  calls: number;
  /** Calls served from the line cache (no glyph measurement performed). */
  cacheHits: number;
}

// Null unless a caller opened a profile. When null, measurement takes no
// timing calls at all, so the uninstrumented path stays free.
let activeProfile: TextMeasureProfile | null = null;

/** Start accumulating text-measurement time. Replaces any open profile. */
export function beginTextMeasureProfile(): void {
  activeProfile = { ms: 0, calls: 0, cacheHits: 0 };
}

/** Stop accumulating and return the totals. Safe to call without a begin. */
export function endTextMeasureProfile(): TextMeasureProfile {
  const profile = activeProfile ?? { ms: 0, calls: 0, cacheHits: 0 };
  activeProfile = null;
  return profile;
}

export function measureLines(text: string, font: string, maxWidth: number): MeasuredLine[] {
  if (!text || maxWidth <= 0) return [];

  const p = activeProfile;
  const start = p ? performance.now() : 0;
  if (p) p.calls++;

  const cacheKey = `${text}\0${font}\0${maxWidth}`;
  const cached = lineCache.get(cacheKey);
  if (cached) {
    if (p) {
      p.cacheHits++;
      p.ms += performance.now() - start;
    }
    return cached;
  }

  measureCtx.font = font;
  const lines: MeasuredLine[] = [];

  for (const para of text.split('\n')) {
    if (!para.trim()) {
      lines.push({ text: '', width: 0 });
      continue;
    }

    let cur = '';
    let curW = 0;

    const place = (text: string, sepBefore: string) => {
      const ww = measureCtx.measureText(text).width;
      const sep = cur ? sepBefore : '';
      const sp = sep ? measureCtx.measureText(sep).width : 0;

      if (curW + sp + ww > maxWidth && cur) {
        lines.push({ text: cur, width: curW });
        cur = text;
        curW = ww;
      } else {
        cur += sep + text;
        curW += sp + ww;
      }
    };

    for (const token of breakTokens(para)) {
      // A token wider than the entire wrap width cannot start a line that fits,
      // so greedy placement would emit it as one overflowing line. Korean is the
      // common case: ICU returns a space-free Hangul run as a single word. Fall
      // back to break opportunities inside the token, for space-free scripts
      // only — mid-word breaking of Latin is not this change's business.
      if (needsScriptAwareBreaking(token.text) && measureCtx.measureText(token.text).width > maxWidth) {
        let sep = token.sepBefore;
        for (const piece of splitWithinToken(token.text)) {
          place(piece, sep);
          sep = '';
        }
        continue;
      }

      place(token.text, token.sepBefore);
    }

    if (cur) lines.push({ text: cur, width: curW });
  }

  lineCache.set(cacheKey, lines);
  if (p) p.ms += performance.now() - start;
  return lines;
}

export function clearMeasureCache(): void {
  lineCache.clear();
}

export function getMeasureCacheSize(): number {
  return lineCache.size;
}

export function measureTextWidth(text: string, font: string): number {
  if (!text) return 0;

  const p = activeProfile;
  const start = p ? performance.now() : 0;

  measureCtx.font = font;
  const width = measureCtx.measureText(text).width;

  if (p) {
    p.calls++;
    p.ms += performance.now() - start;
  }
  return width;
}
