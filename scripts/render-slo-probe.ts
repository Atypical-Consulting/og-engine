/**
 * Render SLO probe — reads the render latency and payload size this service
 * already reports, and fails when either moves (ATY-490).
 *
 *   bun run scripts/render-slo-probe.ts --target http://localhost:3000
 *
 * Thresholds, baselines and the verdict logic live in `scripts/lib/render-slo.ts`
 * so they can be tested without rendering 68 images. This file is the I/O half.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 * A lockfile-maintenance PR moved `@napi-rs/canvas` 1.0.3 -> 1.2.1 on
 * 2026-12-07, `ci.yml` deployed it automatically, and production rendered every
 * PNG at 3.31x the time and 3.18x the bytes for eight days. Nothing noticed. It
 * was found by reconciling a docs benchmark table by hand (ATY-397).
 *
 * `X-Render-Time-Ms` was already on every `/render` response the whole time,
 * and already in `access-control-expose-headers`. The data existed; no caller
 * read it. This script is that caller.
 *
 * ── Two signals, not one, and not derived from each other ────────────────────
 * The 7 Dec regression moved latency and PNG bytes together, so a latency-only
 * alert would have caught *this* one. It would not catch the next one. Measured
 * across the same dependency bump, same content, only the version varying:
 *
 *   gradient card, PNG    476,490 B -> 81,402 B   5.85x
 *   flat glyph tile, PNG  109,409 B -> 110,837 B  0.99x   (did not move)
 *   same content, WebP      8,022 B ->  6,400 B   0.80x   (moved the other way)
 *
 * One encoder change left one artifact untouched and made another *smaller*.
 * Size is an independent axis, so it gets its own baseline and its own verdict.
 * Neither signal is computed from the other.
 *
 * ── Why the cache does not poison the measurement ────────────────────────────
 * `/render` caches on a hash of the whole request body (src/engine/image-cache.ts),
 * so repeating one payload measures the cache, not the renderer — the second
 * call returns in ~0 ms with `X-Cache: hit`. `IMAGE_CACHE_MAX=0` does NOT fix
 * this: LRUCache evicts only when `size >= max`, so at 0 it still retains the
 * single most recent entry.
 *
 * Instead every iteration carries `variables.__slo_nonce`. It is part of the
 * cache key, so every call is a forced miss; it is referenced by no template, so
 * it puts no ink on the page. Verified 2026-12-16: three different nonces
 * produced byte-identical PNGs with `X-Cache: miss` on all three.
 *
 * This script ASSERTS `X-Cache: miss` on every sample rather than trusting that
 * reasoning — and that assertion has already earned its place. The first
 * version of this probe restarted its nonce counter at 0 each process, so the
 * second run against a warm container replayed cached keys and every sample
 * came back a hit. Without the assertion that run would have reported a ~0 ms
 * P50 and a green check, which is the one failure mode that would make this
 * probe worse than no probe.
 *
 * ── Why a container, and not the live Fly machine ────────────────────────────
 * `--target` is any og-engine with `AUTH_ENABLED=false`, which is how
 * container-render-probe.yml already runs the production image. That needs no
 * API key, which is why this probe is not blocked on one.
 *
 * It is also the better instrument for this job. The regression being hunted is
 * a code/dependency change, so the measurement wants everything else held
 * still. Fly's shared CPU, concurrent customer traffic and machine placement
 * all move the number without any commit moving, which is noise in exactly the
 * signal we are trying to read. A number off the live machine answers "how does
 * production feel right now"; a number off a pinned image answers "did our code
 * get slower", and only the second one can gate a deploy.
 *
 * What the live machine is still needed for is absolute customer-facing
 * latency. That remains unmeasured and is not what this probe claims.
 *
 * ── Build attribution ────────────────────────────────────────────────────────
 * ATY-397's standing rule: a measurement whose build is unknown is not a
 * measurement. Every report carries the probed target's own `/health` and, when
 * `--attribute-to` is reachable, production's `build.commit` — and says plainly
 * whether the two agree. A number measured against a commit production is not
 * serving is still useful, but it is not a statement about production, and the
 * report must not let those be confused.
 */

import { hostname, arch as osArch, platform as osPlatform } from 'node:os';
import { canvasVersion } from './lib/canvas-version';
import {
  BASELINES,
  BYTES_TOLERANCE,
  type CaseResult,
  judge,
  LATENCY_TRIP_FACTOR,
  median,
  percentile,
} from './lib/render-slo';

// ─── Workload ────────────────────────────────────────────────────────────────
//
// Four cases, chosen so the axes ATY-397 proved separable stay separable. Each
// one is a fixed payload: the only thing that varies between samples is the
// nonce, which draws nothing.
//
// Deliberately small. Every case costs iterations x render-time on a runner, and
// a probe nobody runs because it takes six minutes is not a probe. These four
// cover both output encoders, two canvas sizes and two templates with very
// different ink; a fifth case of the same shape would add runtime without adding
// a distinguishable failure mode.

interface ProbeCase {
  /** Stable key. Baselines are stored under it — renaming one silently orphans its history. */
  readonly key: string;
  /** What this case is for, printed in the report so a breach explains itself. */
  readonly rationale: string;
  readonly body: Record<string, unknown>;
}

const CASES: readonly ProbeCase[] = [
  {
    key: 'default-og-png',
    rationale: 'The regression shape: gradient card, PNG, 1200x630. Bytes moved 5.85x here.',
    body: {
      format: 'og',
      template: 'default',
      title: 'Render SLO baseline',
      description: 'Fixed workload for render latency and payload size.',
    },
  },
  {
    key: 'default-og-webp',
    rationale: 'Same content, WebP. Bytes moved 0.80x across the same bump — the opposite direction.',
    body: {
      format: 'og',
      template: 'default',
      title: 'Render SLO baseline',
      description: 'Fixed workload for render latency and payload size.',
      output: { format: 'webp' },
    },
  },
  {
    key: 'github-repo-og-png',
    rationale: 'A second template with different ink, so a template-local regression is distinguishable.',
    body: {
      format: 'og',
      template: 'github-repo',
      title: 'og-engine',
      description: 'Server-side image generation. No browser dependencies.',
      variables: { owner: 'atypical-consulting', stars: '4.2k', language: 'TypeScript' },
    },
  },
  {
    key: 'default-readme-png',
    rationale: 'Larger canvas (1280x640). Separates a per-pixel cost regression from a per-card one.',
    body: {
      format: 'readme',
      template: 'default',
      title: 'Render SLO baseline',
      description: 'Fixed workload for render latency and payload size.',
    },
  },
];

/**
 * Samples per case. 15 is enough for a stable median at this spread without
 * making the probe expensive: at ~100ms/render that is ~6s for all four cases.
 *
 * The median, not the mean, on purpose — one 400ms outlier from a runner
 * scheduling hiccup should not move the verdict, and on a sample this small a
 * mean lets it.
 */
const DEFAULT_ITERATIONS = 15;

/** Discarded before measuring: the first render pays font registration and JIT warmup. */
const WARMUP_ITERATIONS = 2;

/** How many times one sample will wait out a 429 before the probe gives up. */
const MAX_RATE_LIMIT_RETRIES = 4;

// ─── Measurement ─────────────────────────────────────────────────────────────

interface Sample {
  readonly ms: number;
  readonly bytes: number;
}

/**
 * Per-process nonce prefix.
 *
 * A bare counter is not enough and this is not hypothetical: the first version
 * of this script restarted the counter at 0 every process, so the second run
 * against a still-warm container replayed nonces 000000.. and every sample came
 * back `X-Cache: hit`. The assertion in renderOnce caught it, which is the whole
 * reason that assertion is there — but the probe has to be correct on a warm
 * server, not merely loud about being wrong. The prefix makes each run's keys
 * globally distinct.
 */
const RUN_NONCE = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

async function renderOnce(target: string, probeCase: ProbeCase, nonce: number, rateLimitRetries = 0): Promise<Sample> {
  const variables = {
    ...((probeCase.body.variables as Record<string, unknown> | undefined) ?? {}),
    // Part of the cache key, referenced by no template. Fixed width so the body
    // length is identical across samples within a run.
    __slo_nonce: `${RUN_NONCE}-${String(nonce).padStart(6, '0')}`,
  };

  const res = await fetch(`${target}/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...probeCase.body, variables }),
  });

  // The service rate-limits at RATE_LIMIT_MAX per RATE_LIMIT_WINDOW_MS, default
  // 100/60s. A full pass is CASES x (iterations + warmup) requests — 68 at the
  // defaults — so one run fits and two back-to-back runs do not. Measured: the
  // second consecutive run died on a 429 mid-case.
  //
  // The workflow raises the limit on its own container, which is the real fix.
  // This retry is for every other target, where the limit is not ours to set.
  // Waiting is correct rather than fatal: a 429 says nothing about render cost,
  // and dropping the sample would silently bias the median toward whatever was
  // fast enough to get through.
  if (res.status === 429) {
    // Bounded. A target configured with RATE_LIMIT_MAX=0 would otherwise spin
    // here forever reporting nothing, which is worse than saying so.
    if (rateLimitRetries >= MAX_RATE_LIMIT_RETRIES) {
      throw new Error(
        `${probeCase.key}: still rate-limited after ${MAX_RATE_LIMIT_RETRIES} waits. ` +
          'Raise RATE_LIMIT_MAX on the target or lower --iterations.',
      );
    }
    const body = (await res.json().catch(() => ({}))) as { retryAfterMs?: number };
    const waitMs = Math.min(body.retryAfterMs ?? 5_000, 65_000) + 250;
    console.error(`  (rate-limited on ${probeCase.key}; waiting ${waitMs}ms and retrying this sample)`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    // Same nonce on purpose: a 429 is refused by the limiter before the handler
    // runs, so nothing was rendered and nothing was cached under it.
    return renderOnce(target, probeCase, nonce, rateLimitRetries + 1);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(
      `${probeCase.key}: POST /render -> ${res.status}. ` +
        (res.status === 401
          ? 'The target requires an API key. This probe expects AUTH_ENABLED=false, which is how ' +
            'container-render-probe.yml runs the production image.'
          : detail.slice(0, 300)),
    );
  }

  // A cache hit would report ~0ms and a green check. Never infer the miss.
  const cache = res.headers.get('X-Cache');
  if (cache !== 'miss') {
    throw new Error(
      `${probeCase.key}: expected X-Cache: miss, got ${cache ?? 'no header'}. ` +
        'The nonce is no longer busting the cache, so every sample after the first measures ' +
        'the LRU and not the renderer. Fix the nonce before trusting any number from this run.',
    );
  }

  const header = res.headers.get('X-Render-Time-Ms');
  if (header === null) {
    throw new Error(`${probeCase.key}: response carried no X-Render-Time-Ms header.`);
  }
  const ms = Number.parseFloat(header);
  if (!Number.isFinite(ms)) {
    throw new Error(`${probeCase.key}: X-Render-Time-Ms was ${JSON.stringify(header)}, which is not a number.`);
  }

  // The server-side timing header is the latency signal; the body length is the
  // size signal. Content-Length is NOT usable as a server-side source for this:
  // Bun adds it at serialization, after middleware, so anything reading it
  // inside the app sees null (verified 2026-12-16). Client-side it is fine, but
  // the body is authoritative and free, so just count it.
  const bytes = (await res.arrayBuffer()).byteLength;

  return { ms, bytes };
}

async function measureCase(target: string, probeCase: ProbeCase, iterations: number): Promise<CaseResult> {
  let nonce = 0;

  for (let i = 0; i < WARMUP_ITERATIONS; i++) {
    await renderOnce(target, probeCase, nonce++);
  }

  const samples: Sample[] = [];
  for (let i = 0; i < iterations; i++) {
    samples.push(await renderOnce(target, probeCase, nonce++));
  }

  const times = samples.map((s) => s.ms).sort((a, b) => a - b);
  const byteSizes = samples.map((s) => s.bytes);

  return {
    key: probeCase.key,
    rationale: probeCase.rationale,
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
    minMs: times[0]!,
    maxMs: times[times.length - 1]!,
    medianBytes: median(byteSizes),
    distinctByteSizes: new Set(byteSizes).size,
    samples: samples.length,
  };
}

// ─── Build attribution ───────────────────────────────────────────────────────

interface HealthInfo {
  readonly reachable: boolean;
  readonly commit: string | null;
  readonly version: string | null;
  readonly error?: string;
}

async function readHealth(base: string): Promise<HealthInfo> {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { reachable: false, commit: null, version: null, error: `HTTP ${res.status}` };
    const body = (await res.json()) as { version?: string; build?: { commit?: string } };
    return { reachable: true, commit: body.build?.commit ?? null, version: body.version ?? null };
  } catch (err) {
    return { reachable: false, commit: null, version: null, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/**
 * A float CLI override, validated. Both thresholds are overridable on purpose:
 *
 *   - Operationally, a band that turns out too tight on a real runner should be
 *     widened by a flag in the workflow, not by a commit to the lib. A flag is
 *     reversible in one edit and leaves the committed default honest.
 *   - It is also how the trip is demonstrated without shipping test-only code
 *     paths into the probe: pass a deliberately absurd threshold and watch a
 *     known-good target breach. A probe nobody has ever seen fail is a probe
 *     nobody should trust.
 */
function floatArg(name: string, fallback: number): number {
  const raw = arg(name, '');
  if (raw === '') return fallback;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} must be a positive number, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Which `@napi-rs/canvas` the reported numbers were produced by — stated with
 * the one qualification that makes it honest (ATY-504).
 *
 * This probe renders nothing itself: it POSTs to a target and reads that
 * target's `X-Render-Time-Ms` and body length. So the version resolved in *this*
 * process is the authoritative answer only when the target is served by this
 * same tree. Against a container or a Fly machine it describes the probe host,
 * which is not the thing being measured, and the report must not let those read
 * as the same claim.
 *
 * `/health` does not currently expose the renderer's own canvas version, so
 * there is no way to read it off a remote target. Until it does, a remote run
 * says so in as many words rather than printing a version that looks
 * authoritative and is not.
 */
function canvasAttribution(target: string): string {
  const version = canvasVersion();
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$|\/)/.test(target);
  return local
    ? `${version} (resolved in this tree, which also serves the target — authoritative for the numbers below)`
    : `${version} in the PROBE HOST only — the target renders with its own copy, which /health does not report. ` +
        'Do not read this as the version that produced the numbers below.';
}

export async function main(): Promise<number> {
  const target = arg('target', 'http://localhost:3000').replace(/\/$/, '');
  const attributeTo = arg('attribute-to', 'https://og-engine.com').replace(/\/$/, '');
  const iterations = Number.parseInt(arg('iterations', String(DEFAULT_ITERATIONS)), 10);
  const platformKey = arg('platform', `${osPlatform()}/${osArch()}`);
  const latencyTripFactor = floatArg('latency-trip-factor', LATENCY_TRIP_FACTOR);
  const bytesTolerance = floatArg('bytes-tolerance', BYTES_TOLERANCE);
  const emitBaselines = flag('emit-baselines');
  const json = flag('json');

  if (!Number.isInteger(iterations) || iterations < 1) {
    console.error(`--iterations must be a positive integer, got ${JSON.stringify(arg('iterations', ''))}`);
    return 2;
  }

  const [targetHealth, prodHealth] = await Promise.all([
    readHealth(target),
    attributeTo === target ? Promise.resolve(null) : readHealth(attributeTo),
  ]);

  if (!targetHealth.reachable) {
    console.error(`::error::probe target ${target} is not answering /health (${targetHealth.error}).`);
    console.error('The probe could not be taken. This is not a latency or size finding.');
    return 2;
  }

  const results: CaseResult[] = [];
  for (const probeCase of CASES) {
    results.push(await measureCase(target, probeCase, iterations));
  }

  const platformBaselines = BASELINES[platformKey] ?? {};
  const verdicts = results.map((r) => judge(r, platformBaselines[r.key], latencyTripFactor, bytesTolerance));

  // Under --json, stdout carries the JSON document and nothing else, so it can
  // be piped straight into jq. Everything human-facing — including the Actions
  // annotations, which the runner picks up from either stream — goes to stderr.
  const say = json ? (line: string) => console.error(line) : (line: string) => console.log(line);

  const attribution =
    prodHealth === null
      ? 'target is the attribution source'
      : !prodHealth.reachable
        ? `UNKNOWN — ${attributeTo}/health unreachable (${prodHealth.error})`
        : prodHealth.commit === null
          ? `UNKNOWN — ${attributeTo}/health carries no build.commit`
          : targetHealth.commit === null
            ? `PARTIAL — production serves ${prodHealth.commit}, probed target reports no build.commit ` +
              '(a dev/container build). The numbers below describe the probed code, not necessarily production.'
            : prodHealth.commit === targetHealth.commit
              ? `MATCHES — probed build and production are both ${prodHealth.commit}`
              : `DIVERGED — probed build is ${targetHealth.commit}, production serves ${prodHealth.commit}. ` +
                'These numbers are NOT a statement about production.';

  if (json) {
    console.log(
      JSON.stringify(
        {
          probedAt: new Date().toISOString(),
          host: hostname(),
          platform: platformKey,
          target,
          iterations,
          build: {
            target: { commit: targetHealth.commit, version: targetHealth.version },
            production: prodHealth && { commit: prodHealth.commit, version: prodHealth.version, url: attributeTo },
            attribution,
            canvas: canvasAttribution(target),
          },
          thresholds: {
            latencyTripFactor,
            bytesTolerance,
            committedDefaults: { latencyTripFactor: LATENCY_TRIP_FACTOR, bytesTolerance: BYTES_TOLERANCE },
          },
          cases: verdicts.map((v) => ({
            ...v.result,
            baseline: v.baseline ?? null,
            status: v.status,
            findings: v.findings,
          })),
        },
        null,
        2,
      ),
    );
  } else {
    const overridden =
      latencyTripFactor !== LATENCY_TRIP_FACTOR || bytesTolerance !== BYTES_TOLERANCE ? '  (OVERRIDDEN via CLI)' : '';
    say('── Render SLO probe ─────────────────────────────────────────');
    say(`target      ${target}`);
    say(`platform    ${platformKey}`);
    say(`iterations  ${iterations} per case (+${WARMUP_ITERATIONS} warmup, discarded)`);
    say(
      `thresholds  latency > ${latencyTripFactor}x baseline P50 | bytes outside +/-${bytesTolerance * 100}%${overridden}`,
    );
    say('');
    say(`target build      ${targetHealth.commit ?? 'none reported'} (v${targetHealth.version ?? '?'})`);
    if (prodHealth) {
      say(`production build  ${prodHealth.commit ?? 'unknown'} (v${prodHealth.version ?? '?'}) @ ${attributeTo}`);
    }
    say(`attribution       ${attribution}`);
    say(`@napi-rs/canvas   ${canvasAttribution(target)}`);
    say('');

    for (const v of verdicts) {
      const r = v.result;
      const mark = v.status === 'ok' ? 'ok     ' : v.status === 'breach' ? 'BREACH ' : 'no-base';
      say(`${mark} ${r.key}`);
      say(`         ${r.rationale}`);
      say(
        `         P50 ${r.p50Ms.toFixed(2)}ms  P95 ${r.p95Ms.toFixed(2)}ms  ` +
          `(min ${r.minMs.toFixed(2)} max ${r.maxMs.toFixed(2)}, n=${r.samples})`,
      );
      say(`         median payload ${r.medianBytes} B  (${r.distinctByteSizes} distinct size(s))`);
      if (v.baseline) {
        say(
          `         baseline P50 ${v.baseline.p50Ms.toFixed(2)}ms / ${v.baseline.bytes} B  ->  ` +
            `${(r.p50Ms / v.baseline.p50Ms).toFixed(2)}x time, ${(r.medianBytes / v.baseline.bytes).toFixed(3)}x bytes`,
        );
      }
      for (const f of v.findings) {
        say(`         !! ${f}`);
      }
      say('');
    }
  }

  // ─── Emit baselines for committing ───
  const missing = verdicts.filter((v) => v.status === 'no-baseline');
  if (emitBaselines || missing.length > 0) {
    const block = Object.fromEntries(
      results.map((r) => [r.key, { p50Ms: Number(r.p50Ms.toFixed(2)), bytes: r.medianBytes }]),
    );
    say(`Baseline block for '${platformKey}' — paste into BASELINES in scripts/lib/render-slo.ts:`);
    say(`  '${platformKey}': ${JSON.stringify(block, null, 2).split('\n').join('\n  ')},`);
    say('');
  }

  // ─── Exit ───
  const breached = verdicts.filter((v) => v.status === 'breach');
  if (breached.length > 0) {
    for (const v of breached) {
      for (const f of v.findings) {
        say(`::error title=Render SLO breach (${v.result.key})::${f}`);
      }
    }
    say(
      `FAIL: ${breached.length} of ${verdicts.length} case(s) breached. ` +
        'Escalate per the runbook in docs/analysis/render-slo.md.',
    );
    return 1;
  }

  if (missing.length > 0) {
    say(
      `::notice::no baseline for platform '${platformKey}' on ${missing.length} case(s) — nothing was asserted. ` +
        'Commit the block above to start gating this platform.',
    );
    // Deliberately 0. "I have no baseline" is not a regression, and the house
    // posture is that a probe fails only when the probe could not be taken.
    return 0;
  }

  say(`PASS: ${verdicts.length} case(s) within threshold.`);
  return 0;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(
        `::error::render SLO probe could not complete: ${err instanceof Error ? err.message : String(err)}`,
      );
      // 2, not 1: the probe did not run. A caller must be able to tell "could
      // not measure" from "measured, and it is bad" — opposite responses.
      process.exit(2);
    });
}
