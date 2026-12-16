/**
 * Render SLO thresholds, baselines and verdict logic (ATY-490).
 *
 * Split from `scripts/render-slo-probe.ts` so the part that decides whether a
 * number is a regression is testable without starting a service and rendering
 * 68 images. The probe does I/O; this file does arithmetic and judgement.
 *
 * Context for every constant below is in the probe's header block.
 */

// ─── Thresholds ──────────────────────────────────────────────────────────────

/**
 * Latency trips at this multiple of the baseline P50.
 *
 * 2.0x, and the arithmetic for it — not a round number picked for looking like
 * one, though it lands on one:
 *
 *   Noise floor:  1.50x. Worst per-case P50 spread across 5 independent runs on
 *                 an idle host with nothing changing (measured 2026-12-16,
 *                 `default-og-png`: 78.63 / 81.20 / 86.08 / 98.05 / 118.27 ms).
 *   The event:    3.31x. The 7 Dec canvas regression. The pin restores PNG P50
 *                 to ~47ms on linux/amd64 at 1200x630, so it served ~155ms.
 *
 * The trip belongs between those, and the geometric centre is
 * sqrt(1.50 x 3.31) = 2.23x. 2.0x is deliberately a little below that centre,
 * biased toward catching rather than toward silence.
 *
 * What this costs, stated plainly: a genuine 1.9x regression passes. That is an
 * accepted gap, not an oversight — closing it needs run-over-run trending
 * rather than a tighter constant, because at 15 samples the P50 itself moves
 * 1.5x. Narrowing the band without more samples per run would buy false alarms,
 * and a probe that cries wolf gets muted, which is the state this card exists
 * to leave behind.
 *
 * 1.50x is a laptop figure. The first few linux/amd64 runs should be read for
 * runner variance before this number is trusted to gate — see the runbook at
 * docs/analysis/render-slo.md.
 */
export const LATENCY_TRIP_FACTOR = 2.0;

/**
 * Bytes trip outside +/- this fraction of baseline.
 *
 * 0.05 (5%), which for a deterministic quantity is already loose. Measured over
 * 5 independent runs x 15 samples, every case returned the same median to the
 * byte every run — zero observed variance — and the same payload rendered under
 * @napi-rs/canvas 1.0.11 and 1.2.1 on darwin/arm64 produced an identical
 * sha256. So the honest band is 0%; 5% is pure headroom for the things that
 * legitimately move bytes without being a regression: a font file updated by
 * `fonts:download`, a template copy tweak, a gradient stop change.
 *
 * Anything past 5% is a real change to what we encode or how. The 7 Dec event
 * was +218% on this workload's `default-og-png` case and -20% on WebP; both
 * clear this band by a wide margin, so the headroom costs no sensitivity to the
 * failure it was built for.
 */
export const BYTES_TOLERANCE = 0.05;

// ─── Baselines ───────────────────────────────────────────────────────────────
//
// Keyed by platform, because neither signal is portable across them.
//
// Latency obviously is not — different CPU. Bytes are not either, and that is
// MEASURED rather than assumed: on darwin/arm64 the 7 Dec regression does not
// reproduce at all. The same payload under @napi-rs/canvas 1.0.11 and 1.2.1
// returned byte-identical PNGs (80,180 B, sha256 53fd5d1c…) on 2026-12-16,
// while the same bump inflated PNGs 3.18x inside the linux/amd64 production
// image. Whatever changed in that release is platform-specific.
//
// The consequence is load-bearing and is the main caveat on this whole card:
// **a darwin/arm64 run cannot detect the regression this probe exists to
// catch.** Only the linux/amd64 baseline gates anything real. The darwin
// numbers are kept because they make the probe runnable and reviewable on a
// laptop, not because they would have caught ATY-397.
//
// Missing platform => the probe reports and exits 0 with the numbers to commit.
// That follows the house posture for probes (container-memory-probe.yml,
// stripe-price-probe.yml): fail only when the probe could not be taken, because
// a green check that means "I measured nothing" is the lie to avoid.

export interface Baseline {
  readonly p50Ms: number;
  readonly bytes: number;
}

export const BASELINES: Record<string, Record<string, Baseline>> = {
  // Measured 2026-12-16 on darwin/arm64 (Apple silicon, @napi-rs/canvas 1.0.11,
  // the version ATY-397 pinned), 5 runs x 15 samples.
  //
  // p50Ms is the MEDIAN OF 5 run P50s, not one run's P50. A single run's P50
  // varies by up to 1.50x, so seeding from one run would bake that run's luck
  // into the baseline and shift every later comparison. Bytes needed no such
  // treatment: all 5 runs agreed exactly.
  'darwin/arm64': {
    'default-og-png': { p50Ms: 86.08, bytes: 80180 },
    'default-og-webp': { p50Ms: 99.91, bytes: 14070 },
    'github-repo-og-png': { p50Ms: 89.5, bytes: 92748 },
    'default-readme-png': { p50Ms: 85.6, bytes: 84070 },
  },
  // Measured 2026-12-16 inside the production image on an ubuntu-latest runner —
  // run 49678798054 on PR #214, 15 samples per case. This is the platform that
  // gates: it is what the Fly machine runs, and the only one on which the
  // ATY-397 regression is observable at all.
  //
  // SEEDED FROM ONE RUN. The darwin block above is the median of five run P50s
  // precisely because a single run's P50 moves up to 1.50x. This block could not
  // be built that way: only a linux/amd64 runner can produce it, and the probe
  // runs once per push. So the two axes are not equally trustworthy today.
  //
  //   bytes  — trustworthy now. Deterministic, and the cross-platform deltas are
  //            tiny and consistent (80,190 here vs 80,180 on darwin/arm64;
  //            14,084 vs 14,070) — what a deterministic encoder built against a
  //            different libc looks like, and nothing like the 3.18x this probe
  //            is hunting.
  //   p50Ms  — PROVISIONAL. One sample of a stochastic quantity, taken on a
  //            shared runner with noisier neighbours than the idle laptop the
  //            1.50x noise floor came from. The 2.0x band puts the PNG trip at
  //            ~63ms against a 31.57ms seed; if hosted-runner variance exceeds a
  //            laptop's, that false-alarms before it ever catches anything.
  //
  // The latency band for this platform is therefore to be re-derived from the
  // first week of daily runs rather than trusted on day one. Owner named in
  // docs/analysis/render-slo.md §5. Raising p50Ms after reading real variance is
  // a threshold correction; raising it because a run went red is the baseline
  // laundering the runbook forbids. The distinction is the evidence, not the
  // direction.
  'linux/amd64': {
    // ATY-545 DEMONSTRATION ONLY — reverted in the next commit on this branch.
    // 1.0ms puts the trip at 2.0ms against a ~32ms reality, so the probe exits 1
    // and the dispatch run reaches the rolling-issue filing step. Only this case
    // is falsified; the other three still compare against the real baseline,
    // which is itself part of what the run demonstrates.
    'default-og-png': { p50Ms: 1.0, bytes: 80190 },
    'default-og-webp': { p50Ms: 42.55, bytes: 14084 },
    'github-repo-og-png': { p50Ms: 32.94, bytes: 89834 },
    'default-readme-png': { p50Ms: 33.35, bytes: 84034 },
  },
};

// ─── Statistics ──────────────────────────────────────────────────────────────

/**
 * Nearest-rank percentile over an ALREADY-SORTED ascending array.
 *
 * Nearest-rank rather than interpolating: on n=15 this returns a value that was
 * actually observed, instead of inventing one between two samples that never
 * happened. Returns NaN for an empty input rather than throwing, so a caller
 * reporting on a case that produced no samples says "NaN" instead of dying
 * halfway through a report.
 */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]!;
}

/** Median of an unsorted array. Does not mutate the input. */
export function median(values: readonly number[]): number {
  return percentile(
    [...values].sort((a, b) => a - b),
    50,
  );
}

// ─── Verdicts ────────────────────────────────────────────────────────────────

export interface CaseResult {
  readonly key: string;
  readonly rationale: string;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly medianBytes: number;
  /** Distinct byte sizes seen. >1 means the payload was not actually fixed. */
  readonly distinctByteSizes: number;
  readonly samples: number;
}

export type Status = 'ok' | 'breach' | 'no-baseline';

export interface Verdict {
  readonly result: CaseResult;
  readonly baseline: Baseline | undefined;
  readonly status: Status;
  readonly findings: string[];
}

/**
 * Compare one case's measurement against its baseline.
 *
 * Latency and bytes are judged independently and both findings are reported —
 * the point of ATY-490 is that they are separable axes, so a byte breach must
 * surface even when latency is fine, and the WebP case must be able to stay
 * green while the PNG case trips.
 */
export function judge(
  result: CaseResult,
  baseline: Baseline | undefined,
  latencyTripFactor: number = LATENCY_TRIP_FACTOR,
  bytesTolerance: number = BYTES_TOLERANCE,
): Verdict {
  if (!baseline) {
    return { result, baseline, status: 'no-baseline', findings: [] };
  }

  const findings: string[] = [];

  const latencyFactor = result.p50Ms / baseline.p50Ms;
  if (latencyFactor > latencyTripFactor) {
    findings.push(
      `latency P50 ${result.p50Ms.toFixed(2)}ms is ${latencyFactor.toFixed(2)}x the ${baseline.p50Ms.toFixed(2)}ms ` +
        `baseline (trips above ${latencyTripFactor.toFixed(2)}x)`,
    );
  }

  const byteFactor = result.medianBytes / baseline.bytes;
  const byteDrift = Math.abs(byteFactor - 1);
  if (byteDrift > bytesTolerance) {
    const direction = byteFactor > 1 ? 'larger' : 'smaller';
    findings.push(
      `median payload ${result.medianBytes} B is ${byteFactor.toFixed(3)}x the ${baseline.bytes} B baseline ` +
        `(${(byteDrift * 100).toFixed(1)}% ${direction}, trips past +/-${(bytesTolerance * 100).toFixed(3)}%)`,
    );
  }

  // Not a threshold breach, but it invalidates the byte comparison: the payload
  // was supposed to be fixed, so differing sizes mean the nonce is drawing ink
  // or something else is varying. Report it rather than silently comparing a
  // median of a moving target.
  if (result.distinctByteSizes > 1) {
    findings.push(
      `payload size was not constant across ${result.samples} samples ` +
        `(${result.distinctByteSizes} distinct sizes) — the workload is no longer fixed, so the byte ` +
        'baseline for this case is comparing against a moving target',
    );
  }

  return { result, baseline, status: findings.length > 0 ? 'breach' : 'ok', findings };
}
