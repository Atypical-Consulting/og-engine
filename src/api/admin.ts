import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  countErrors,
  ERROR_LOG_MAX_ROWS,
  getFunnelStats,
  listErrors,
  purgeExpiredMagicLinks,
  purgeExpiredSessions,
  resetFreeQuotas,
} from '../db';

export const adminRoute = new Hono();

/**
 * Bearer gate for an admin route, scoped to the credentials that route accepts.
 *
 * Each route names its own env vars so holding one admin token never carries the
 * authority of another: `/admin/stats` is read-only and takes a stats-only token,
 * while `/admin/reset-free-quotas` mutates quotas and purges sessions and takes the
 * cron secret alone.
 *
 * Returns `null` when the caller is authorised, otherwise the response to send.
 */
function requireAdminBearer(c: Context, acceptedEnvVars: string[]): Response | null {
  // An unset or empty-string env var must never authenticate a caller.
  const accepted = acceptedEnvVars.map((name) => process.env[name]).filter((value) => !!value);
  if (accepted.length === 0) {
    return c.json({ error: 'server_error', message: 'Admin cron secret not configured.' }, 500);
  }

  const auth = c.req.header('Authorization');
  const presented = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!presented || !accepted.includes(presented)) {
    return c.json({ error: 'unauthorized', message: 'Invalid admin secret.' }, 401);
  }

  return null;
}

adminRoute.post('/admin/reset-free-quotas', async (c) => {
  // Destructive: resets every free user's quota and logs out every active session.
  // The stats token must not reach this route.
  const denied = requireAdminBearer(c, ['ADMIN_CRON_SECRET']);
  if (denied) return denied;

  const reset = resetFreeQuotas();
  const sessionsPurged = purgeExpiredSessions();
  const magicLinksPurged = purgeExpiredMagicLinks();

  return c.json({
    reset,
    sessionsPurged,
    magicLinksPurged,
    timestamp: new Date().toISOString(),
  });
});

// Read-only funnel counters: signups, activation, plan mix, time to first value,
// plus the plan x output-format breakdown and its attribution cross-check.
adminRoute.get('/admin/stats', async (c) => {
  // Accepts the cron secret too, so the existing caller keeps working while
  // ADMIN_STATS_TOKEN is rolled out.
  const denied = requireAdminBearer(c, ['ADMIN_STATS_TOKEN', 'ADMIN_CRON_SECRET']);
  if (denied) return denied;

  return c.json(getFunnelStats());
});

// Read-only tail of unhandled exceptions (ATY-128).
//
// Authed by ERROR_LOG_TOKEN rather than ADMIN_CRON_SECRET on purpose: the point
// of this endpoint is to be reachable while ADMIN_CRON_SECRET is still
// unresolved (ATY-90 / ATY-15), and the blast radius of the two tokens differs.
adminRoute.get('/admin/errors', async (c) => {
  const errorLogToken = process.env.ERROR_LOG_TOKEN;
  if (!errorLogToken) {
    return c.json({ error: 'server_error', message: 'Error log token not configured.' }, 500);
  }

  const auth = c.req.header('Authorization');
  if (!auth?.startsWith('Bearer ') || auth.slice(7) !== errorLogToken) {
    return c.json({ error: 'unauthorized', message: 'Invalid error log token.' }, 401);
  }

  const requested = Number(c.req.query('limit') ?? 20);
  const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), ERROR_LOG_MAX_ROWS) : 20;

  return c.json({
    limit,
    stored: countErrors(),
    max_stored: ERROR_LOG_MAX_ROWS,
    errors: listErrors(limit),
    generated_at: new Date().toISOString(),
  });
});
