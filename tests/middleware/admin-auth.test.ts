import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { requireAdminBearer } from '../../src/middleware/admin-auth';

/**
 * `requireAdminBearer` is now shared between `src/api/admin.ts` (which gates the
 * destructive `/admin/reset-free-quotas`) and `src/api/analytics.ts` (read-only
 * reporting). A shared gate is exactly the thing a later edit widens for one
 * caller and silently widens for all of them.
 *
 * These cases pin the property that makes the sharing safe: the gate authorises
 * against *the array the route passed*, and nothing else. If someone collapses
 * it into one accepted-token set, the first test here fails — regardless of which
 * route files exist by then. The route-level counterpart lives in
 * `tests/api/admin.test.ts` ('admin token scoping').
 */

const STATS_TOKEN = 'test-stats-token';
const CRON_SECRET = 'test-cron-secret';

/** Mounts the gate exactly the way a route does: deny, or fall through to a 200. */
function appAccepting(acceptedEnvVars: string[]) {
  const app = new Hono();
  app.get('/gated', (c) => {
    const denied = requireAdminBearer(c, acceptedEnvVars);
    if (denied) return denied;
    return c.json({ ok: true });
  });
  return app;
}

function get(app: Hono, bearer?: string) {
  const headers: Record<string, string> = bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` };
  return app.request('/gated', { headers });
}

beforeEach(() => {
  process.env.ADMIN_STATS_TOKEN = STATS_TOKEN;
  process.env.ADMIN_CRON_SECRET = CRON_SECRET;
});

afterEach(() => {
  delete process.env.ADMIN_STATS_TOKEN;
  delete process.env.ADMIN_CRON_SECRET;
});

describe('requireAdminBearer', () => {
  it('rejects a token that is set in the environment but not named by this route', async () => {
    // The regression guard for the extraction: ADMIN_STATS_TOKEN holds a valid
    // admin credential, but a cron-only route must not honour it.
    const res = await get(appAccepting(['ADMIN_CRON_SECRET']), STATS_TOKEN);
    expect(res.status).toBe(401);
  });

  it('rejects the cron secret on a route that names only the stats token', async () => {
    const res = await get(appAccepting(['ADMIN_STATS_TOKEN']), CRON_SECRET);
    expect(res.status).toBe(401);
  });

  it('accepts each credential the route names', async () => {
    const app = appAccepting(['ADMIN_STATS_TOKEN', 'ADMIN_CRON_SECRET']);
    expect((await get(app, STATS_TOKEN)).status).toBe(200);
    expect((await get(app, CRON_SECRET)).status).toBe(200);
  });

  it('answers 500 when none of the named env vars is set, even if another admin var is', async () => {
    delete process.env.ADMIN_CRON_SECRET;
    const res = await get(appAccepting(['ADMIN_CRON_SECRET']), STATS_TOKEN);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('server_error');
  });

  it('never authenticates an empty-string credential', async () => {
    process.env.ADMIN_CRON_SECRET = '';
    // The only named var is empty, so there is nothing to accept at all.
    expect((await get(appAccepting(['ADMIN_CRON_SECRET']), '')).status).toBe(500);
    // And an empty var alongside a real one must not become a usable credential.
    expect((await get(appAccepting(['ADMIN_CRON_SECRET', 'ADMIN_STATS_TOKEN']), '')).status).toBe(401);
  });

  it('rejects a wrong, absent, or malformed bearer', async () => {
    const app = appAccepting(['ADMIN_STATS_TOKEN', 'ADMIN_CRON_SECRET']);
    expect((await get(app, 'nope')).status).toBe(401);
    expect((await get(app)).status).toBe(401);
    const malformed = await app.request('/gated', { headers: { Authorization: STATS_TOKEN } });
    expect(malformed.status).toBe(401);
  });
});
