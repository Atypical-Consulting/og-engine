import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `read-orphaned-events.yml` is the only reader of `GET /admin/orphaned-events`
 * (ATY-515). It runs against production on dispatch, and it runs in a public
 * repository whose Actions logs are world-readable with no account (ATY-256) —
 * so the two things worth testing are that it reports the count a human came
 * for, and that nothing else from the response ever reaches that log.
 *
 * Same technique as `admin-token-probe.test.ts`: the step's own shell is lifted
 * verbatim out of the workflow and run with the network call replaced.
 */

const WORKFLOW = '.github/workflows/read-orphaned-events.yml';
const STEP_NAME = 'Count the orphaned Stripe events';

/** Lift a step's `run: |` block scalar out of the workflow, dedented. */
function extractRunScript(workflow: string, stepName: string): string {
  const lines = readFileSync(workflow, 'utf8').split('\n');
  const stepIndex = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  if (stepIndex === -1) {
    throw new Error(`step not found in ${workflow}: ${stepName}`);
  }
  const runIndex = lines.findIndex((line, i) => i > stepIndex && line.trim() === 'run: |');
  if (runIndex === -1) {
    throw new Error(`step "${stepName}" has no \`run: |\` block`);
  }

  const body: string[] = [];
  const indent = lines[runIndex].search(/\S/) + 2;
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() !== '' && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

/**
 * Replace `fetch_count()` — the one thing in the step that talks to production
 * — with a stub that writes `$BODY` to response.json and returns `$CODE`.
 * Throws rather than falling back, so a refactor of the step can never turn
 * this suite into live requests against og-engine.com.
 */
function stubFetch(script: string): string {
  const stubbed = script.replace(
    /^fetch_count\(\) \{[\s\S]*?^\}$/m,
    [
      'fetch_count() {',
      '  printf \'%s\' "$BODY" > response.json',
      '  [ "$CODE" = "000" ] && return 7',
      '  echo "$CODE"',
      '}',
    ].join('\n'),
  );
  if (stubbed === script) {
    throw new Error('fetch_count() was not stubbed — refusing to run the step against production');
  }
  if (/curl /.test(stubbed) || /og-engine\.com/.test(stubbed)) {
    throw new Error('a live call survived stubbing — refusing to run the step');
  }
  return stubbed;
}

const RAW = extractRunScript(WORKFLOW, STEP_NAME);
const SCRIPT = stubFetch(RAW);

function runStep(
  code: string,
  body: string,
  token = 'error-log-token',
): { status: number; out: string; summary: string } {
  const dir = mkdtempSync(join(tmpdir(), 'og-orphaned-ci-'));
  const summaryPath = join(dir, 'summary.md');
  writeFileSync(summaryPath, '');

  const result = spawnSync('bash', ['-c', SCRIPT], {
    cwd: dir,
    env: { ...process.env, ERROR_LOG_TOKEN: token, CODE: code, BODY: body, GITHUB_STEP_SUMMARY: summaryPath },
    encoding: 'utf8',
  });

  return {
    status: result.status ?? -1,
    out: `${result.stdout}${result.stderr}`,
    summary: readFileSync(summaryPath, 'utf8'),
  };
}

/** A realistic 200: the response shape of `src/api/admin.ts` at `/admin/orphaned-events`. */
const LIVE_BODY = JSON.stringify({
  limit: 200,
  stored: 3,
  events: [
    {
      event_id: 'evt_1QabcdEFghijKLmn',
      event_type: 'checkout.session.completed',
      stripe_customer_id: 'cus_RabcdEFghijKLm',
      stripe_subscription_id: 'sub_1RabcdEFghijKLmn',
      price_id: 'price_1QabcdEFghijKLmn',
      reason: 'unknown_price_id',
      created_at: '2026-11-02T09:14:22.001Z',
    },
    {
      event_id: 'evt_1QabcdEFghijKLmo',
      event_type: 'checkout.session.completed',
      stripe_customer_id: 'cus_RabcdEFghijKLn',
      stripe_subscription_id: null,
      price_id: 'price_1QabcdEFghijKLmn',
      reason: 'missing_subscription',
      created_at: '2026-11-03T09:14:22.001Z',
    },
    {
      event_id: 'evt_1QabcdEFghijKLmp',
      event_type: 'customer.subscription.updated',
      stripe_customer_id: 'cus_RabcdEFghijKLo',
      stripe_subscription_id: 'sub_1RabcdEFghijKLmo',
      price_id: 'price_1QabcdEFghijKLmn',
      reason: 'unknown_price_id',
      created_at: '2026-11-04T09:14:22.001Z',
    },
  ],
  generated_at: '2026-12-16T00:00:00.000Z',
});

const EMPTY_BODY = JSON.stringify({ limit: 200, stored: 0, events: [], generated_at: '2026-12-16T00:00:00.000Z' });

describe('read-orphaned-events: the count the job exists to report', () => {
  it('reports the stored count and the status on a 200', () => {
    const { status, out } = runStep('200', LIVE_BODY);
    expect(status).toBe(0);
    expect(out).toContain('Status: 200');
    expect(out).toContain('orphaned_stripe_events: 3');
    expect(out).toContain('limit=200 returned=3');
    expect(out).not.toContain('::error::');
  });

  it('reports zero as a number rather than treating an empty table as a failure', () => {
    const { status, out, summary } = runStep('200', EMPTY_BODY);
    expect(status).toBe(0);
    expect(out).toContain('orphaned_stripe_events: 0');
    expect(out).not.toContain('::error::');
    expect(summary).toContain('No orphaned event in the table.');
    expect(summary).not.toContain('Reason histogram');
  });

  it('writes the counts to the step summary', () => {
    const { summary } = runStep('200', LIVE_BODY);
    expect(summary).toContain('| Rows stored | `3` |');
    expect(summary).toContain('| HTTP status | `200` |');
    expect(summary).toContain('| Rows returned | `3` (limit `200`) |');
  });
});

/**
 * ATY-541's reason for widening the projection: "3 orphans" and "3 orphans,
 * all `unknown_price_id`" are different answers — the second names the branch
 * of `src/api/webhooks.ts` to replay. The histogram is the smallest projection
 * that carries that, and the allowlist is what keeps it publishable from a
 * public repository.
 */
describe('read-orphaned-events: the reason histogram', () => {
  it('counts each reason and names the branch that dropped the event', () => {
    const { status, out, summary } = runStep('200', LIVE_BODY);
    expect(status).toBe(0);
    for (const surface of [out, summary]) {
      expect(surface).toContain('### Reason histogram');
      expect(surface).toContain('| `unknown_price_id` | 2 |');
      expect(surface).toContain('| `missing_subscription` | 1 |');
    }
  });

  it('omits reasons with no rows rather than publishing a row of zeroes', () => {
    const { out } = runStep('200', LIVE_BODY);
    expect(out).not.toContain('missing_email');
    expect(out).not.toContain('unresolved_account');
  });

  it('counts every one of the four OrphanedStripeEventReason literals', () => {
    const reasons = ['missing_subscription', 'missing_email', 'unknown_price_id', 'unresolved_account'];
    const body = JSON.stringify({
      limit: 200,
      stored: reasons.length,
      events: reasons.map((reason, i) => ({
        event_id: `evt_x${i}`,
        event_type: 'checkout.session.completed',
        stripe_customer_id: null,
        stripe_subscription_id: null,
        price_id: null,
        reason,
        created_at: '2026-11-02T09:14:22.001Z',
      })),
    });
    const { status, out } = runStep('200', body);
    expect(status).toBe(0);
    for (const reason of reasons) {
      expect(out).toContain(`| \`${reason}\` | 1 |`);
    }
  });

  it('never emits a reason string the row supplied — an unknown value is counted, not named', () => {
    const body = JSON.stringify({
      limit: 200,
      stored: 1,
      events: [
        {
          event_id: 'evt_hostile',
          event_type: 'checkout.session.completed',
          stripe_customer_id: null,
          stripe_subscription_id: null,
          price_id: null,
          reason: 'leaked straight out of the reason column',
          created_at: '2026-11-02T09:14:22.001Z',
        },
      ],
    });
    const { status, out, summary } = runStep('200', body);
    expect(status).toBe(0);
    expect(out).toContain('| `(reason outside the known set)` | 1 |');
    expect(out).not.toContain('leaked straight out of the reason column');
    expect(summary).not.toContain('leaked straight out of the reason column');
  });

  it('says so when the table holds more rows than came back', () => {
    const body = JSON.stringify({
      limit: 200,
      stored: 512,
      events: [
        {
          event_id: 'evt_one',
          event_type: 'checkout.session.completed',
          stripe_customer_id: null,
          stripe_subscription_id: null,
          price_id: null,
          reason: 'missing_email',
          created_at: '2026-11-02T09:14:22.001Z',
        },
      ],
    });
    const { status, summary } = runStep('200', body);
    expect(status).toBe(0);
    expect(summary).toContain('The histogram covers the `1` most recent rows; `512` are stored in total.');
  });
});

describe('read-orphaned-events: a non-200 is loud', () => {
  it.each([
    ['401', 'the secret diverged from the machines'],
    ['500', 'ERROR_LOG_TOKEN is unset on the machines'],
    ['404', 'the route is not deployed'],
    ['000', 'the request never completed'],
  ])('fails the job on %s (%s)', (code) => {
    const { status, out } = runStep(code, '{"error":"unauthorized","message":"Invalid error log token."}');
    expect(status).toBe(1);
    expect(out).toContain('::error::');
    expect(out).toContain(`returned ${code}`);
  });

  it('fails without a network call when the repo secret is unset — never silently reports no orphans', () => {
    const { status, out } = runStep('200', LIVE_BODY, '');
    expect(status).toBe(1);
    expect(out).toContain('::error::');
    expect(out).toContain('ERROR_LOG_TOKEN is not available');
    expect(out).not.toContain('orphaned_stripe_events:');
  });

  it('fails instead of echoing when a 200 carries no numeric .stored', () => {
    const { status, out } = runStep('200', JSON.stringify({ limit: 200, events: [] }));
    expect(status).toBe(1);
    expect(out).toContain('::error::');
    expect(out).toContain('no numeric .stored');
    expect(out).not.toContain('orphaned_stripe_events:');
  });

  it('fails instead of echoing when a 200 carries no .events array', () => {
    const { status, out } = runStep('200', JSON.stringify({ limit: 200, stored: 4 }));
    expect(status).toBe(1);
    expect(out).toContain('::error::');
    expect(out).toContain('no numeric .limit or no .events array');
    expect(out).not.toContain('Reason histogram');
  });
});

/**
 * ATY-256 made this company policy, and ATY-515's acceptance criterion 2
 * restates it: a reviewer must be able to confirm from the diff alone that no
 * response body, Stripe identifier or email reaches the Actions log. These
 * assertions are the executable form of that.
 */
describe('read-orphaned-events: nothing but the counts reaches the log', () => {
  it('leaks no identifier from a realistic 200 — not to stdout, not to the summary', () => {
    const { out, summary } = runStep('200', LIVE_BODY);
    for (const secretish of [
      'evt_1QabcdEFghijKLmn',
      'cus_RabcdEFghijKLm',
      'sub_1RabcdEFghijKLmn',
      'price_1QabcdEFghijKLmn',
      'checkout.session.completed',
      '2026-11-02T09:14:22.001Z',
    ]) {
      expect(out).not.toContain(secretish);
      expect(summary).not.toContain(secretish);
    }
  });

  it('leaks nothing from a non-200 error body either', () => {
    const { out } = runStep('401', JSON.stringify({ error: 'unauthorized', message: 'Invalid error log token.' }));
    expect(out).not.toContain('Invalid error log token');
  });

  it('never prints the response file and never turns on shell tracing', () => {
    expect(RAW).not.toMatch(/set -x/);
    // The sole `-o` target is the scratch file. `response.json` is read only
    // through `jq`; the only thing `cat`ted is the composed output, which the
    // canary has already cleared.
    expect(RAW.match(/-o \S+/g)).toEqual(['-o response.json']);
    expect(RAW.match(/\bcat \S+/g)).toEqual(['cat histogram.md', 'cat published.md', 'cat published.md']);
    expect(RAW).not.toMatch(/cat \S*response\.json/);
  });

  it('validates .stored before echoing it, not after', () => {
    const guardIndex = RAW.indexOf("grep -Eq '^[0-9]+$'");
    const echoIndex = RAW.indexOf('echo "orphaned_stripe_events:');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(echoIndex).toBeGreaterThan(guardIndex);
  });

  /**
   * ATY-541's hard constraint: the canary runs over the composed bytes before
   * either published surface sees them, so a broken projection aborts rather
   * than leaks. Ordering is the whole guarantee, so it is asserted structurally
   * as well as behaviourally.
   */
  it('runs the Stripe-id canary before anything is printed or summarised', () => {
    const canaryIndex = RAW.indexOf("grep -Eq 'price_[A-Za-z0-9]{8,}");
    const printIndex = RAW.indexOf('cat published.md');
    const summaryIndex = RAW.indexOf('>> "$GITHUB_STEP_SUMMARY"');
    expect(canaryIndex).toBeGreaterThan(-1);
    expect(printIndex).toBeGreaterThan(canaryIndex);
    expect(summaryIndex).toBeGreaterThan(canaryIndex);
    // One composition, one canary, one pair of writes: the summary is never
    // appended to anywhere else in the step.
    expect(RAW.match(/GITHUB_STEP_SUMMARY/g)).toHaveLength(1);
  });

  it('aborts both surfaces when a Stripe id reaches the composed output', () => {
    // Forces the failure path by making the canary's own regex match a value
    // the projection would otherwise publish verbatim: the row count.
    const script = SCRIPT.replace(
      'echo "| Rows stored | \\`$stored\\` |"',
      'echo "| Rows stored | price_AAAAAAAAAA |"',
    );
    expect(script).not.toBe(SCRIPT);

    const dir = mkdtempSync(join(tmpdir(), 'og-orphaned-ci-'));
    const summaryPath = join(dir, 'summary.md');
    writeFileSync(summaryPath, '');
    const result = spawnSync('bash', ['-c', script], {
      cwd: dir,
      env: {
        ...process.env,
        ERROR_LOG_TOKEN: 'error-log-token',
        CODE: '200',
        BODY: LIVE_BODY,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('A Stripe object id reached the composed output');
    expect(readFileSync(summaryPath, 'utf8')).toBe('');
  });
});

/**
 * The job's authorisation covers one read of one route. Parameterising the
 * route, or giving the job a token or write scope it does not need, widens that
 * into a general read channel for anyone with dispatch rights on the repo.
 */
describe('read-orphaned-events: the job stays a single hard-coded read', () => {
  const yaml = readFileSync(WORKFLOW, 'utf8');

  it('is dispatch-only with no inputs', () => {
    expect(yaml).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(yaml).not.toMatch(/^\s+inputs:/m);
    // No dispatch input can be referenced, under either expression spelling.
    expect(yaml).not.toMatch(/\$\{\{[^}]*\binputs\./);
  });

  it('runs with no GITHUB_TOKEN permissions at all', () => {
    expect(yaml).toMatch(/^permissions: \{\}$/m);
  });

  it('hard-codes the route and takes the secret through env, never into a run: string', () => {
    expect(RAW).toContain("'https://og-engine.com/admin/orphaned-events?limit=200'");
    expect(yaml).toMatch(/^ +ERROR_LOG_TOKEN: \$\{\{ secrets\.ERROR_LOG_TOKEN \}\}$/m);
    // The secret expression appears exactly once, in the `env:` mapping.
    expect(yaml.match(/\$\{\{\s*secrets\./g)).toHaveLength(1);
    expect(RAW).not.toContain('${{');
  });

  it('reaches no admin route other than /admin/orphaned-events', () => {
    expect(RAW.match(/og-engine\.com\/\S+/g)).toEqual(["og-engine.com/admin/orphaned-events?limit=200'"]);
  });

  it('uploads nothing, so the response file cannot escape the runner', () => {
    expect(yaml).not.toContain('upload-artifact');
    expect(yaml).not.toContain('actions/checkout');
  });
});
