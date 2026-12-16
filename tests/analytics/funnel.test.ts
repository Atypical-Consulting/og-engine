/**
 * The load-bearing test for ATY-71: if the docs → signup funnel stops being
 * measurable, this file fails.
 */

import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyticsRoute } from '../../src/api/analytics';
import { registerRoute } from '../../src/api/register';
import { closeDb, findUserByEmail } from '../../src/db';
import {
  analyticsDb,
  findSignupAttribution,
  getFunnelTotals,
  getPageFunnel,
  getPageTraffic,
  recordPlanGateRejection,
} from '../../src/db/analytics';
import { pageViewTracking } from '../../src/middleware/analytics';

vi.mock('../../src/email/send', () => ({
  sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
}));

const BROWSER =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36';
const OTHER_BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/131.0';
const ADMIN_SECRET = 'test-admin-secret';

/**
 * Mirrors src/index.ts: API routes claim their requests first, then the
 * page-view middleware wraps whatever reaches the static docs handler.
 */
function buildApp() {
  const app = new Hono();
  app.route('/', registerRoute);
  app.route('/', analyticsRoute);
  app.use('*', pageViewTracking());
  app.get('*', (c) => c.html('<!doctype html><title>docs</title>'));
  return app;
}

let app: ReturnType<typeof buildApp>;

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.ADMIN_CRON_SECRET = ADMIN_SECRET;
  delete process.env.ADMIN_STATS_TOKEN;
  delete process.env.ANALYTICS_ENABLED;
  analyticsDb();
  app = buildApp();
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.ADMIN_CRON_SECRET;
  delete process.env.ADMIN_STATS_TOKEN;
});

function view(path: string, opts: { ip?: string; ua?: string; referer?: string } = {}) {
  const headers: Record<string, string> = {
    'X-Forwarded-For': opts.ip ?? '203.0.113.10',
    'User-Agent': opts.ua ?? BROWSER,
  };
  if (opts.referer) headers.Referer = opts.referer;
  return app.request(path, { headers });
}

function register(email: string, opts: { ip?: string; ua?: string; src?: string } = {}) {
  const url = opts.src ? `/auth/register?src=${encodeURIComponent(opts.src)}` : '/auth/register';
  return app.request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': opts.ip ?? '203.0.113.10',
      'User-Agent': opts.ua ?? BROWSER,
    },
    body: JSON.stringify({ email }),
  });
}

describe('page view recording', () => {
  it('records a docs page view with its traffic source', async () => {
    const res = await view('/compare/puppeteer/', { referer: 'https://www.google.com/search?q=puppeteer+alternative' });
    expect(res.status).toBe(200);

    const traffic = getPageTraffic(30);
    expect(traffic).toHaveLength(1);
    expect(traffic[0]).toMatchObject({
      path: '/compare/puppeteer/',
      pageviews: 1,
      sessions: 1,
      entries: 1,
      sources: { organic_search: 1 },
    });
    expect(traffic[0]?.topReferrers).toEqual([{ host: 'google.com', sessions: 1 }]);
  });

  it('stitches a second page into the same session and keeps the arrival source', async () => {
    await view('/compare/puppeteer/', { referer: 'https://www.google.com/' });
    await view('/quick-start/', { referer: 'http://localhost/compare/puppeteer/' });

    const traffic = getPageTraffic(30);
    const quickStart = traffic.find((r) => r.path === '/quick-start/');
    expect(quickStart).toMatchObject({ pageviews: 1, sessions: 1, entries: 0, sources: { organic_search: 1 } });

    const sessions = new Set(
      (analyticsDb().prepare('SELECT session_id FROM page_views').all() as { session_id: string }[]).map(
        (r) => r.session_id,
      ),
    );
    expect(sessions.size).toBe(1);
  });

  it('does not count crawlers, non-HTML responses or 404s', async () => {
    await view('/pricing/', { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    await app.request('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER },
      body: JSON.stringify({ email: 'json@acme.com' }),
    });

    expect(getPageTraffic(30)).toEqual([]);
  });

  it('never stores an IP address or a user agent', async () => {
    await view('/pricing/', { ip: '198.51.100.7', referer: 'https://news.ycombinator.com/' });

    const rows = analyticsDb().prepare('SELECT * FROM page_views').all() as Record<string, unknown>[];
    const serialised = JSON.stringify(rows);
    expect(serialised).not.toContain('198.51.100.7');
    expect(serialised).not.toContain('Chrome/129.0');
  });

  it('is fully off when ANALYTICS_ENABLED=false', async () => {
    process.env.ANALYTICS_ENABLED = 'false';
    const res = await view('/pricing/');
    expect(res.status).toBe(200);
    expect(getPageTraffic(30)).toEqual([]);
  });
});

describe('signup attribution', () => {
  it('joins a browser signup to the page the visitor last read', async () => {
    await view('/compare/puppeteer/', { referer: 'https://www.google.com/' });
    await view('/quick-start/', { referer: 'http://localhost/compare/puppeteer/' });

    const res = await register('dev@acme.com');
    expect(res.status).toBe(201);

    const user = findUserByEmail('dev@acme.com');
    const attribution = findSignupAttribution(user!.id);
    expect(attribution).toMatchObject({
      last_page: '/quick-start/',
      landing_page: '/compare/puppeteer/',
      source: 'organic_search',
      referrer_host: 'google.com',
      confidence: 'visitor',
    });
  });

  it('prefers the explicit src the signup form sends', async () => {
    await view('/quick-start/');
    const res = await register('explicit@acme.com', { src: '/compare/puppeteer/' });
    expect(res.status).toBe(201);

    const user = findUserByEmail('explicit@acme.com');
    expect(findSignupAttribution(user!.id)).toMatchObject({
      last_page: '/compare/puppeteer/',
      confidence: 'explicit',
    });
  });

  it('falls back to the network when the signup comes from a terminal, not the browser', async () => {
    await view('/quick-start/', { ip: '203.0.113.99', ua: BROWSER });

    // Same machine, different client: curl's user agent will never match the
    // browser's, so only the shared public IP can bridge the two.
    const res = await register('curl@acme.com', { ip: '203.0.113.99', ua: OTHER_BROWSER });
    expect(res.status).toBe(201);

    const user = findUserByEmail('curl@acme.com');
    expect(findSignupAttribution(user!.id)).toMatchObject({
      last_page: '/quick-start/',
      confidence: 'network',
    });
  });

  it('records an unattributed signup rather than silently dropping it', async () => {
    const res = await register('nowhere@acme.com', { ip: '192.0.2.44' });
    expect(res.status).toBe(201);

    const user = findUserByEmail('nowhere@acme.com');
    expect(findSignupAttribution(user!.id)).toMatchObject({ last_page: null, confidence: 'none' });
  });

  it('does not double-count a repeated registration for the same email', async () => {
    await view('/quick-start/');
    await register('once@acme.com');
    const second = await register('once@acme.com', { src: '/pricing/' });
    // A duplicate registration is refused (409 account_exists) before any write.
    expect(second.status).toBe(409);

    const rows = analyticsDb().prepare('SELECT COUNT(*) AS n FROM signup_attribution').get() as { n: number };
    expect(rows.n).toBe(1);
    const user = findUserByEmail('once@acme.com');
    expect(findSignupAttribution(user!.id)?.last_page).toBe('/quick-start/');
  });

  it('still issues the API key when attribution is impossible', async () => {
    process.env.ANALYTICS_ENABLED = 'false';
    const res = await register('noanalytics@acme.com');
    expect(res.status).toBe(201);
    expect((await res.json()).apiKey).toMatch(/^oge_sk_/);
  });
});

describe('page funnel', () => {
  it('reports sessions, signups and conversion rate per page', async () => {
    await view('/compare/puppeteer/', { referer: 'https://www.google.com/' });
    await view('/quick-start/', { referer: 'http://localhost/compare/puppeteer/' });
    await register('converted@acme.com', { src: '/compare/puppeteer/' });

    // A second visitor who reads the comparison page but never signs up.
    await view('/compare/puppeteer/', { ip: '198.51.100.1', referer: 'https://www.bing.com/' });

    const funnel = getPageFunnel(30);
    expect(funnel.find((r) => r.path === '/compare/puppeteer/')).toEqual({
      path: '/compare/puppeteer/',
      sessions: 2,
      signups: 1,
      conversionRate: 50,
      syntheticSignups: 0,
    });
    expect(funnel.find((r) => r.path === '/quick-start/')).toEqual({
      path: '/quick-start/',
      sessions: 1,
      signups: 0,
      conversionRate: 0,
      syntheticSignups: 0,
    });
  });
});

/**
 * ATY-513: the ATY-448 denominator fix stopped at `getFunnelStats()`
 * (`/admin/stats`). The two readers here attribute signups to pages, so a probe
 * registration does not just inflate a total — it inflates the per-page
 * `conversionRate` a landing page is judged on. If any of these flip, the funnel
 * has started counting probe traffic as customers again.
 */
describe('synthetic signup exclusion', () => {
  it('keeps a probe signup out of its page conversion rate and reports it separately', async () => {
    await view('/compare/puppeteer/', { referer: 'https://www.google.com/' });
    await register('real@acme.com', { src: '/compare/puppeteer/' });

    // A second session on the same page whose only "signup" is a probe.
    await view('/compare/puppeteer/', { ip: '198.51.100.1', referer: 'https://www.bing.com/' });
    await register('probe-aty112@example.invalid', { ip: '198.51.100.1', src: '/compare/puppeteer/' });

    expect(getPageFunnel(30).find((r) => r.path === '/compare/puppeteer/')).toEqual({
      path: '/compare/puppeteer/',
      sessions: 2,
      signups: 1,
      // 1/2, not the 100% two raw attribution rows over two sessions would read.
      conversionRate: 50,
      syntheticSignups: 1,
    });
  });

  it('still lists a page whose only signups were probes, with a zero rate', async () => {
    await view('/pricing/');
    await register('smoke@og-engine.test', { src: '/pricing/' });

    expect(getPageFunnel(30).find((r) => r.path === '/pricing/')).toMatchObject({
      sessions: 1,
      signups: 0,
      conversionRate: 0,
      syntheticSignups: 1,
    });
  });

  it('excludes probes from the totals and reports what it removed', async () => {
    await view('/quick-start/', { referer: 'https://www.google.com/' });
    await register('real@acme.com');
    await register('probe@example.invalid', { ip: '192.0.2.44', ua: OTHER_BROWSER });

    const totals = getFunnelTotals(30);
    expect(totals).toMatchObject({
      signups: 1,
      attributedSignups: 1,
      byConfidence: { explicit: 0, visitor: 1, network: 0, none: 0 },
      bySource: { organic_search: 1 },
      syntheticSignupsExcluded: 1,
    });
    // The point of reporting it: one reading reconstructs the pre-fix figure.
    expect(totals.signups + totals.syntheticSignupsExcluded).toBe(2);
  });

  it('counts an attribution row whose user was deleted as a real signup', async () => {
    await view('/quick-start/', { referer: 'https://www.google.com/' });
    await register('deleted@acme.com');

    const user = findUserByEmail('deleted@acme.com');
    expect(user).not.toBeNull();
    // `api_keys` carries a real foreign key, so an account deletion has to clear
    // it first; `signup_attribution.user_id` does not, so that row is left behind.
    analyticsDb().prepare('DELETE FROM api_keys WHERE user_id = ?').run(user!.id);
    analyticsDb().prepare('DELETE FROM users WHERE id = ?').run(user!.id);
    expect(findUserByEmail('deleted@acme.com')).toBeNull();
    expect(findSignupAttribution(user!.id)).not.toBeNull();

    const totals = getFunnelTotals(30);
    // A LEFT JOIN keeps the orphan; an inner join would have dropped it and
    // under-counted a real signup, trading one bias for another.
    expect(totals.signups).toBe(1);
    expect(totals.syntheticSignupsExcluded).toBe(0);
    expect(getPageFunnel(30).find((r) => r.path === '/quick-start/')).toMatchObject({
      signups: 1,
      conversionRate: 100,
      syntheticSignups: 0,
    });
  });
});

describe('GET /admin/analytics/*', () => {
  it('rejects a request without the admin secret', async () => {
    expect((await app.request('/admin/analytics/pages')).status).toBe(401);
    expect((await app.request('/admin/analytics/funnel')).status).toBe(401);
  });

  it('serves the per-page traffic table', async () => {
    await view('/pricing/', { referer: 'https://www.google.com/' });

    const res = await app.request('/admin/analytics/pages?days=7', {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    });
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.window.days).toBe(7);
    expect(body.rows).toEqual([
      expect.objectContaining({ path: '/pricing/', pageviews: 1, sessions: 1, sources: { organic_search: 1 } }),
    ]);
  });

  it('serves the funnel table with attribution confidence broken out', async () => {
    await view('/compare/puppeteer/', { referer: 'https://www.google.com/' });
    await register('funnel@acme.com');

    const res = await app.request('/admin/analytics/funnel?days=30', {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    });
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.totals).toMatchObject({
      pageviews: 1,
      sessions: 1,
      signups: 1,
      attributedSignups: 1,
      byConfidence: { explicit: 0, visitor: 1, network: 0, none: 0 },
      bySource: { organic_search: 1 },
      syntheticSignupsExcluded: 0,
    });
    expect(body.rows).toContainEqual({
      path: '/compare/puppeteer/',
      sessions: 1,
      signups: 1,
      conversionRate: 100,
      syntheticSignups: 0,
    });
  });

  it('reports the synthetic exclusion over the wire, not only in the reader', async () => {
    await view('/pricing/', { referer: 'https://www.google.com/' });
    await register('probe-aty112@example.invalid', { src: '/pricing/' });

    const body = await (
      await app.request('/admin/analytics/funnel', { headers: { Authorization: `Bearer ${ADMIN_SECRET}` } })
    ).json();

    expect(body.totals).toMatchObject({ signups: 0, attributedSignups: 0, syntheticSignupsExcluded: 1 });
    expect(body.rows).toContainEqual({
      path: '/pricing/',
      sessions: 1,
      signups: 0,
      conversionRate: 0,
      syntheticSignups: 1,
    });
  });

  it('returns an empty table rather than an error before anything is published', async () => {
    const res = await app.request('/admin/analytics/funnel', {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    });
    const body = await res.json();
    expect(body.rows).toEqual([]);
    expect(body.totals).toMatchObject({ pageviews: 0, sessions: 0, signups: 0 });
  });
});

/**
 * ATY-404: the 402 `plan_required` refusals are the only leading indicator of
 * paid-tier demand in the product. If this route stops answering, the number
 * that decides whether the Scale checkout is the bottleneck goes dark again.
 */
describe('GET /admin/analytics/plan-gate-rejections', () => {
  const ROUTE = '/admin/analytics/plan-gate-rejections';

  function get(path: string, token = ADMIN_SECRET) {
    return app.request(path, { headers: { Authorization: `Bearer ${token}` } });
  }

  function refuse(feature: string, endpoint: string, plan = 'free', method = 'POST') {
    recordPlanGateRejection({ feature, plan, method, endpoint });
  }

  it('rejects a request without the admin secret', async () => {
    expect((await app.request(ROUTE)).status).toBe(401);
  });

  it('serves the refusal table grouped by feature, plan and endpoint', async () => {
    refuse('custom_templates', '/templates');
    refuse('custom_templates', '/templates');
    refuse('custom_templates', '/render');
    refuse('batch', '/render/batch', 'starter');

    const res = await get(ROUTE);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.window.days).toBe(30);
    expect(body.feature).toBeNull();
    expect(body.totalRejections).toBe(4);
    expect(body.rows).toContainEqual({
      feature: 'custom_templates',
      plan: 'free',
      method: 'POST',
      endpoint: '/templates',
      rejections: 2,
    });
    // /templates (tried to create) and /render (tried to use) stay separate rows.
    expect(body.rows).toContainEqual({
      feature: 'custom_templates',
      plan: 'free',
      method: 'POST',
      endpoint: '/render',
      rejections: 1,
    });
    expect(body.rows).toContainEqual({
      feature: 'batch',
      plan: 'starter',
      method: 'POST',
      endpoint: '/render/batch',
      rejections: 1,
    });
  });

  it('filters to one feature and totals only that feature', async () => {
    refuse('custom_templates', '/templates');
    refuse('batch', '/render/batch');

    const res = await get(`${ROUTE}?feature=custom_templates`);
    const body = await res.json();
    expect(body.feature).toBe('custom_templates');
    expect(body.totalRejections).toBe(1);
    expect(body.rows).toEqual([expect.objectContaining({ feature: 'custom_templates', rejections: 1 })]);
  });

  it('returns an empty table for an unknown feature rather than an error', async () => {
    refuse('custom_templates', '/templates');

    const res = await get(`${ROUTE}?feature=not_a_gate`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.rows).toEqual([]);
    expect(body.totalRejections).toBe(0);
  });

  it('clamps days to the same MAX_WINDOW_DAYS as the sibling routes', async () => {
    expect((await get(`${ROUTE}?days=9999`)).status).toBe(200);
    expect((await (await get(`${ROUTE}?days=9999`)).json()).window.days).toBe(365);
    expect((await (await get(`${ROUTE}?days=7`)).json()).window.days).toBe(7);
    expect((await (await get(`${ROUTE}?days=0`)).json()).window.days).toBe(30);
    expect((await (await get(`${ROUTE}?days=abc`)).json()).window.days).toBe(30);
  });

  it('returns an empty table rather than an error before any refusal is recorded', async () => {
    const body = await (await get(ROUTE)).json();
    expect(body.rows).toEqual([]);
    expect(body.totalRejections).toBe(0);
  });
});

/**
 * ATY-174: reading the funnel must not require the credential that can reset
 * every free quota and log out every session. Every analytics route takes the
 * read-only ADMIN_STATS_TOKEN, and keeps taking ADMIN_CRON_SECRET so the caller
 * that exists today does not break while the narrow token rolls out.
 *
 * If any of these flip, either the read-only grant stopped working or an
 * endpoint that reports traffic became reachable without a credential.
 */
describe('GET /admin/analytics/* token scoping', () => {
  const STATS_TOKEN = 'test-stats-token';
  const ROUTES = [
    '/admin/analytics/pages',
    '/admin/analytics/funnel',
    '/admin/analytics/plan-gate-rejections',
  ] as const;

  function get(path: string, token?: string) {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    return app.request(path, { headers });
  }

  it.each(ROUTES)('accepts ADMIN_STATS_TOKEN on %s', async (path) => {
    process.env.ADMIN_STATS_TOKEN = STATS_TOKEN;
    expect((await get(path, STATS_TOKEN)).status).toBe(200);
  });

  it.each(ROUTES)('still accepts ADMIN_CRON_SECRET on %s', async (path) => {
    process.env.ADMIN_STATS_TOKEN = STATS_TOKEN;
    expect((await get(path, ADMIN_SECRET)).status).toBe(200);
  });

  it.each(ROUTES)('rejects a wrong or absent bearer on %s with 401', async (path) => {
    process.env.ADMIN_STATS_TOKEN = STATS_TOKEN;
    expect((await get(path, 'wrong-token')).status).toBe(401);
    expect((await get(path)).status).toBe(401);
  });

  it.each(ROUTES)('serves %s on ADMIN_STATS_TOKEN alone while the cron secret is unset', async (path) => {
    delete process.env.ADMIN_CRON_SECRET;
    process.env.ADMIN_STATS_TOKEN = STATS_TOKEN;
    expect((await get(path, STATS_TOKEN)).status).toBe(200);
  });

  it.each(ROUTES)('does not authenticate an empty-string credential on %s', async (path) => {
    process.env.ADMIN_STATS_TOKEN = '';
    expect((await get(path, '')).status).toBe(401);
  });

  it.each(ROUTES)('answers 500 rather than crashing or opening %s when neither is configured', async (path) => {
    delete process.env.ADMIN_CRON_SECRET;
    delete process.env.ADMIN_STATS_TOKEN;
    // No credential is configured, so there is nothing a caller could present.
    expect((await get(path, 'anything')).status).toBe(500);
    expect((await get(path)).status).toBe(500);
  });
});
