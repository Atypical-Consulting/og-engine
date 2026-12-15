import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, createUser, findUserById, getDb, incrementUsage, type UserRecord, updatePlan } from '../../src/db';
import { ensureCurrentFreePeriod } from '../../src/db/quota';

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  delete process.env.QUOTA_LAZY_ROLLOVER;
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.QUOTA_LAZY_ROLLOVER;
});

/** The month the first failed reset run should have covered (ATY-271). */
const MISSED_PERIOD = '2026-05-01T04:09:01.000Z';

/** Backdate a user's stored period, as a missed monthly reset leaves it. */
function backdatePeriod(userId: string, periodStart: string): void {
  getDb().prepare('UPDATE users SET period_start = ? WHERE id = ?').run(periodStart, userId);
}

function reload(userId: string): UserRecord {
  const user = findUserById(userId);
  if (!user) throw new Error(`user ${userId} not found`);
  return user;
}

/** A free user who used their whole allowance in a month that never got reset. */
function cappedFreeUser(email: string): UserRecord {
  const user = createUser(email, 'free');
  incrementUsage(user.id, user.calls_limit);
  backdatePeriod(user.id, MISSED_PERIOD);
  return reload(user.id);
}

describe('ensureCurrentFreePeriod', () => {
  // The regression ATY-271 found: reset-free-quotas.yml failed six months
  // running and skipped November, and the quota check reads the stored counter,
  // so a capped free user was never given another month.
  it('frees a capped free user whose stored period is a past month', () => {
    const stale = cappedFreeUser('capped@example.com');
    expect(stale.calls_used).toBe(stale.calls_limit);

    const rolled = ensureCurrentFreePeriod(stale);

    expect(rolled.calls_used).toBe(0);
    expect(rolled.period_start.slice(0, 7)).toBe(new Date().toISOString().slice(0, 7));
    // persisted, not only returned
    expect(reload(stale.id).calls_used).toBe(0);
  });

  it('is a no-op inside the current period', () => {
    const user = createUser('current@example.com', 'free');
    incrementUsage(user.id, 3);
    const before = reload(user.id);

    const after = ensureCurrentFreePeriod(before);

    expect(after.calls_used).toBe(3);
    expect(after.period_start).toBe(before.period_start);
  });

  it('is idempotent — a second call in the same month changes nothing', () => {
    const stale = cappedFreeUser('twice@example.com');

    const first = ensureCurrentFreePeriod(stale);
    incrementUsage(stale.id, 2);
    const second = ensureCurrentFreePeriod(reload(stale.id));

    expect(second.calls_used).toBe(2);
    expect(second.period_start).toBe(first.period_start);
  });

  it('never touches a paid user — their period follows Stripe, not the calendar', () => {
    const user = createUser('paid@example.com', 'free');
    updatePlan(user.id, 'pro');
    incrementUsage(user.id, 500);
    backdatePeriod(user.id, MISSED_PERIOD);
    const paid = reload(user.id);

    const after = ensureCurrentFreePeriod(paid);

    expect(after.calls_used).toBe(500);
    expect(after.period_start).toBe(MISSED_PERIOD);
    expect(reload(user.id).calls_used).toBe(500);
  });

  it('can be turned off with QUOTA_LAZY_ROLLOVER=false', () => {
    const stale = cappedFreeUser('flagged@example.com');
    process.env.QUOTA_LAZY_ROLLOVER = 'false';

    const after = ensureCurrentFreePeriod(stale);

    expect(after.calls_used).toBe(stale.calls_limit);
    expect(reload(stale.id).calls_used).toBe(stale.calls_limit);
  });
});
