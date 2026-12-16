/**
 * The load-bearing test for ATY-497: if the upgrade click stops being recorded,
 * or starts being recorded without its outcome, this file fails.
 *
 * `GET /upgrade/:plan` never 404s and never 500s — an unknown plan and a plan
 * whose Payment Link is unset both answer a 302 to the pricing page. From the
 * outside those are indistinguishable from a healthy funnel, so the outcome
 * column is the only thing standing between us and a silent revenue outage.
 * The `#plan` fragment ATY-412 added to the sellable-plan bounce does not
 * change that: a fragment is never sent to the server.
 */

import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetUpgradeClickDrops, upgradeClickDrops } from '../../src/analytics/write-failures';
import { analyticsRoute } from '../../src/api/analytics';
import { upgradeRoute } from '../../src/api/upgrade';
import { closeDb, createSession, createUser } from '../../src/db';
import { analyticsDb, getUpgradeClicks, type UpgradeClickRecord } from '../../src/db/analytics';
import { PAYMENT_LINK_ENV_KEYS } from '../../src/utils/checkout-link';

const PRO_LINK = 'https://buy.stripe.com/7sY5kDcH26sI73IafFfAc01';
const BROWSER =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36';
const ADMIN_TOKEN = 'test-stats-token';
const BUYER_IP = '203.0.113.42';

let app: Hono;

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.ADMIN_STATS_TOKEN = ADMIN_TOKEN;
  delete process.env.ANALYTICS_ENABLED;
  for (const key of Object.values(PAYMENT_LINK_ENV_KEYS)) delete process.env[key];
  analyticsDb();
  resetUpgradeClickDrops();
  app = new Hono();
  app.route('/', analyticsRoute);
  app.route('/', upgradeRoute);
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.ADMIN_STATS_TOKEN;
  for (const key of Object.values(PAYMENT_LINK_ENV_KEYS)) delete process.env[key];
});

/** A click the way a real browser sends it. */
function click(path: string, opts: { cookie?: string; ua?: string; referer?: string; headers?: HeadersInit } = {}) {
  const headers = new Headers(opts.headers);
  headers.set('X-Forwarded-For', BUYER_IP);
  headers.set('User-Agent', opts.ua ?? BROWSER);
  if (opts.cookie) headers.set('Cookie', opts.cookie);
  if (opts.referer) headers.set('Referer', opts.referer);
  return app.request(`http://og-engine.com${path}`, { headers });
}

function signIn(email: string) {
  const user = createUser(email);
  const token = crypto.randomUUID();
  createSession(user.id, token);
  return { user, cookie: `oge_session=${token}` };
}

function rows(): UpgradeClickRecord[] {
  return analyticsDb().prepare('SELECT * FROM upgrade_clicks ORDER BY created_at, plan').all() as UpgradeClickRecord[];
}

/**
 * Asserts an anonymous buyer reached Stripe.
 *
 * This read `toBe(PRO_LINK)` — a bare link — until ATY-562, because an
 * anonymous buyer had no identity to carry. The hop now carries a checkout
 * claim, which is what hands a logged-out buyer the key they paid for when
 * they come back. The link is asserted by shape rather than by value, since
 * the claim id is minted per request.
 *
 * What this file is about does not change: the click row and its outcome
 * column are still the only things that can see a silent revenue outage.
 */
function expectReachedStripe(location: string | null, link: string): void {
  const url = new URL(location ?? '');
  expect(url.origin + url.pathname).toBe(link);
  expect(url.searchParams.get('client_reference_id')).toMatch(/^claim_[0-9a-f-]{36}$/);
}

/** The claim secret the hop planted, which must never reach a click row. */
function claimSecretFrom(res: Response): string | undefined {
  return (res.headers.get('Set-Cookie') ?? '').match(/oge_claim=([^;]+)/)?.[1];
}

describe('GET /upgrade/:plan — the three outcomes', () => {
  it('records to_stripe when the buyer actually reaches Stripe', async () => {
    const res = await click('/upgrade/pro');

    expect(res.status).toBe(302);
    expectReachedStripe(res.headers.get('Location'), PRO_LINK);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ plan: 'pro', outcome: 'to_stripe' });

    // ATY-562: a claim is a credential, so no half of it may land in an
    // analytics row. Asserted over the whole row rather than a column list, so
    // a future column that carried one fails here — in the file that owns the
    // click row — rather than in a security review after the fact.
    const row = JSON.stringify(rows()[0]);
    expect(row).not.toContain('claim_');
    expect(row).not.toContain(claimSecretFrom(res) as string);
  });

  it('records bounced_no_link when the plan is sellable but its Payment Link is unset', async () => {
    // Exactly the live Scale case: DEFAULT_PAYMENT_LINKS.scale is null, so Scale
    // sells only while STRIPE_PAYMENT_LINK_SCALE is set as a Fly secret.
    const res = await click('/upgrade/scale');

    expect(res.status).toBe(302);
    // The fragment is ATY-412: a known plan bounces to its own pricing card.
    // It changes nothing here — a fragment never reaches the server, so the
    // outcome column is still the only thing that can see this branch.
    expect(res.headers.get('Location')).toBe('/pricing/#scale');
    expect(rows()[0]).toMatchObject({ plan: 'scale', outcome: 'bounced_no_link' });
  });

  it('records to_stripe for Scale the moment the Payment Link is configured', async () => {
    process.env.STRIPE_PAYMENT_LINK_SCALE = 'https://buy.stripe.com/test_scale_link';

    await click('/upgrade/scale');

    expect(rows()[0]).toMatchObject({ plan: 'scale', outcome: 'to_stripe' });
  });

  it('records bounced_unknown_plan for a CTA pointing at a plan that does not exist', async () => {
    const res = await click('/upgrade/enterprise');

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/pricing/');
    expect(rows()[0]).toMatchObject({ plan: 'enterprise', outcome: 'bounced_unknown_plan' });
  });

  it('collapses a junk plan segment to `other` rather than storing free text', async () => {
    await click('/upgrade/%3Cscript%3Ealert(1)%3C%2Fscript%3E');

    expect(rows()[0]).toMatchObject({ plan: 'other', outcome: 'bounced_unknown_plan' });
  });
});

describe('GET /upgrade/:plan — who clicked', () => {
  it('records an anonymous click with a null user', async () => {
    await click('/upgrade/starter');

    expect(rows()[0]?.user_id).toBeNull();
  });

  it('carries the user id when the click arrives with a live session', async () => {
    const { user, cookie } = signIn('buyer@example.com');

    await click('/upgrade/starter', { cookie });

    expect(rows()[0]?.user_id).toBe(user.id);
  });

  it('records a signed-in bounce too — a paying-intent buyer hitting a dead link is the worst case', async () => {
    const { user, cookie } = signIn('scale@example.com');

    await click('/upgrade/scale', { cookie });

    expect(rows()[0]).toMatchObject({ plan: 'scale', outcome: 'bounced_no_link', user_id: user.id });
  });
});

describe('GET /upgrade/:plan — what we refuse to count', () => {
  it('ignores automated clients', async () => {
    const res = await click('/upgrade/pro', { ua: 'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)' });

    expect(res.status).toBe(302);
    expect(rows()).toHaveLength(0);
  });

  it('ignores a request with no user agent at all', async () => {
    const res = await app.request('http://og-engine.com/upgrade/pro');

    expect(res.status).toBe(302);
    expect(rows()).toHaveLength(0);
  });

  it('ignores a prefetch — a speculatively loaded /upgrade/pro is not intent', async () => {
    const res = await click('/upgrade/pro', { headers: { 'Sec-Purpose': 'prefetch;anonymous-client-ip' } });

    expect(res.status).toBe(302);
    expect(rows()).toHaveLength(0);
  });

  it('records nothing when ANALYTICS_ENABLED=false, and still sells', async () => {
    process.env.ANALYTICS_ENABLED = 'false';

    const res = await click('/upgrade/pro');

    expectReachedStripe(res.headers.get('Location'), PRO_LINK);
    expect(rows()).toHaveLength(0);
  });
});

describe('GET /upgrade/:plan — the write can never cost us the sale', () => {
  it('still returns the 302 to Stripe when the insert fails outright', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A real forced failure, not a mock: analyticsDb() memoises its schema run
    // per handle, so the table does not come back and the INSERT throws.
    analyticsDb().exec('DROP TABLE upgrade_clicks');

    const res = await click('/upgrade/pro', { cookie: signIn('resilient@example.com').cookie });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toContain('buy.stripe.com');
    // Its own prefix, not the page-view tracker's `[analytics]` — the two
    // failures have different consequences and must grep apart.
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('[upgrade-click]'), expect.anything());
    logged.mockRestore();
  });

  it('still bounces to the pricing page when the insert fails on an unsellable plan', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    analyticsDb().exec('DROP TABLE upgrade_clicks');

    const res = await click('/upgrade/scale');

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/pricing/#scale');
    logged.mockRestore();
  });

  it('counts the drop so a lost row cannot read as a click that never happened', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    analyticsDb().exec('DROP TABLE upgrade_clicks');

    await click('/upgrade/pro');
    await click('/upgrade/scale');

    const drops = upgradeClickDrops();
    expect(drops.dropped).toBe(2);
    expect(drops.firstAt).not.toBeNull();
    expect(drops.lastError).toContain('upgrade_clicks');
    logged.mockRestore();
  });

  it('keeps the drop counter out of the database it reports on', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    analyticsDb().exec('DROP TABLE upgrade_clicks');
    await click('/upgrade/pro');

    // The whole point: the tally survives a database that cannot be written to,
    // so it is still readable in exactly the failure it exists to report.
    expect(upgradeClickDrops().dropped).toBe(1);
    logged.mockRestore();
  });
});

describe('upgrade clicks — surface attribution', () => {
  it('separates the three surfaces carrying the same priced CTAs', async () => {
    await click('/upgrade/pro', { referer: 'https://og-engine.com/pricing/' });
    await click('/upgrade/pro', { referer: 'https://og-engine.com/' });
    await click('/upgrade/starter', { referer: 'https://og-engine.com/dashboard/billing' });

    // Normalised the same way page_views.path is, so `/dashboard/billing` and
    // `/dashboard/billing/` never split the same surface into two rows.
    expect(getUpgradeClicks(30).bySurface).toEqual([
      { surface: '/', clicks: 1, toStripe: 1 },
      { surface: '/dashboard/billing/', clicks: 1, toStripe: 1 },
      { surface: '/pricing/', clicks: 1, toStripe: 1 },
    ]);
  });

  it('never stores a third-party URL as a surface', async () => {
    await click('/upgrade/pro', { referer: 'https://news.ycombinator.com/item?id=1234567' });

    expect(rows()[0]).toMatchObject({ referrer_host: 'news.ycombinator.com', referrer_path: null, source: 'social' });
  });
});

describe('GET /admin/analytics/funnel — upgrade clicks', () => {
  async function funnel() {
    const res = await app.request('/admin/analytics/funnel', {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      upgradeClicks: Partial<ReturnType<typeof getUpgradeClicks>> & {
        available: boolean;
        reason?: string;
        writeFailures: ReturnType<typeof upgradeClickDrops>;
      };
    };
  }

  it('breaks the clicks down by plan and outcome', async () => {
    await click('/upgrade/pro');
    await click('/upgrade/pro', { cookie: signIn('pro@example.com').cookie });
    await click('/upgrade/scale');
    await click('/upgrade/enterprise');

    const { upgradeClicks } = await funnel();

    expect(upgradeClicks.clicks).toBe(4);
    expect(upgradeClicks.toStripe).toBe(2);
    expect(upgradeClicks.bouncedNoLink).toBe(1);
    expect(upgradeClicks.bouncedUnknownPlan).toBe(1);
    expect(upgradeClicks.byPlanAndOutcome).toEqual([
      { plan: 'pro', outcome: 'to_stripe', clicks: 2, visitors: 1, signedIn: 1, anonymous: 1 },
      { plan: 'enterprise', outcome: 'bounced_unknown_plan', clicks: 1, visitors: 1, signedIn: 0, anonymous: 1 },
      { plan: 'scale', outcome: 'bounced_no_link', clicks: 1, visitors: 1, signedIn: 0, anonymous: 1 },
    ]);
  });

  it('reads zero on an empty window instead of omitting the counter', async () => {
    const { upgradeClicks } = await funnel();

    expect(upgradeClicks).toMatchObject({
      available: true,
      clicks: 0,
      toStripe: 0,
      bouncedNoLink: 0,
      bouncedUnknownPlan: 0,
    });
  });

  it('degrades to available:false rather than 500ing the whole funnel when the read fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await click('/upgrade/pro');
    analyticsDb().exec('DROP TABLE upgrade_clicks');
    await click('/upgrade/scale');

    const { upgradeClicks } = await funnel();

    // No `clicks: 0` to mistake for a quiet week, the signup funnel above it
    // still answers 200, and the drop tally survives the thing it reports on.
    expect(upgradeClicks.available).toBe(false);
    expect(upgradeClicks.clicks).toBeUndefined();
    expect(upgradeClicks.reason).toContain('upgrade_clicks');
    expect(upgradeClicks.writeFailures.dropped).toBe(1);
    logged.mockRestore();
  });

  it('reports the dropped writes next to the counts, so a zero can be trusted', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    analyticsDb().exec('DROP TABLE upgrade_clicks');
    await click('/upgrade/pro');
    analyticsDb().exec(
      'CREATE TABLE upgrade_clicks (id TEXT PRIMARY KEY, plan TEXT, outcome TEXT, user_id TEXT, visitor_hash TEXT, source TEXT, referrer_host TEXT, referrer_path TEXT, created_at TEXT)',
    );
    await click('/upgrade/pro');

    const { upgradeClicks } = await funnel();

    // One click recorded, one lost. Without `writeFailures` those two look like
    // one click and nothing else — which is the whole hazard.
    expect(upgradeClicks.clicks).toBe(1);
    expect(upgradeClicks.writeFailures.dropped).toBe(1);
    expect(upgradeClicks.writeFailures.since).toEqual(expect.any(String));
    logged.mockRestore();
  });

  it('returns no visitor hash, no user id, no raw IP and no price_ id', async () => {
    await click('/upgrade/pro', { cookie: signIn('privacy@example.com').cookie });
    await click('/upgrade/scale', { referer: 'https://og-engine.com/pricing/' });

    const res = await app.request('/admin/analytics/funnel', {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const body = await res.text();

    expect(body).not.toContain(BUYER_IP);
    expect(body).not.toMatch(/price_[A-Za-z0-9]{8,}/);
    expect(body).not.toContain('privacy@example.com');
    expect(body).not.toContain('visitor_hash');
    expect(body).not.toContain('buy.stripe.com');
    // The row the endpoint aggregates is itself free of the raw IP.
    expect(JSON.stringify(rows())).not.toContain(BUYER_IP);
  });

  it('still requires the admin bearer', async () => {
    const res = await app.request('/admin/analytics/funnel');
    expect(res.status).toBe(401);
  });
});
