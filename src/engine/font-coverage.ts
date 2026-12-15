/**
 * Minimal TrueType `cmap` reader: answers "does this font file have a glyph
 * for this codepoint?".
 *
 * This exists because advance width lies. `measureText('📅')` returns a
 * plausible non-zero width even when the renderer has no glyph for the
 * codepoint and will draw `▯` — which is how a missing emoji font stayed
 * invisible in production. Glyph coverage is the honest signal.
 *
 * Only formats 4 (BMP) and 12 (full Unicode) are decoded; between them they
 * cover every font in fonts/. Unknown subtable formats are skipped rather than
 * guessed at, so a `false` means "no format 4/12 subtable maps this codepoint",
 * never "probably not".
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** True if any cmap subtable in `font` maps `codepoint` to a non-zero glyph id. */
export function fontCoversCodepoint(font: Buffer, codepoint: number): boolean {
  const cmap = findTable(font, 'cmap');
  if (cmap === null) return false;

  const numSubtables = font.readUInt16BE(cmap + 2);

  for (let i = 0; i < numSubtables; i++) {
    const record = cmap + 4 + i * 8;
    if (record + 8 > font.length) break;

    const subtable = cmap + font.readUInt32BE(record + 4);
    if (subtable + 4 > font.length) continue;

    const format = font.readUInt16BE(subtable);
    if (format === 4 && format4Glyph(font, subtable, codepoint) !== 0) return true;
    if (format === 12 && format12Glyph(font, subtable, codepoint) !== 0) return true;
  }

  return false;
}

/** Byte offset of `tag` in the sfnt table directory, or null if absent. */
function findTable(font: Buffer, tag: string): number | null {
  if (font.length < 12) return null;

  const numTables = font.readUInt16BE(4);

  for (let i = 0; i < numTables; i++) {
    const record = 12 + i * 16;
    if (record + 16 > font.length) break;
    if (font.toString('ascii', record, record + 4) === tag) {
      return font.readUInt32BE(record + 8);
    }
  }

  return null;
}

function format4Glyph(font: Buffer, subtable: number, codepoint: number): number {
  if (codepoint > 0xffff) return 0;

  const segCount = font.readUInt16BE(subtable + 6) / 2;
  const endCodes = subtable + 14;
  const startCodes = endCodes + segCount * 2 + 2;
  const idDeltas = startCodes + segCount * 2;
  const idRangeOffsets = idDeltas + segCount * 2;
  if (idRangeOffsets + segCount * 2 > font.length) return 0;

  for (let seg = 0; seg < segCount; seg++) {
    if (font.readUInt16BE(endCodes + seg * 2) < codepoint) continue;
    if (font.readUInt16BE(startCodes + seg * 2) > codepoint) return 0;

    const idRangeOffset = font.readUInt16BE(idRangeOffsets + seg * 2);
    if (idRangeOffset === 0) {
      return (codepoint + font.readInt16BE(idDeltas + seg * 2)) & 0xffff;
    }

    const start = font.readUInt16BE(startCodes + seg * 2);
    const glyphAddr = idRangeOffsets + seg * 2 + idRangeOffset + (codepoint - start) * 2;
    if (glyphAddr + 2 > font.length) return 0;

    const glyph = font.readUInt16BE(glyphAddr);
    return glyph === 0 ? 0 : (glyph + font.readInt16BE(idDeltas + seg * 2)) & 0xffff;
  }

  return 0;
}

function format12Glyph(font: Buffer, subtable: number, codepoint: number): number {
  const numGroups = font.readUInt32BE(subtable + 12);

  // Groups are sorted by startCharCode, so binary search.
  let lo = 0;
  let hi = numGroups - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const group = subtable + 16 + mid * 12;
    if (group + 12 > font.length) return 0;

    const start = font.readUInt32BE(group);
    const end = font.readUInt32BE(group + 4);

    if (codepoint < start) hi = mid - 1;
    else if (codepoint > end) lo = mid + 1;
    else return font.readUInt32BE(group + 8) + (codepoint - start);
  }

  return 0;
}

/** Absolute paths of every .ttf under `fontsDir`, one level deep (fonts/<slug>/*.ttf). */
export async function listFontFiles(fontsDir: string): Promise<string[]> {
  const files: string[] = [];

  for (const slug of await readdir(fontsDir)) {
    const dir = join(fontsDir, slug);
    if (!(await stat(dir)).isDirectory()) continue;

    for (const file of await readdir(dir)) {
      if (file.endsWith('.ttf')) files.push(join(dir, file));
    }
  }

  return files.sort();
}

/** Paths of the font files under `fontsDir` that cover `codepoint`. */
export async function filesCoveringCodepoint(fontsDir: string, codepoint: number): Promise<string[]> {
  const covering: string[] = [];

  for (const path of await listFontFiles(fontsDir)) {
    if (fontCoversCodepoint(await readFile(path), codepoint)) covering.push(path);
  }

  return covering;
}
