import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, createApiKey, createUser, getDb, logRender, type Plan, toSqliteDateTime } from '../../src/db';
import { classifyText, longestSpaceFreeRun } from '../../src/utils/space-free-script';

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.ADMIN_STATS_TOKEN = 'test_stats_token';
  delete process.env.ADMIN_CRON_SECRET;
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.ADMIN_STATS_TOKEN;
});

async function createApp() {
  const { adminRoute } = await import('../../src/api/admin');
  const app = new Hono();
  app.route('/', adminRoute);
  return app;
}

function getDemand(app: Hono, token?: string, query = '') {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/admin/analytics/space-free-script${query}`, { method: 'GET', headers });
}

/** Seed one render with the given title, `daysAgo` days back, for a plan. */
function seedRender(email: string, plan: Plan, title: string, daysAgo: number, format = 'og') {
  const user = createUser(email, plan);
  const apiKey = createApiKey(user.id);
  logRender({
    userId: user.id,
    apiKeyId: apiKey.id,
    endpoint: '/render',
    requestPayload: { title, format },
    format,
  });
  const at = toSqliteDateTime(new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000));
  getDb().prepare('UPDATE render_history SET created_at = ? WHERE user_id = ?').run(at, user.id);
  return user;
}

// 45 kana: at the 28px autofit floor that is ~1260px, wider than og's 1072px frame.
const LONG_JAPANESE = 'あ'.repeat(45);
// 10 kana: a real space-free run, but it fits, so it is demand without breakage.
const SHORT_JAPANESE = 'あ'.repeat(10);

describe('longestSpaceFreeRun', () => {
  it('returns 0 for Latin text with spaces', () => {
    expect(longestSpaceFreeRun('Ship the thing on Friday')).toBe(0);
  });

  it('counts an unbroken kana run', () => {
    expect(longestSpaceFreeRun(SHORT_JAPANESE)).toBe(10);
  });

  it('does not break a run on Latin characters embedded in it', () => {
    // The shipped breaker gets no break opportunity from 'SaaS', so the kana on
    // either side are one run, not two.
    expect(longestSpaceFreeRun('あああSaaSあああ')).toBe(6);
  });

  it('breaks a run on whitespace', () => {
    expect(longestSpaceFreeRun('あああ あああああ')).toBe(5);
  });

  it('counts Thai, Hangul and ideographs as space-free', () => {
    expect(longestSpaceFreeRun('สวัสดี')).toBeGreaterThan(0);
    expect(longestSpaceFreeRun('안녕하세요')).toBe(5);
    expect(longestSpaceFreeRun('日本語')).toBe(3);
  });
});

describe('classifyText', () => {
  it('flags a run that overflows the frame at the smallest permitted size', () => {
    const v = classifyText(LONG_JAPANESE, { contentWidth: 1072, minFontSize: 28 });
    expect(v.hasSpaceFreeScript).toBe(true);
    expect(v.wouldOverflow).toBe(true);
  });

  it('counts a short run as demand without calling it broken', () => {
    const v = classifyText(SHORT_JAPANESE, { contentWidth: 1072, minFontSize: 28 });
    expect(v.hasSpaceFreeScript).toBe(true);
    expect(v.wouldOverflow).toBe(false);
  });
});

describe('GET /admin/analytics/space-free-script', () => {
  it('rejects a request with no token', async () => {
    const res = await getDemand(await createApp());
    expect(res.status).toBe(401);
  });

  it('rejects a wrong token', async () => {
    const res = await getDemand(await createApp(), 'nope');
    expect(res.status).toBe(401);
  });

  it('accepts the read-only ADMIN_STATS_TOKEN', async () => {
    const res = await getDemand(await createApp(), 'test_stats_token');
    expect(res.status).toBe(200);
  });

  it('still accepts ADMIN_CRON_SECRET when the narrow token is unset', async () => {
    delete process.env.ADMIN_STATS_TOKEN;
    process.env.ADMIN_CRON_SECRET = 'legacy_secret';
    const res = await getDemand(await createApp(), 'legacy_secret');
    expect(res.status).toBe(200);
    delete process.env.ADMIN_CRON_SECRET;
  });

  it('separates demand, breakage, and paying accounts', async () => {
    seedRender('latin@example.com', 'free', 'A perfectly ordinary English title', 3);
    seedRender('jp-free@example.com', 'free', LONG_JAPANESE, 5);
    seedRender('jp-paid@example.com', 'pro', LONG_JAPANESE, 7);
    seedRender('jp-short@example.com', 'free', SHORT_JAPANESE, 9);

    const res = await getDemand(await createApp(), 'test_stats_token');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.renders_total).toBe(4);
    expect(body.accounts_total).toBe(4);
    // Three renders carry a space-free run; only the two long ones overflow.
    expect(body.renders_with_space_free_script).toBe(3);
    expect(body.accounts_with_space_free_script).toBe(3);
    expect(body.renders_overflowing).toBe(2);
    expect(body.accounts_overflowing).toBe(2);
    // This is the number that prices ATY-99.
    expect(body.paying_accounts_with_space_free_script).toBe(1);
    expect(body.paying_accounts_overflowing).toBe(1);
    expect(body.payloads_unparseable).toBe(0);
  });

  it('excludes renders older than the window', async () => {
    seedRender('old@example.com', 'pro', LONG_JAPANESE, 120);
    seedRender('recent@example.com', 'free', LONG_JAPANESE, 10);

    const res = await getDemand(await createApp(), 'test_stats_token');
    const body = await res.json();

    expect(body.window_days).toBe(90);
    expect(body.renders_total).toBe(1);
    expect(body.paying_accounts_overflowing).toBe(0);
  });

  it('honours an explicit window', async () => {
    seedRender('d20@example.com', 'free', LONG_JAPANESE, 20);
    seedRender('d2@example.com', 'free', LONG_JAPANESE, 2);

    const res = await getDemand(await createApp(), 'test_stats_token', '?days=7');
    const body = await res.json();

    expect(body.window_days).toBe(7);
    expect(body.renders_total).toBe(1);
  });

  it('rejects a nonsensical window instead of silently defaulting', async () => {
    const res = await getDemand(await createApp(), 'test_stats_token', '?days=0');
    expect(res.status).toBe(400);
  });

  it('counts an unparseable payload instead of throwing', async () => {
    const user = seedRender('broken@example.com', 'free', 'ok', 1);
    getDb().prepare('UPDATE render_history SET request_payload = ? WHERE user_id = ?').run('not json', user.id);

    const res = await getDemand(await createApp(), 'test_stats_token');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.payloads_unparseable).toBe(1);
    expect(body.renders_with_space_free_script).toBe(0);
  });

  it('never returns payload text or account identifiers', async () => {
    seedRender('leaky@example.com', 'pro', LONG_JAPANESE, 1);

    const res = await getDemand(await createApp(), 'test_stats_token');
    const raw = await res.text();

    expect(raw).not.toContain('leaky@example.com');
    expect(raw).not.toContain('あ');
  });
});
