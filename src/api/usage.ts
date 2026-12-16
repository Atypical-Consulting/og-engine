import { Hono } from 'hono';
import { type ApiKeyRecord, getUsageStats, PLAN_LIMITS, type UserRecord } from '../db';

export const usageRoute = new Hono();

usageRoute.get('/usage', async (c) => {
  const record = c.get('apiKey' as never) as ApiKeyRecord | undefined;
  const user = c.get('user' as never) as UserRecord | undefined;

  if (!record || !user) {
    return c.json(
      {
        error: 'unauthorized',
        message: 'API key required to view usage.',
        docs: 'https://og-engine.com/api-reference/errors#unauthorized',
      },
      401,
    );
  }

  const stats = getUsageStats(user.id);

  // ATY-337 defers the quota drop on a mid-period step-down, so `calls_limit`
  // can sit above the catalogue limit of the plan `plan` names for a whole
  // period. Without these two keys, alerting that reads `quota.limit` cannot
  // tell a held ceiling from a plan ceiling. Same boolean as `quotaHeld` in
  // src/dashboard/views/billing.ts.
  //
  // Both keys are absent — not `false` — when the ceiling is not held: the API
  // reference promises absence, and a cancellation needs no special case
  // because deferredCallsLimit (src/db/index.ts) drops to PLAN_LIMITS.free
  // immediately on a terminal status.
  const planLimit = PLAN_LIMITS[user.plan];
  const quotaHeld = user.calls_limit > planLimit;

  return c.json({
    plan: user.plan,
    quota: {
      limit: user.calls_limit,
      used: user.calls_used,
      remaining: Math.max(0, user.calls_limit - user.calls_used),
      periodStart: user.period_start,
      ...(quotaHeld ? { planLimit, heldUntilInvoicePaid: true } : {}),
    },
    usage: stats,
  });
});
