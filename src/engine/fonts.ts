import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { GlobalFonts } from '@napi-rs/canvas';
import { CURATED_FONTS, type CuratedFontEntry, FALLBACK_FONTS, isCuratedFont } from './font-catalog';

/**
 * Legacy alias for backward compatibility. Use CURATED_FONTS directly in new code.
 *
 * The shape changed slightly (added `slug`, `category`, `subsets`; removed `scripts`)
 * but the legacy `scripts` field is derived from `subsets` for any caller that
 * still needs it.
 */
export type FontEntry = CuratedFontEntry & { scripts: string[] };

/** All fonts the API server is configured to support. */
export const FONTS: FontEntry[] = CURATED_FONTS.map((f) => ({
  ...f,
  scripts: f.subsets.map((s) => (s === 'latin' ? 'Latin' : s === 'cjk' ? 'CJK' : s === 'arabic' ? 'Arabic' : s)),
}));

const FONT_NAMES = FONTS.map((f) => f.name);

let registered = false;

export async function registerFonts(fontsDir: string): Promise<string[]> {
  if (registered) return FONT_NAMES;

  const loaded: string[] = [];

  for (const entry of FONTS) {
    if (await registerFamily(fontsDir, entry.slug, entry.family, entry.name)) {
      loaded.push(entry.name);
    }
  }

  // Fallback-only families. They are registered into the same GlobalFonts
  // collection so the canvas can resolve codepoints no curated family covers
  // (emoji), but they are not returned as selectable font names.
  const fallbacks: string[] = [];
  for (const entry of FALLBACK_FONTS) {
    if (await registerFamily(fontsDir, entry.slug, entry.family, entry.name)) {
      fallbacks.push(entry.name);
    } else {
      console.warn(`Fallback font missing: ${entry.name} — ${entry.reason}`);
    }
  }

  registered = true;
  console.log(`Registered ${loaded.length} font families: ${loaded.join(', ')}`);
  console.log(`Registered ${fallbacks.length} fallback families: ${fallbacks.join(', ') || '(none)'}`);
  return loaded;
}

/** Register every .ttf under `fontsDir/slug` as `family`. Returns false if nothing was registered. */
async function registerFamily(fontsDir: string, slug: string, family: string, name: string): Promise<boolean> {
  const dir = join(fontsDir, slug);

  try {
    await stat(dir);
  } catch {
    console.warn(`Font directory missing: ${dir} — skipping ${name}`);
    return false;
  }

  const ttfFiles = (await readdir(dir)).filter((f) => f.endsWith('.ttf'));

  for (const file of ttfFiles) {
    GlobalFonts.registerFromPath(join(dir, file), family);
  }

  return ttfFiles.length > 0;
}

export function getFontByName(name: string): FontEntry {
  return FONTS.find((f) => f.name === name) ?? FONTS[0];
}

export function isValidFont(name: string): boolean {
  return isCuratedFont(name);
}
