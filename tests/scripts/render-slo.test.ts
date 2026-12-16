import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BASELINES,
  BYTES_TOLERANCE,
  type CaseResult,
  judge,
  LATENCY_TRIP_FACTOR,
  median,
  percentile,
} from '../../scripts/lib/render-slo';

/**
 * These tests exist to fail when the render SLO alarm stops alarming (ATY-490).
 *
 * The regression this guards against ran live for eight days because nothing
 * read a signal the service was already emitting. The second-order version of
 * that failure is an alarm that exists, runs green, and would not fire — so the
 * assertions below are about the trip itself, not about report formatting.
 */

/** A measurement, defaulted to something unremarkable; override one field per test. */
function result(over: Partial<CaseResult> = {}): CaseResult {
  return {
    key: 'default-og-png',
    rationale: 'test',
    p50Ms: 86.08,
    p95Ms: 120,
    minMs: 70,
    maxMs: 130,
    medianBytes: 80180,
    distinctByteSizes: 1,
    samples: 15,
    ...over,
  };
}

const BASE = { p50Ms: 86.08, bytes: 80180 };

describe('judge — the latency axis', () => {
  it('passes an unchanged measurement', () => {
    const v = judge(result(), BASE);
    expect(v.status).toBe('ok');
    expect(v.findings).toEqual([]);
  });

  it('fires on the ATY-397 regression: 3.31x the baseline P50', () => {
    const v = judge(result({ p50Ms: BASE.p50Ms * 3.31 }), BASE);
    expect(v.status).toBe('breach');
    expect(v.findings.join(' ')).toMatch(/latency P50 .* is 3\.31x/);
  });

  it('tolerates the measured 1.50x run-to-run noise floor', () => {
    // If this ever fails, the probe has become a false-alarm generator: 1.50x is
    // the worst spread observed with nothing changing at all.
    const v = judge(result({ p50Ms: BASE.p50Ms * 1.5 }), BASE);
    expect(v.status).toBe('ok');
  });

  it('does not fire exactly at the threshold, only past it', () => {
    expect(judge(result({ p50Ms: BASE.p50Ms * LATENCY_TRIP_FACTOR }), BASE).status).toBe('ok');
    expect(judge(result({ p50Ms: BASE.p50Ms * (LATENCY_TRIP_FACTOR + 0.01) }), BASE).status).toBe('breach');
  });

  it('never fires on a faster render', () => {
    expect(judge(result({ p50Ms: 1 }), BASE).status).toBe('ok');
  });
});

describe('judge — the payload size axis', () => {
  it('fires on the ATY-397 byte inflation: 3.18x', () => {
    const v = judge(result({ medianBytes: Math.round(BASE.bytes * 3.18) }), BASE);
    expect(v.status).toBe('breach');
    expect(v.findings.join(' ')).toMatch(/median payload .* larger/);
  });

  /**
   * The whole reason size is alerted on separately. ATY-397 measured WebP bytes
   * *falling* 0.80x across the same bump that tripled PNG bytes, so a one-sided
   * "bigger is bad" check would have called that case healthy.
   */
  it('fires when bytes SHRINK, not just when they grow', () => {
    const v = judge(result({ medianBytes: Math.round(BASE.bytes * 0.8) }), BASE);
    expect(v.status).toBe('breach');
    expect(v.findings.join(' ')).toMatch(/smaller/);
  });

  it('tolerates drift inside the band in both directions', () => {
    expect(judge(result({ medianBytes: Math.round(BASE.bytes * 1.04) }), BASE).status).toBe('ok');
    expect(judge(result({ medianBytes: Math.round(BASE.bytes * 0.96) }), BASE).status).toBe('ok');
  });

  it('fires just past the band', () => {
    const justPast = Math.ceil(BASE.bytes * (1 + BYTES_TOLERANCE) + 1);
    expect(judge(result({ medianBytes: justPast }), BASE).status).toBe('breach');
  });
});

describe('judge — the two axes are independent', () => {
  /**
   * The card's core claim: latency and bytes are separable. A byte-only
   * regression must breach even though latency is untouched, and vice versa.
   */
  it('breaches on bytes alone, with latency unchanged', () => {
    const v = judge(result({ medianBytes: BASE.bytes * 2 }), BASE);
    expect(v.status).toBe('breach');
    expect(v.findings).toHaveLength(1);
    expect(v.findings[0]).toMatch(/payload/);
  });

  it('breaches on latency alone, with bytes unchanged', () => {
    const v = judge(result({ p50Ms: BASE.p50Ms * 3 }), BASE);
    expect(v.status).toBe('breach');
    expect(v.findings).toHaveLength(1);
    expect(v.findings[0]).toMatch(/latency/);
  });

  it('reports both findings when both move', () => {
    const v = judge(result({ p50Ms: BASE.p50Ms * 3.31, medianBytes: BASE.bytes * 3.18 }), BASE);
    expect(v.findings).toHaveLength(2);
  });
});

describe('judge — measurement integrity', () => {
  /**
   * A fixed payload that returned several different sizes means the workload is
   * no longer fixed, so the byte median is a median of a moving target. That is
   * reported rather than silently compared.
   */
  it('flags a workload whose payload size was not constant', () => {
    const v = judge(result({ distinctByteSizes: 4 }), BASE);
    expect(v.status).toBe('breach');
    expect(v.findings.join(' ')).toMatch(/not constant/);
  });

  it('reports no-baseline rather than passing or failing', () => {
    const v = judge(result(), undefined);
    expect(v.status).toBe('no-baseline');
    expect(v.findings).toEqual([]);
  });
});

describe('percentile / median', () => {
  it('returns an observed value, not an interpolated one', () => {
    const sorted = [1, 2, 3, 4, 5];
    expect(sorted).toContain(percentile(sorted, 50));
    expect(percentile(sorted, 50)).toBe(3);
  });

  it('clamps p100 and p0 to the ends', () => {
    expect(percentile([1, 2, 3], 100)).toBe(3);
    expect(percentile([1, 2, 3], 0)).toBe(1);
  });

  it('returns NaN for an empty sample rather than throwing', () => {
    expect(percentile([], 50)).toBeNaN();
  });

  it('does not mutate its input', () => {
    const input = [3, 1, 2];
    median(input);
    expect(input).toEqual([3, 1, 2]);
  });
});

describe('BASELINES', () => {
  /**
   * The darwin numbers cannot catch the ATY-397 regression — it does not
   * reproduce on that platform (byte-identical output across canvas 1.0.11 and
   * 1.2.1). linux/amd64 is the platform that gates, so its key must exist for a
   * CI run to have somewhere to land.
   */
  it('declares the linux/amd64 platform that actually gates', () => {
    expect(BASELINES).toHaveProperty('linux/amd64');
  });

  /**
   * An empty `linux/amd64` block is a probe that measures and asserts nothing —
   * a green check meaning "I compared against nothing". That was the deliberate
   * shipping state of #212 and is no longer acceptable now that a real run has
   * produced figures. This fails if someone empties it again.
   */
  it('actually gates every case on linux/amd64, not just some', () => {
    const amd64 = BASELINES['linux/amd64'] ?? {};
    expect(Object.keys(amd64).length, 'linux/amd64 has no baselines — nothing gates').toBeGreaterThan(0);
    // Every case the darwin block knows about must also gate on the platform
    // that can actually observe the regression.
    for (const key of Object.keys(BASELINES['darwin/arm64'] ?? {})) {
      expect(amd64, `case ${key} gates on darwin but not on linux/amd64`).toHaveProperty(key);
    }
  });

  it('keeps every committed baseline positive on both axes', () => {
    for (const [platform, cases] of Object.entries(BASELINES)) {
      for (const [key, baseline] of Object.entries(cases)) {
        expect(baseline.p50Ms, `${platform}/${key} p50Ms`).toBeGreaterThan(0);
        expect(baseline.bytes, `${platform}/${key} bytes`).toBeGreaterThan(0);
      }
    }
  });
});

/**
 * The probe's three exit codes mean different things and want different words.
 * That distinction lives in the workflow's `if:` gates, not in TypeScript, so it
 * is asserted against the file text — a regex is enough to fail when someone
 * widens a gate back to `!= '0'`, which is the mistake this guards.
 *
 * Why it matters: a `2` means the probe measured nothing. Reported as a breach,
 * a reviewer reasonably responds by updating a baseline, which pins a fiction
 * and leaves both signals permanently blind. Found in review of ATY-490.
 */
describe('render-slo-probe.yml — exit codes are not conflated', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/render-slo-probe.yml', import.meta.url), 'utf8');

  /** The `if:` expression of a named step, with whitespace collapsed. */
  function gate(stepName: string): string {
    const match = workflow.match(new RegExp(`- name: ${stepName}\\n\\s+if: (.+)\\n`));
    expect(match, `step "${stepName}" not found, or has no if: gate`).not.toBeNull();
    return (match as RegExpMatchArray)[1].replace(/\s+/g, ' ').trim();
  }

  it('reports a breach only on exit 1, never on a bare "not zero"', () => {
    for (const step of ['Comment on the PR', 'File or append the rolling breach issue']) {
      expect(gate(step), step).toContain("steps.probe.outputs.exit_code == '1'");
      expect(gate(step), step).not.toContain("exit_code != '0'");
    }
  });

  it('gives "could not measure" its own channel, excluding both 0 and 1', () => {
    for (const step of [
      'Comment on the PR when the probe could not measure',
      'File or append the rolling could-not-measure issue',
    ]) {
      expect(gate(step), step).toContain("exit_code != '0'");
      expect(gate(step), step).toContain("exit_code != '1'");
    }
  });

  /**
   * A step whose `if:` contains no status function carries an implicit
   * `success()`. Both could-not-measure reporters gate on `exit_code` being
   * neither '0' nor '1' — which `''` satisfies — but `''` only happens when an
   * earlier step FAILED, so without a status function the implicit `success()`
   * skips them and nothing is reported. On `schedule` that means no issue is
   * filed at all and the run merely goes red in Actions, which is the exact
   * failure ATY-490 exists to end. Found by the COO in review of #214.
   */
  it('reports a probe fault even when an earlier step failed', () => {
    for (const step of [
      'Comment on the PR when the probe could not measure',
      'File or append the rolling could-not-measure issue',
    ]) {
      expect(gate(step), `${step} would be skipped by the implicit success()`).toMatch(/!cancelled\(\)|always\(\)/);
    }
  });

  it('files the could-not-measure issue on a separate rolling thread', () => {
    const titles = [...workflow.matchAll(/const TITLE = '([^']+)'/g)].map((m) => m[1]);
    expect(titles).toHaveLength(2);
    expect(new Set(titles).size, 'both rolling issues would append to one thread').toBe(2);
  });

  it('names the empty exit code rather than leaving it to the catch-all', () => {
    // An earlier step failing means the probe never ran and the output is ''.
    expect(workflow).toContain('"")');
    expect(workflow).toMatch(/never ran, so nothing was measured/);
  });

  it('comments the baseline block only while a platform is unseeded', () => {
    expect(gate('Comment the baseline block while the platform is unseeded')).toContain("exit_code == '0'");
    // Bounded by the report's own heading, so it stops once a block is committed.
    expect(workflow).toContain("report.includes('Baseline block for')");
  });

  it('pins upload-artifact to the version the rest of CI uses', () => {
    expect(workflow).toContain('actions/upload-artifact@v7');
    expect(workflow).not.toContain('actions/upload-artifact@v4');
  });
});
