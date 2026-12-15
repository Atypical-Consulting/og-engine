/**
 * Guards the rendered site against untraceable benchmark claims.
 *
 * Runs against the BUILT output in `dist/`, not against source. The same defect
 * class shipped three times (ATY-89, ATY-96, ATY-211) because source greps pass
 * while the rendered HTML still carries the claim: the last round was a runtime
 * multiplier (`Math.round(850 / renderTime)`) plus two counters server-rendering
 * `0.00ms` / `0x` under a benchmark attribution. Only the built HTML tells the
 * truth about what a crawler or a no-JS visitor reads.
 *
 * Usage: bun run scripts/check-benchmark-claims.ts [distDir]
 * Exit code 1 on any violation, so it blocks `astro build` and CI.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const DIST_DIR = process.argv[2] ?? join(import.meta.dir, '..', 'dist');

/**
 * The only speed multipliers the site may claim, derived from
 * `docs/site/src/content/docs/benchmarks.mdx`:
 *   - `6`  — "| Baseline | **21.57ms** | 128.75ms | **6x** |"   (benchmarks.mdx:37)
 *   - `30` — "Against the Puppeteer **cold** column — a fresh Chrome launched for
 *            every render — the ratio is **30x** (657.55ms / 21.57ms)." (benchmarks.mdx:40)
 *            This one is OUR WARM render against THEIR COLD one. It is not a
 *            serverless figure; the cold-against-cold ratio is 3.9x, and any copy
 *            that attaches `30x` to the word "serverless" is a defect (ATY-294).
 *   - `6-30` — the range form, spanning warm (6x) to fresh-browser-per-render (30x).
 *              Both endpoints are the *baseline* scenario, and the only thing
 *              that varies between them is browser reuse. Two published ratios
 *              sit outside it — 5x (long-text, warm) and 3.9x (process start) —
 *              because each changes something else, so the range is only
 *              truthful while it says which axis it varies along. See
 *              CONDITION_TOKEN below; this is enforced, not advisory.
 *
 * Change a benchmark, change this list in the same commit. Anything else
 * rendered as "<n>x faster" is a claim nobody can reproduce.
 */
const ALLOWED_MULTIPLIERS = new Set(['6', '30', '6-30']);

/** A zero-valued performance claim: `0ms`, `0.00ms`, `0x`, `0 ×`. */
const ZERO_CLAIM = /(^|[^0-9.])(0|0\.0|0\.00)\s*(ms|x|×)\b/g;

/** A three-digit-or-more multiplier, e.g. the shipped `500x` / `8500x`. */
const BIG_MULTIPLIER = /\b\d{3,}\s*x\b/g;

/** Any "<n>x faster" claim; the number is checked against ALLOWED_MULTIPLIERS. */
const MULTIPLIER_CLAIM = /\b(\d+(?:-\d+)?(?:\.\d+)?)\s*x faster\b/g;

/** How far either side of a bare multiplier we look for the word "faster". */
const ADJACENCY_WINDOW = 60;

/**
 * A multiplier is only reproducible if the reader can tell which two numbers
 * were divided, and `6-30x faster than Puppeteer` names neither. The 6 is our
 * warm render against a reused browser; the 30 is the same warm render against
 * a browser relaunched per render. The range varies along exactly one axis —
 * browser reuse — and saying so is what keeps it honest, because the site also
 * publishes a 3.9x (cold process against cold process) that sits *below* the
 * range's own floor. A reader who finds the 3.9x and not the condition has
 * caught us advertising a minimum we contradict three pages later.
 *
 * ATY-294 shipped the unconditioned form on all 43 pages, four of those in
 * JSON-LD, because it lives in site-wide `astro.config.mjs` head metadata
 * where a source grep of `src/content/` cannot see it. Hence: every allowed
 * `<n>x faster` claim must name its browser-reuse condition nearby.
 */
const CONDITION_TOKEN = /\b(browser reuse|reused browser|relaunch(?:ed|es)?|fresh browser|warm)\b/i;

/**
 * Wider than ADJACENCY_WINDOW: the condition is often the operand pair stated
 * before the ratio ("~130ms warm, ~660ms relaunched per render … 6-30x faster"),
 * which puts it a full clause away rather than a few words.
 */
const CONDITION_WINDOW = 130;

interface Violation {
  file: string;
  rule: string;
  match: string;
  context: string;
}

/**
 * Strips every tag and collapses whitespace, so a claim split across element
 * boundaries (`<div>0.00<span>ms</span></div>`) still reads as `0.00 ms`.
 */
function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * `stripTags` deletes attributes along with the tags, so until ATY-294 the
 * guard was blind to every claim that lives in an attribute rather than in body
 * text: `<meta name="description">`, `og:*`, `twitter:*` and `alt`. That is the
 * single highest-value claim surface on the site — the description is the line
 * Google prints under the homepage result, read by people who never click
 * through to check it — and it is exactly where the mismatched `30x` pairing
 * was found, by a human pulling production HTML rather than by this script.
 *
 * JSON-LD was never in that blind spot: it sits *between* `<script>` tags, so
 * `stripTags` keeps the payload. Attributes are the gap, so close it.
 *
 * Each value is returned separately and checked on its own, so an adjacency
 * window can never reach out of one tag and borrow a condition from the next.
 */
function attributeClaims(html: string): { label: string; text: string }[] {
  const claims: { label: string; text: string }[] = [];
  const metaTag = /<meta\b[^>]*>/gi;

  for (const tag of html.matchAll(metaTag)) {
    const content = /\scontent="([^"]*)"/i.exec(tag[0]);
    if (!content) continue;
    const key = /\s(?:name|property)="([^"]*)"/i.exec(tag[0]);
    claims.push({ label: `<meta ${key?.[1] ?? '?'}>`, text: decodeEntities(content[1]) });
  }

  for (const alt of html.matchAll(/<img\b[^>]*\salt="([^"]*)"[^>]*>/gi)) {
    claims.push({ label: '<img alt>', text: decodeEntities(alt[1]) });
  }

  return claims.filter((c) => c.text.trim() !== '');
}

/** Astro escapes `& < > "` in attribute values; the rest is literal UTF-8. */
function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function contextAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 50);
  const end = Math.min(text.length, index + length + 50);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function checkText(file: string, text: string): Violation[] {
  const violations: Violation[] = [];

  for (const m of text.matchAll(ZERO_CLAIM)) {
    const index = (m.index ?? 0) + m[1].length;
    violations.push({
      file,
      rule: 'zero-valued performance claim',
      match: `${m[2]}${m[0].slice(m[1].length + m[2].length)}`,
      context: contextAround(text, index, m[0].length),
    });
  }

  for (const m of text.matchAll(BIG_MULTIPLIER)) {
    const index = m.index ?? 0;
    const window = text.slice(
      Math.max(0, index - ADJACENCY_WINDOW),
      index + m[0].length + ADJACENCY_WINDOW
    );
    if (!/faster/i.test(window)) continue;
    violations.push({
      file,
      rule: 'three-digit-or-more multiplier next to "faster"',
      match: m[0],
      context: contextAround(text, index, m[0].length),
    });
  }

  for (const m of text.matchAll(MULTIPLIER_CLAIM)) {
    const index = m.index ?? 0;

    if (!ALLOWED_MULTIPLIERS.has(m[1])) {
      violations.push({
        file,
        rule: `"${m[1]}x faster" is not in benchmarks.mdx (allowed: ${[...ALLOWED_MULTIPLIERS].join(', ')})`,
        match: m[0],
        context: contextAround(text, index, m[0].length),
      });
      continue;
    }

    const window = text.slice(
      Math.max(0, index - CONDITION_WINDOW),
      index + m[0].length + CONDITION_WINDOW
    );
    if (CONDITION_TOKEN.test(window)) continue;
    violations.push({
      file,
      rule: `"${m[0]}" states no browser-reuse condition, so the reader cannot tell which two numbers were divided (ATY-294)`,
      match: m[0],
      context: contextAround(text, index, m[0].length),
    });
  }

  return violations;
}

/**
 * Returns the tag-stripped text content of the first element carrying
 * `className`, tracking nesting so inner `<span>`s come along.
 */
function elementText(html: string, className: string): string | null {
  const open = new RegExp(`<([a-zA-Z][\\w-]*)([^>]*\\sclass="[^"]*\\b${className}\\b[^"]*")[^>]*>`);
  const found = open.exec(html);
  if (!found) return null;

  const tag = found[1];
  const bodyStart = found.index + found[0].length;
  const boundary = new RegExp(`</?${tag}\\b[^>]*>`, 'g');
  boundary.lastIndex = bodyStart;

  let depth = 1;
  for (let m = boundary.exec(html); m; m = boundary.exec(html)) {
    depth += m[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return stripTags(html.slice(bodyStart, m.index));
  }
  return stripTags(html.slice(bodyStart));
}

/**
 * The negative rules above can all be satisfied by the element disappearing.
 * These assert the counters are still there AND still carry a real number, so
 * "delete the hero stat" is never a passing fix.
 */
function checkPositiveAssertions(file: string, html: string): string[] {
  const failures: string[] = [];

  for (const className of ['hr-stat-value', 'bench-hero-value']) {
    const text = elementText(html, className);
    if (text === null) {
      failures.push(`${file}: .${className} is missing from the built root HTML`);
      continue;
    }
    const number = text.match(/\d+(?:\.\d+)?/);
    if (!number) {
      failures.push(`${file}: .${className} has no numeric value (rendered: "${text}")`);
      continue;
    }
    if (Number.parseFloat(number[0]) === 0) {
      failures.push(`${file}: .${className} server-renders a zero value (rendered: "${text}")`);
    }
  }

  return failures;
}

async function htmlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.html'))
    .map((e) => join(e.parentPath ?? dir, e.name));
}

async function main(): Promise<void> {
  let files: string[];
  try {
    files = await htmlFiles(DIST_DIR);
  } catch {
    console.error(`✗ benchmark-claim guard: no built output at ${DIST_DIR} — run \`astro build\` first.`);
    process.exit(1);
  }

  if (files.length === 0) {
    console.error(`✗ benchmark-claim guard: no .html files under ${DIST_DIR} — the build produced nothing to check.`);
    process.exit(1);
  }

  const violations: Violation[] = [];
  const positiveFailures: string[] = [];
  let rootSeen = false;

  for (const file of files) {
    const rel = relative(DIST_DIR, file);
    const html = await readFile(file, 'utf8');
    violations.push(...checkText(rel, stripTags(html)));
    for (const claim of attributeClaims(html)) {
      violations.push(...checkText(`${rel} ${claim.label}`, claim.text));
    }

    if (rel === 'index.html') {
      rootSeen = true;
      positiveFailures.push(...checkPositiveAssertions(rel, html));
    }
  }

  if (!rootSeen) {
    positiveFailures.push('index.html is missing from the built output');
  }

  if (violations.length === 0 && positiveFailures.length === 0) {
    console.log(
      `✓ benchmark-claim guard: ${files.length} HTML files clean; ` +
        '.hr-stat-value and .bench-hero-value both server-render a non-zero number.'
    );
    return;
  }

  console.error('\n✗ benchmark-claim guard FAILED\n');
  for (const v of violations) {
    console.error(`  ${v.file}`);
    console.error(`    rule:  ${v.rule}`);
    console.error(`    match: ${JSON.stringify(v.match)}`);
    console.error(`    near:  ${v.context}\n`);
  }
  for (const f of positiveFailures) {
    console.error(`  missing/zero counter: ${f}`);
  }
  console.error(
    `\n  ${violations.length} claim violation(s), ${positiveFailures.length} counter assertion failure(s).`
  );
  console.error('  Every rendered speed claim must be traceable to docs/site/src/content/docs/benchmarks.mdx.\n');
  process.exit(1);
}

await main();
