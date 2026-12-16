import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { batchRoute } from '../../src/api/batch';
import { renderRoute } from '../../src/api/render';
import { renderFromUrlRoute } from '../../src/api/render-from-url';
import { templatesRoute } from '../../src/api/templates';
import {
  type ApiKeyRecord,
  closeDb,
  createApiKey,
  createCustomTemplate,
  createUser,
  findCustomTemplate,
  type Plan,
  updatePlan,
} from '../../src/db';
import { getPlanGateRejections } from '../../src/db/analytics';
import {
  authMiddleware,
  canAccessFeature,
  optionalAuthMiddleware,
  planGate,
  quotaGate,
} from '../../src/middleware/auth';

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

describe('authMiddleware', () => {
  function createApp() {
    const app = new Hono();
    app.use('/protected', authMiddleware());
    app.get('/protected', (c) => {
      const key = (c as any).get('apiKey') as ApiKeyRecord;
      return c.json({ email: key.email });
    });
    return app;
  }

  it('rejects request without auth header', async () => {
    const app = createApp();
    const res = await app.request('/protected');
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe('unauthorized');
  });

  it('rejects request with invalid key', async () => {
    const app = createApp();
    const res = await app.request('/protected', {
      headers: { Authorization: 'Bearer oge_sk_invalid' },
    });
    expect(res.status).toBe(401);
  });

  it('accepts request with valid key', async () => {
    const user = createUser('auth@example.com');
    const record = createApiKey(user.id);
    const app = createApp();
    const res = await app.request('/protected', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.email).toBe('auth@example.com');
  });

  // ATY-298: authentication does not enforce quota. The gate used to live here,
  // which meant every route mounted with authMiddleware() inherited a 429 —
  // including GET /usage, the only endpoint that reports your remaining quota.
  // A route that consumes renders composes quotaGate() explicitly.
  it('admits a request at quota — quota is not an auth concern', async () => {
    const user = createUser('quota@example.com');
    const record = createApiKey(user.id);
    await exhaustQuota(user.id);

    const app = createApp();
    const res = await app.request('/protected', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.email).toBe('quota@example.com');
  });
});

/** Drives calls_used up to calls_limit for the given user. */
async function exhaustQuota(userId: string) {
  const { getDb } = await import('../../src/db');
  getDb().prepare('UPDATE users SET calls_used = calls_limit WHERE id = ?').run(userId);
}

describe('quotaGate', () => {
  function createApp() {
    const app = new Hono();
    app.use('/metered', authMiddleware(), quotaGate());
    app.get('/metered', (c) => c.text('rendered'));
    return app;
  }

  it('returns 429 quota_exceeded when at the limit', async () => {
    const user = createUser('gate-at-limit@example.com');
    const record = createApiKey(user.id);
    await exhaustQuota(user.id);

    const res = await createApp().request('/metered', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe('quota_exceeded');
    expect(body.details.limit).toBe(500);
    expect(body.details.used).toBe(500);
    expect(body.details.plan).toBe('free');
    expect(body.details.upgradeUrl).toBe('https://og-engine.com/pricing');
  });

  it('passes through below the limit', async () => {
    const user = createUser('gate-under-limit@example.com');
    const record = createApiKey(user.id);

    const res = await createApp().request('/metered', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('rendered');
  });

  it('is a no-op with no user in context', async () => {
    const app = new Hono();
    app.use('/metered', quotaGate());
    app.get('/metered', (c) => c.text('rendered'));

    const res = await app.request('/metered');
    expect(res.status).toBe(200);
  });

  // ATY-271: six consecutive reset-free-quotas.yml failures plus a skipped
  // November meant free users who hit their cap stayed capped for months. The
  // quota check now rolls a free user into the current month first, so a stale
  // period can no longer lock a developer out of the product.
  it('admits a free user whose quota was exhausted in an earlier month', async () => {
    const user = createUser('stale-period@example.com');
    const record = createApiKey(user.id);
    const { getDb } = await import('../../src/db');
    getDb()
      .prepare('UPDATE users SET calls_used = calls_limit, period_start = ? WHERE id = ?')
      .run('2026-05-01T04:09:01.000Z', user.id);

    const app = createApp();
    const res = await app.request('/metered', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    expect(res.status).toBe(200);
    const refreshed = getDb().prepare('SELECT calls_used FROM users WHERE id = ?').get(user.id) as {
      calls_used: number;
    };
    expect(refreshed.calls_used).toBe(0);
  });

  it('still rejects a paid user who is over quota with a stale period', async () => {
    const user = createUser('stale-paid@example.com');
    updatePlan(user.id, 'pro');
    const record = createApiKey(user.id);
    const { getDb } = await import('../../src/db');
    getDb()
      .prepare('UPDATE users SET calls_used = calls_limit, period_start = ? WHERE id = ?')
      .run('2026-05-01T04:09:01.000Z', user.id);

    const app = createApp();
    const res = await app.request('/metered', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    expect(res.status).toBe(429);
  });
});

describe('optionalAuthMiddleware', () => {
  function createApp() {
    const app = new Hono();
    app.use('/optional', optionalAuthMiddleware());
    app.get('/optional', (c) => {
      const key = (c as any).get('apiKey') as ApiKeyRecord | undefined;
      return c.json({ authenticated: !!key });
    });
    return app;
  }

  it('allows unauthenticated requests', async () => {
    const app = createApp();
    const res = await app.request('/optional');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.authenticated).toBe(false);
  });

  it('attaches key when provided', async () => {
    const user = createUser('opt@example.com');
    const record = createApiKey(user.id);
    const app = createApp();
    const res = await app.request('/optional', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.authenticated).toBe(true);
  });
});

describe('planGate', () => {
  it('returns 402 when plan insufficient', async () => {
    const user = createUser('gate@example.com'); // free plan
    const record = createApiKey(user.id);
    const app = new Hono();
    app.use('/gated', authMiddleware(), planGate('batch'));
    app.get('/gated', (c) => c.text('ok'));

    const res = await app.request('/gated', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe('plan_required');
  });

  it('points the refusal at the cheapest unlocking tier, not /pricing (ATY-412)', async () => {
    const user = createUser('upgrade-url@example.com'); // free plan
    const record = createApiKey(user.id);
    const app = new Hono();
    app.use('/gated', authMiddleware(), planGate('batch'));
    app.get('/gated', (c) => c.text('ok'));

    const res = await app.request('/gated', {
      headers: { Authorization: `Bearer ${record.key}` },
    });

    expect(res.status).toBe(402);
    // The whole body, not just upgradeUrl: the 402 payload is a published
    // contract (api-reference/errors.mdx), so a key renamed or dropped while
    // the destination changed has to fail here.
    expect(await res.json()).toEqual({
      error: 'plan_required',
      message: 'This feature requires a higher plan. Your plan: free.',
      details: {
        feature: 'batch',
        currentPlan: 'free',
        requiredPlans: ['pro', 'scale'],
        // `batch` opens at Pro, so Pro is what this refusal sells. Scale would
        // be upselling a caller who does not need it.
        upgradeUrl: 'https://og-engine.com/upgrade/pro',
      },
      docs: 'https://og-engine.com/api-reference/errors#plan_required',
    });
  });

  it('allows when plan is sufficient', async () => {
    const user = createUser('pro@example.com');
    const record = createApiKey(user.id);
    updatePlan(user.id, 'pro');
    const app = new Hono();
    app.use('/gated', authMiddleware(), planGate('batch'));
    app.get('/gated', (c) => c.text('ok'));

    const res = await app.request('/gated', {
      headers: { Authorization: `Bearer ${record.key}` },
    });
    expect(res.status).toBe(200);
  });
});

describe('custom_templates gate (ATY-252)', () => {
  // These tests exist because FEATURE_GATES.custom_templates was *already*
  // correct and the gate still never fired: planGate was registered path-wide
  // in src/index.ts, ahead of the per-route authMiddleware() it depends on, so
  // it read no user and waved every request through. Asserting on the gate map
  // would not have caught that, and must not be what replaces these.

  const LAYERS = [{ type: 'text' as const, content: '{{title}}', x: 10, y: 10, fontSize: 48 }];

  /** Mounted exactly as src/index.ts does: no path-level middleware on /templates. */
  function templatesApp() {
    const app = new Hono();
    app.route('/', templatesRoute);
    return app;
  }

  /** Mounted exactly as src/index.ts does: app-level auth, no planGate. */
  function renderApp() {
    const app = new Hono();
    app.use('/render', authMiddleware());
    app.route('/', renderRoute);
    app.route('/', renderFromUrlRoute);
    app.route('/', batchRoute);
    return app;
  }

  function keyFor(email: string, plan: Plan): string {
    const user = createUser(email);
    const record = createApiKey(user.id);
    if (plan !== 'free') updatePlan(user.id, plan);
    return record.key;
  }

  function body(key: string, payload: object): RequestInit {
    return {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    };
  }

  it('refuses POST /templates on a free plan', async () => {
    const key = keyFor('free-post@example.com', 'free');
    const res = await templatesApp().request('/templates', body(key, { name: 'probe', layers: LAYERS }));

    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.error).toBe('plan_required');
    expect(json.details.feature).toBe('custom_templates');
    expect(json.details.requiredPlans).toEqual(['scale']);
  });

  it('refuses GET /templates on a free plan', async () => {
    const key = keyFor('free-get@example.com', 'free');
    const res = await templatesApp().request('/templates', { headers: { Authorization: `Bearer ${key}` } });

    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('plan_required');
  });

  it('refuses DELETE /templates/:id on a free plan, and does not delete', async () => {
    const owner = createUser('scale-owner@example.com');
    const ownerKey = createApiKey(owner.id);
    updatePlan(owner.id, 'scale');
    const tmpl = createCustomTemplate(ownerKey.id, 'keep-me', { name: 'keep-me', layers: LAYERS });

    const freeKey = keyFor('free-delete@example.com', 'free');
    const res = await templatesApp().request(`/templates/${tmpl.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${freeKey}` },
    });

    expect(res.status).toBe(402);
    expect(findCustomTemplate(ownerKey.id, 'keep-me')).toBeTruthy();
  });

  it('allows the three /templates routes on a scale plan', async () => {
    const key = keyFor('scale-crud@example.com', 'scale');
    const app = templatesApp();

    const created = await app.request('/templates', body(key, { name: 'mine', layers: LAYERS }));
    expect(created.status).toBe(201);
    const { id } = await created.json();

    const listed = await app.request('/templates', { headers: { Authorization: `Bearer ${key}` } });
    expect(listed.status).toBe(200);
    expect((await listed.json()).templates).toHaveLength(1);

    const deleted = await app.request(`/templates/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(deleted.status).toBe(200);
  });

  it.each(['free', 'starter', 'pro'] as const)('refuses POST /render with a custom: template on %s', async (plan) => {
    const owner = createUser(`render-owner-${plan}@example.com`);
    const ownerKey = createApiKey(owner.id);
    createCustomTemplate(ownerKey.id, 'owned', { name: 'owned', layers: LAYERS });
    updatePlan(owner.id, plan);

    const res = await renderApp().request(
      '/render',
      body(ownerKey.key, { format: 'og', template: 'custom:owned', title: 'Gate me' }),
    );

    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('plan_required');
  });

  it('refuses before the template lookup, so 402 does not leak which names exist', async () => {
    const key = keyFor('free-probe@example.com', 'free');
    const res = await renderApp().request(
      '/render',
      body(key, { format: 'og', template: 'custom:does-not-exist', title: 'Gate me' }),
    );

    // 404 here would mean findCustomTemplate ran first and a free caller could
    // tell a real template name from a made-up one.
    expect(res.status).toBe(402);
  });

  it('lets a scale plan through the gate to the lookup', async () => {
    const key = keyFor('scale-render@example.com', 'scale');
    const res = await renderApp().request(
      '/render',
      body(key, { format: 'og', template: 'custom:absent', title: 'Past the gate' }),
    );

    // Past the gate, so the request fails on the missing template, not the plan.
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('not_found');
  });

  it('does not serve a cached custom render to a caller the gate would refuse', async () => {
    const payload = { format: 'og', template: 'custom:shared-name', title: 'Cache probe' };

    const scale = createUser('cache-scale@example.com');
    const scaleKey = createApiKey(scale.id);
    updatePlan(scale.id, 'scale');
    // Created through the route so the stored definition carries the schema's
    // defaults, exactly as a real Scale customer's template would.
    const stored = await templatesApp().request(
      '/templates',
      body(scaleKey.key, { name: 'shared-name', layers: LAYERS }),
    );
    expect(stored.status).toBe(201);

    const app = renderApp();
    const warm = await app.request('/render', body(scaleKey.key, payload));
    expect(warm.status).toBe(200);

    // Byte-identical body from a free plan. The image cache is keyed on the
    // request body, so before ATY-252 this was served from cache with a 200.
    const freeKey = keyFor('cache-free@example.com', 'free');
    const res = await app.request('/render', body(freeKey, payload));
    expect(res.status).toBe(402);
  });

  it('writes one rejection row per refusal, with plan and endpoint only', async () => {
    const key = keyFor('logged@example.com', 'free');
    await templatesApp().request('/templates', body(key, { name: 'probe', layers: LAYERS }));
    await templatesApp().request('/templates', { headers: { Authorization: `Bearer ${key}` } });

    const rows = getPlanGateRejections(7, 'custom_templates');
    expect(rows).toEqual(
      expect.arrayContaining([
        { feature: 'custom_templates', plan: 'free', method: 'POST', endpoint: '/templates', rejections: 1 },
        { feature: 'custom_templates', plan: 'free', method: 'GET', endpoint: '/templates', rejections: 1 },
      ]),
    );
  });

  // ATY-412: both refusal sites share planRequiredResponse(), so both must
  // offer Scale — the only plan in FEATURE_GATES.custom_templates — instead of
  // the generic pricing page. Asserted at each site rather than on the helper,
  // because ATY-252 was a gate that was correct in the map and dead at the route.
  it('offers /upgrade/scale when /templates refuses', async () => {
    const key = keyFor('upgrade-url-templates@example.com', 'free');
    const res = await templatesApp().request('/templates', body(key, { name: 'probe', layers: LAYERS }));

    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.details.requiredPlans).toEqual(['scale']);
    expect(json.details.upgradeUrl).toBe('https://og-engine.com/upgrade/scale');
  });

  it('offers /upgrade/scale when the custom: branch of /render refuses', async () => {
    const key = keyFor('upgrade-url-render@example.com', 'pro');
    const res = await renderApp().request(
      '/render',
      body(key, { format: 'og', template: 'custom:owned', title: 'Gate me' }),
    );

    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.details.requiredPlans).toEqual(['scale']);
    expect(json.details.upgradeUrl).toBe('https://og-engine.com/upgrade/scale');
  });

  it('rejects custom: on /render/from-url, which never resolved it', async () => {
    const key = keyFor('from-url@example.com', 'scale');
    const res = await renderApp().request(
      '/render/from-url',
      body(key, { url: 'https://example.com', template: 'custom:anything' }),
    );

    // 200 here would mean the renderer silently fell back to `default`.
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('invalid_request');
    expect(json.message).toContain('POST /render');
  });

  it('rejects a custom: batch item, which never resolved it either', async () => {
    const key = keyFor('batch-custom@example.com', 'scale');
    const res = await renderApp().request(
      '/render/batch',
      body(key, { items: [{ format: 'og', template: 'custom:anything', title: 'Item' }] }),
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.details.items[0].message).toContain('POST /render');
  });
});

describe('canAccessFeature', () => {
  // ATY-188: output formats are not gated. `webp` carries no FEATURE_GATES
  // entry, so it falls through to the ungated default on every plan.
  it('free plan can access webp', () => {
    expect(canAccessFeature('free', 'webp')).toBe(true);
  });

  it('free plan cannot access batch', () => {
    expect(canAccessFeature('free', 'batch')).toBe(false);
  });

  it('pro plan can access batch', () => {
    expect(canAccessFeature('pro', 'batch')).toBe(true);
  });

  it('all plans can access ungated features', () => {
    expect(canAccessFeature('free', 'nonexistent')).toBe(true);
  });
});
