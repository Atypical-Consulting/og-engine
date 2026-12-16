import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import pkg from '../../package.json' with { type: 'json' };
import { healthRoute } from '../../src/api/health';
import { registerFonts } from '../../src/engine/fonts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new Hono();
app.route('/', healthRoute);

beforeAll(async () => {
  await registerFonts(join(__dirname, '..', '..', 'fonts'));
});

describe('GET /health', () => {
  it('returns 200 with status ok', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
  });

  it('returns fonts, formats, templates, and version', async () => {
    const res = await app.request('/health');
    const body = await res.json();
    expect(body.fonts).toBeInstanceOf(Array);
    expect(body.fonts.length).toBeGreaterThan(0);
    expect(body.formats).toEqual(['og', 'twitter', 'square', 'linkedin', 'story', 'readme']);
    expect(body.templates).toEqual([
      'default',
      'social-card',
      'blog-hero',
      'email-banner',
      'event',
      'github-repo',
      'product-card',
      'readme-banner',
      'testimonial',
      'news-article',
      'pricing',
      'profile-card',
      'announcement',
    ]);
    expect(body.version).toBe(pkg.version);
  });

  // Without this, nobody can tell whether a given fix is actually deployed —
  // `version` only moves on a release, not on a deploy.
  it('identifies the running build', async () => {
    process.env.GIT_SHA = 'abc1234';
    const res = await app.request('/health');
    const body = await res.json();
    expect(body.build.commit).toBe('abc1234');
    delete process.env.GIT_SHA;
  });

  it('falls back to Fly’s per-deploy image ref when no sha was baked in', async () => {
    delete process.env.GIT_SHA;
    process.env.FLY_IMAGE_REF = 'registry.fly.io/og-engine:deployment-01JABC';
    const res = await app.request('/health');
    const body = await res.json();
    expect(body.build.commit).toBeNull();
    expect(body.build.image).toBe('registry.fly.io/og-engine:deployment-01JABC');
    delete process.env.FLY_IMAGE_REF;
  });

  // `/admin/stats` accepts ADMIN_STATS_TOKEN *or* ADMIN_CRON_SECRET, so a
  // deployment holding only the cron secret answers 401 exactly as a fully
  // provisioned one does. The two states need opposite remedies and no external
  // probe separates them. See src/api/health.ts.
  describe('admin credential presence', () => {
    const VARS = ['ADMIN_STATS_TOKEN', 'ADMIN_CRON_SECRET', 'ERROR_LOG_TOKEN'] as const;
    const ORIGINAL = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));

    afterEach(() => {
      for (const name of VARS) {
        if (ORIGINAL[name] === undefined) delete process.env[name];
        else process.env[name] = ORIGINAL[name];
      }
    });

    it('separates a stats-token deployment from a cron-secret-only one', async () => {
      process.env.ADMIN_CRON_SECRET = 'cron-value';
      delete process.env.ADMIN_STATS_TOKEN;
      delete process.env.ERROR_LOG_TOKEN;

      const body = await (await app.request('/health')).json();
      expect(body.adminAuth).toEqual({ statsToken: false, cronSecret: true, errorLogToken: false });

      process.env.ADMIN_STATS_TOKEN = 'stats-value';
      const provisioned = await (await app.request('/health')).json();
      expect(provisioned.adminAuth.statsToken).toBe(true);
    });

    // requireAdminBearer() filters on `!!value`, so an empty string never
    // authenticates. If this block ever reported it as present, /health would
    // claim a credential works that the gate rejects.
    it('reads an empty string as unset, exactly as the gate does', async () => {
      process.env.ADMIN_STATS_TOKEN = '';
      const body = await (await app.request('/health')).json();
      expect(body.adminAuth.statsToken).toBe(false);
    });

    // The one assertion that must never stop holding: this route is public.
    it('never serialises a credential value', async () => {
      for (const name of VARS) process.env[name] = `super-secret-${name}`;
      const raw = await (await app.request('/health')).text();
      for (const name of VARS) expect(raw).not.toContain(`super-secret-${name}`);
      expect(JSON.parse(raw).adminAuth).toEqual({
        statsToken: true,
        cronSecret: true,
        errorLogToken: true,
      });
    });
  });

  // The limiter resolves {key, source} per request and then drops `source`.
  // Echoing it here is what makes "is the key caller-controlled?" one curl
  // instead of an inference across several rate-limited requests, two of whose
  // outcomes read identically. See src/api/health.ts.
  describe('client IP echo', () => {
    const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

    afterEach(() => {
      if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
    });

    it('reports the attested address and names it attested', async () => {
      process.env.NODE_ENV = 'production';
      const res = await app.request('/health', { headers: { 'fly-client-ip': '198.51.100.7' } });
      const body = await res.json();
      expect(body.clientIp).toEqual({ key: '198.51.100.7', source: 'attested' });
    });

    // Outcome 2: the proxy passed a forged header through. The key contains a
    // value the caller chose, which is the whole defect this ticket closes.
    it('exposes a caller-chosen key, so a forged attested header is visible', async () => {
      process.env.NODE_ENV = 'production';
      const res = await app.request('/health', { headers: { 'fly-client-ip': '203.0.113.7' } });
      const body = await res.json();
      expect(body.clientIp.key).toContain('203.0.113.7');
    });

    // Outcome 3: nothing attests. Reads identically to outcome 1 from bucket
    // arithmetic alone; here it is unambiguous.
    it('names the unattested collapse rather than hiding it behind a shared key', async () => {
      process.env.NODE_ENV = 'production';
      const res = await app.request('/health', { headers: { 'x-forwarded-for': '203.0.113.9' } });
      const body = await res.json();
      expect(body.clientIp).toEqual({ key: 'unattested', source: 'unattested' });
    });
  });
});
