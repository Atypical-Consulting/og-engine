import { getDb, type UserRecord } from './index';

/**
 * Lazy free-tier quota rollover.
 *
 * `resetFreeQuotas()` — driven by the monthly `reset-free-quotas.yml` cron — was
 * the only thing that zeroed `calls_used` for free users, and the quota check in
 * `src/middleware/auth.ts` compares the *stored* counter rather than deriving the
 * current period. So every missed cron run left a free user who had hit their cap
 * capped indefinitely. Six consecutive scheduled runs failed (May–Oct 2026, all
 * HTTP 500) and November produced no run at all, so free users who reached their
 * limit in May never saw another render until December (ATY-271).
 *
 * This makes the reset converge on read instead of depending on one monthly HTTP
 * call landing. The cron stays as a belt-and-braces sweep; it is no longer the
 * only thing between a free user and next month's quota.
 *
 * Deliberately narrow:
 * - **Free plan only.** Paid periods follow Stripe and are reset by the billing
 *   webhook via `resetUsage()`; they must not be re-derived from the calendar.
 * - **Idempotent.** Running it twice in the same month is a no-op, so it is safe
 *   on every request and safe alongside the cron.
 * - **Reversible.** `QUOTA_LAZY_ROLLOVER=false` falls back to cron-only
 *   behaviour without a deploy of this file.
 */

/** `YYYY-MM`, for both `toISOString()` and SQLite `datetime('now')` shapes (both UTC). */
function periodKey(timestamp: string): string {
  return timestamp.slice(0, 7);
}

export function isLazyRolloverEnabled(): boolean {
  return process.env.QUOTA_LAZY_ROLLOVER !== 'false';
}

/**
 * Zeroes a free user's usage when their stored period predates the current UTC
 * calendar month. Returns the up-to-date record — the same object when nothing
 * changed — so callers can run the quota check without a re-read.
 */
export function ensureCurrentFreePeriod(user: UserRecord): UserRecord {
  if (!isLazyRolloverEnabled()) return user;
  if (user.plan !== 'free' || user.active !== 1) return user;

  const now = new Date().toISOString();
  if (user.period_start && periodKey(user.period_start) === periodKey(now)) return user;

  const result = getDb()
    .prepare('UPDATE users SET calls_used = 0, period_start = ? WHERE id = ? AND plan = ? AND active = 1')
    .run(now, user.id, 'free');

  if (result.changes === 0) return user;
  return { ...user, calls_used: 0, period_start: now };
}
