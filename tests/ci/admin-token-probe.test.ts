import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The deploy job's post-deploy probe is the only instrument that proves
 * ADMIN_STATS_TOKEN reached the running machines and still cannot reach the
 * destructive cron routes (ATY-136 criterion 5a). It runs nowhere but inside a
 * real deploy, and its job is to tell a human whether to rotate a credential or
 * hunt a carrier bug — so a wrong branch is a wrong credential decision, not a
 * cosmetic log line.
 *
 * These tests run the step's own shell, lifted verbatim out of ci.yml, with the
 * network call replaced by a scripted sequence of status codes.
 */

const WORKFLOW = '.github/workflows/ci.yml';
const STEP_NAME = 'Verify the admin token split on the running machines';
const ERROR_LOG_STEP_NAME = 'Verify ERROR_LOG_TOKEN on the running machines';

/** Lift a step's `run: |` block scalar out of the workflow, dedented. */
function extractRunScript(workflow: string, stepName: string): string {
  const lines = readFileSync(workflow, 'utf8').split('\n');
  const stepIndex = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  if (stepIndex === -1) {
    throw new Error(`step not found in ${workflow}: ${stepName}`);
  }
  const runIndex = lines.findIndex((line, i) => i > stepIndex && line.trim() === 'run: |');
  if (runIndex === -1 || runIndex > stepIndex + 3) {
    throw new Error(`step "${stepName}" has no adjacent \`run: |\` block`);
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
 * Replace the `probe()` helper — the one thing in the step that talks to
 * production — with a stub that returns the next code from `$CODES`. Throws
 * rather than falling back, so a refactor of the step can never turn this suite
 * into a burst of live requests against og-engine.com.
 */
function stubProbe(script: string): string {
  const stubbed = script.replace(/^probe\(\) \{[\s\S]*?^\}$/m, ['probe() {', '  _next_code "$1"', '}'].join('\n'));
  if (stubbed === script) {
    throw new Error('probe() was not stubbed — refusing to run the step against production');
  }
  if (/curl -s/.test(stubbed) || /og-engine\.com/.test(stubbed)) {
    throw new Error('a live call survived stubbing — refusing to run the step');
  }
  return [
    // Each probe runs inside a command substitution, so the call counter has to
    // live outside the subshell that increments it.
    '_CTR=$(mktemp)',
    'printf \'0\' > "$_CTR"',
    'trap \'rm -f "$_CTR"\' EXIT',
    '_next_code() {',
    '  local n v',
    '  n=$(( $(cat "$_CTR") + 1 ))',
    '  printf \'%s\' "$n" > "$_CTR"',
    '  v=$(printf "%s" "$CODES" | cut -d, -f$n)',
    '  [ -n "$v" ] || v="000"',
    '  echo "$v"',
    '}',
    // Keep the retry structure under test without paying its wall-clock cost.
    stubbed.replaceAll('sleep 10', 'sleep 0'),
    '',
  ].join('\n');
}

const SCRIPT = stubProbe(extractRunScript(WORKFLOW, STEP_NAME));
const ERROR_LOG_SCRIPT = stubProbe(extractRunScript(WORKFLOW, ERROR_LOG_STEP_NAME));

function runProbe(codes: string, token = 'stats-token'): { code: number; out: string } {
  const result = spawnSync('bash', ['-c', SCRIPT], {
    env: { ...process.env, ADMIN_STATS_TOKEN: token, CODES: codes },
    encoding: 'utf8',
  });
  return { code: result.status ?? -1, out: `${result.stdout}${result.stderr}` };
}

function runErrorLogProbe(codes: string, token = 'error-log-token'): { code: number; out: string } {
  const result = spawnSync('bash', ['-c', ERROR_LOG_SCRIPT], {
    env: { ...process.env, ERROR_LOG_TOKEN: token, CODES: codes },
    encoding: 'utf8',
  });
  return { code: result.status ?? -1, out: `${result.stdout}${result.stderr}` };
}

describe('deploy job: admin token split probe', () => {
  it('passes on 200 then 401 — the token reads stats and is refused the cron routes', () => {
    const { code, out } = runProbe('200,401');
    expect(code).toBe(0);
    expect(out).toContain('the split holds');
  });

  it('is inert when the repo secret is unset, so it never blocks a deploy', () => {
    const { code, out } = runProbe('200,401', '');
    expect(code).toBe(0);
    expect(out).toContain('::notice::');
    expect(out).not.toContain('::error::');
  });

  it('retries a 401 on /admin/stats: a rolling machine still serves the old env', () => {
    const { code } = runProbe('401,200,401');
    expect(code).toBe(0);
  });

  it('fails and says ROTATE when the cron route accepts the stats token', () => {
    const { code, out } = runProbe('200,200');
    expect(code).toBe(1);
    expect(out).toContain('::error::');
    expect(out).toContain('Rotate ADMIN_STATS_TOKEN');
  });

  it('blames the carrier, not the value, when /admin/stats stays 401', () => {
    const { code, out } = runProbe('401,401,401');
    expect(code).toBe(1);
    expect(out).toContain('do not rotate the value');
  });

  it('reads a 500 on /admin/stats as "no admin env at all", not a wrong value', () => {
    const { code, out } = runProbe('500,500,500');
    expect(code).toBe(1);
    expect(out).toContain('app-env fault');
    expect(out).not.toContain('Rotate ADMIN_STATS_TOKEN');
  });

  it('retries a blip on the negative probe instead of calling it a collapse', () => {
    const { code, out } = runProbe('200,000,401');
    expect(code).toBe(0);
    expect(out).toContain('the split holds');
  });

  it('never tells anyone to rotate when the negative probe simply never answers', () => {
    const { code, out } = runProbe('200,000,000,000');
    expect(code).toBe(1);
    expect(out).toContain('do NOT rotate');
    expect(out).not.toContain('has collapsed');
  });

  it('treats an unexpected code on the negative probe as unproven, not collapsed', () => {
    const { code, out } = runProbe('200,500');
    expect(code).toBe(1);
    expect(out).toContain('unproven rather than collapsed');
  });

  it('reports a total outage on /admin/stats as unproven, not broken', () => {
    const { code, out } = runProbe('000,000,000');
    expect(code).toBe(1);
    expect(out).toContain('unproven, not broken');
  });
});

/**
 * The /admin/errors probe (ATY-178) answers a different question with the same
 * machinery: not "is the split intact" but "is the value CI stages the value
 * the machines hold". Nothing reads either value back, so a wrong branch here is
 * a wrong credential decision too — and on this route the rolling-deploy
 * artefact lands in the 500 arm as well as the 401 arm, because /admin/errors
 * returns 500 before any comparison when the env var is empty.
 */
describe('deploy job: ERROR_LOG_TOKEN probe', () => {
  it('passes on a 200 first try', () => {
    const { code, out } = runErrorLogProbe('200');
    expect(code).toBe(0);
    expect(out).toContain('matches the value on the machines');
    expect(out).not.toContain('::error::');
  });

  it('is inert when the repo secret is unset, so it never blocks a deploy', () => {
    const { code, out } = runErrorLogProbe('200', '');
    expect(code).toBe(0);
    expect(out).toContain('::notice::');
    expect(out).not.toContain('::error::');
  });

  it('retries a 401 instead of calling it a divergence — the shape of a rotation deploy', () => {
    const { code, out } = runErrorLogProbe('401,200');
    expect(code).toBe(0);
    expect(out).toContain('matches the value on the machines');
    expect(out).not.toContain('::error::');
    expect(out).not.toContain('DIVERGED');
  });

  it('retries a 500 instead of blaming the app env — the same artefact, other arm', () => {
    const { code, out } = runErrorLogProbe('500,200');
    expect(code).toBe(0);
    expect(out).toContain('matches the value on the machines');
    expect(out).not.toContain('::error::');
  });

  it('calls a persisting 401 a divergence and says rotate', () => {
    const { code, out } = runErrorLogProbe('401,401,401');
    expect(code).toBe(1);
    expect(out).toContain('::error::');
    expect(out).toContain('DIVERGED');
    expect(out).toContain('Rotate');
  });

  it('reads a persisting 500 as "no value on the machines", and never as a rotation', () => {
    const { code, out } = runErrorLogProbe('500,500,500');
    expect(code).toBe(1);
    expect(out).toContain('App-env / carrier fault');
    expect(out).toContain('do NOT rotate');
    expect(out).not.toContain('DIVERGED');
  });

  it('reports a total outage as unproven, not broken, and never advises rotating', () => {
    const { code, out } = runErrorLogProbe('000,000,000');
    expect(code).toBe(1);
    expect(out).toContain('unproven, not broken');
    expect(out).toContain('Do NOT rotate');
    expect(out).not.toContain('DIVERGED');
  });

  it('reads a 404 as "the reader is not deployed", not a secret problem', () => {
    const { code, out } = runErrorLogProbe('404,404,404');
    expect(code).toBe(1);
    expect(out).toContain('route is not deployed');
    expect(out).toContain('do not touch either secret');
  });

  it('emits no verdict at all before the three attempts are exhausted', () => {
    const { out } = runErrorLogProbe('401,500,200');
    expect(out).not.toContain('::error::');
    expect(out).not.toContain('DIVERGED');
    expect(out).not.toContain('carrier fault');
  });

  /**
   * ATY-123 made this company policy: og-engine is a public repository, Actions
   * logs are world-readable, and a 200 from /admin/errors carries production
   * `message` and `stack` rows that redactSensitive does not fully scrub. The
   * step may assert a status code; it may never print a body.
   */
  it('never reads the response body — status code only, body to /dev/null', () => {
    const raw = extractRunScript(WORKFLOW, ERROR_LOG_STEP_NAME);
    expect(raw).toContain("-o /dev/null -w '%{http_code}'");
    expect(raw).not.toMatch(/\bcat\b/);
    expect(raw).not.toMatch(/set -x/);
    // The only -o target is /dev/null; nothing is written to a path that could
    // later be echoed or uploaded as an artifact.
    expect(raw.match(/-o \S+/g)).toEqual(['-o /dev/null']);
  });
});
