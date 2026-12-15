import type { Context } from 'hono';

/**
 * Bearer gate for an admin route, scoped to the credentials that route accepts.
 *
 * Each route names its own env vars so holding one admin token never carries the
 * authority of another: the read-only reporting routes (`/admin/stats`,
 * `/admin/analytics/*`) take a stats-only token, while `/admin/reset-free-quotas`
 * mutates quotas and purges sessions and takes the cron secret alone.
 *
 * Lives in middleware rather than in one route file so both `src/api/admin.ts`
 * and `src/api/analytics.ts` gate on the same implementation — a second copy is
 * how one of them silently stops accepting a rolled-out credential.
 *
 * Returns `null` when the caller is authorised, otherwise the response to send.
 */
export function requireAdminBearer(c: Context, acceptedEnvVars: string[]): Response | null {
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
