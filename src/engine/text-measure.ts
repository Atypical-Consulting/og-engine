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

export function measureLines(text: string, font: string, maxWidth: number): MeasuredLine[] {
  if (!text || maxWidth <= 0) return [];

  const cacheKey = `${text}\0${font}\0${maxWidth}`;
  const cached = lineCache.get(cacheKey);
  if (cached) return cached;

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
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}
