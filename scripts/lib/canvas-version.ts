/**
 * The resolved `@napi-rs/canvas` version, read from the package that is
 * actually installed in this environment.
 *
 * Every glyph verdict in this repo is a measurement *of that library*, not of
 * our code: whether a codepoint rasterizes at all, and whether a CSS family
 * list is consulted, are both its behaviour. So the version belongs next to the
 * table, in the log, permanently — the same way a `shellcheck --version` line
 * belongs next to a shellcheck verdict.
 *
 * The concrete reason this exists (ATY-240): a container probe was read as
 * green on 1.2.1 while `dev` had been deliberately pinned back to 1.0.11, so
 * the PASS described a renderer that was not going to run the code. A version
 * printed in the log makes that mismatch visible in the evidence itself rather
 * than something a reviewer has to go and check against `bun.lock`.
 *
 * Reads the installed `package.json` rather than `bun.lock`, because the lock
 * says what *should* be installed and this needs to say what *is*. Those two
 * disagreeing is the exact failure being guarded against.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * Returns the installed version, or `unknown (<reason>)` — never throws. A
 * probe must not fail because it could not read a version string; the verdict
 * it reports is more important than the label on it.
 */
export function canvasVersion(): string {
  try {
    const pkgPath = require.resolve('@napi-rs/canvas/package.json');
    const { version } = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return version ?? 'unknown (no version field)';
  } catch (error) {
    return `unknown (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** The line both container scripts print above their table. */
export function canvasVersionLine(): string {
  return `@napi-rs/canvas: ${canvasVersion()}  <- the library under test; every verdict below is of THIS version`;
}
