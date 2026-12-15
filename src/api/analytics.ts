/**
 * Read-only funnel reporting for the docs site.
 *
 * Gated by the same bearer tokens as the other read-only /admin routes — no new
 * secret, no new dependency, no new recurring cost. Every route accepts the
 * read-only ADMIN_STATS_TOKEN and still accepts ADMIN_CRON_SECRET, so handing
 * someone the funnel numbers never hands them the destructive quota reset.
 * Output is aggregate only: these endpoints never return a visitor hash, an
 * email or a single user's row.
 */

import type { Context } from 'hono';
import { Hono } from 'hono';
import { upgradeClickDrops } from '../analytics/write-failures';
import {
  getFunnelTotals,
  getPageFunnel,
  getPageTraffic,
  getPlanGateRejections,
  getUpgradeClicks,
  NETWORK_ATTRIBUTION_WINDOW_MINUTES,
  SESSION_TIMEOUT_MINUTES,
} from '../db/analytics';
import { requireAdminBearer } from '../middleware/admin-auth';

export const analyticsRoute = new Hono();

const MAX_WINDOW_DAYS = 365;

/**
 * Returns a 401/500 Response when the caller is not the admin, else null.
 *
 * ADMIN_STATS_TOKEN comes first so the narrow credential is the documented one;
 * ADMIN_CRON_SECRET stays accepted so the existing caller keeps working.
 */
function denyUnlessAdmin(c: Context): Response | null {
  return requireAdminBearer(c, ['ADMIN_STATS_TOKEN', 'ADMIN_CRON_SECRET']);
}

function windowDays(c: Context): number {
  const raw = Number(c.req.query('days') ?? 30);
  if (!Number.isFinite(raw) || raw < 1) return 30;
  return Math.min(Math.floor(raw), MAX_WINDOW_DAYS);
}

function windowMeta(days: number) {
  const to = new Date();
  const from = new Date(to.getTime() - days * 86_400_000);
  return { days, from: from.toISOString(), to: to.toISOString() };
}

/** Question 1 — per-page traffic with source/referrer broken out. */
analyticsRoute.get('/admin/analytics/pages', (c) => {
  const denied = denyUnlessAdmin(c);
  if (denied) return denied;

  const days = windowDays(c);
  const rows = getPageTraffic(days);

  return c.json({
    window: windowMeta(days),
    sessionTimeoutMinutes: SESSION_TIMEOUT_MINUTES,
    pages: rows.length,
    rows,
  });
});

/**
 * Question 2 — sessions → signups per page, plus attribution confidence.
 *
 * `upgradeClicks` closes the one step this funnel used to skip (ATY-497): the
 * free→paid multiplier. Read `bouncedNoLink` first — it is zero on a healthy
 * funnel, and any other value means buyers for that plan are being returned to
 * the pricing page because its Payment Link is unset. Counts only; no visitor
 * hash, no user id and no Payment Link or `price_` id is returned.
 *
 * Read `upgradeClicks.writeFailures` second, and before you trust any of the
 * numbers above it. `GET /upgrade/:plan` swallows a failing insert so the buyer
 * still reaches Stripe, which means a dropped row and a click that never
 * happened read identically. `dropped` is how many rows we know we lost — and
 * because it is held in process memory rather than in the database it is
 * reporting on, a non-zero value is trustworthy while a zero only ever means
 * "none since `since`".
 */
analyticsRoute.get('/admin/analytics/funnel', (c) => {
  const denied = denyUnlessAdmin(c);
  if (denied) return denied;

  const days = windowDays(c);

  return c.json({
    window: windowMeta(days),
    networkAttributionWindowMinutes: NETWORK_ATTRIBUTION_WINDOW_MINUTES,
    totals: getFunnelTotals(days),
    rows: getPageFunnel(days),
    upgradeClicks: upgradeClickReport(days),
  });
});

/**
 * The upgrade-click block, which never takes the rest of the funnel down with it.
 *
 * Found by exercising it: drop `upgrade_clicks` under a running process and the
 * unwrapped read threw, so the endpoint answered 500 — losing the signup funnel
 * numbers *and* the write-failure tally, in the exact failure the tally exists to
 * report. Keeping the counter out of the database buys nothing if the only way to
 * read it is a query against that database.
 *
 * On a failed read the counts are **omitted entirely** rather than zeroed:
 * `available: false` cannot be misread, where `clicks: 0` would quietly look like
 * a quiet week.
 */
function upgradeClickReport(days: number) {
  const writeFailures = upgradeClickDrops();
  try {
    return { available: true as const, ...getUpgradeClicks(days), writeFailures };
  } catch (err) {
    console.error('[upgrade-click] could not read the click counts', err);
    return {
      available: false as const,
      reason: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
      writeFailures,
    };
  }
}

/**
 * Question 3 — the 402 `plan_required` refusals (ATY-404).
 *
 * Every row is a caller who built something a paid tier sells, tried to use it
 * and was refused. It is the only leading indicator of paid-tier demand we
 * have, and until this route existed the table was written and never read.
 *
 * `feature` is an optional pass-through filter, not a validated enum: the
 * FEATURE_GATES keys change when a gate is added, and an allowlist here would
 * 400 a brand-new feature instead of reporting it. An unknown value therefore
 * returns an empty `rows` rather than an error.
 *
 * `endpoint` is the registered path, so `POST /templates` (tried to *create* a
 * custom template) and `POST /render` (tried to *use* one) stay separate rows —
 * different intent levels that `totalRejections` alone would hide.
 */
analyticsRoute.get('/admin/analytics/plan-gate-rejections', (c) => {
  const denied = denyUnlessAdmin(c);
  if (denied) return denied;

  const days = windowDays(c);
  const feature = c.req.query('feature');
  const rows = getPlanGateRejections(days, feature);

  return c.json({
    window: windowMeta(days),
    feature: feature ?? null,
    rows,
    totalRejections: rows.reduce((sum, row) => sum + row.rejections, 0),
  });
});
