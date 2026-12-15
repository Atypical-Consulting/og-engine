import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { templatesRoute } from '../../src/api/templates';
import { closeDb, createApiKey, createUser, updatePlan } from '../../src/db';

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

/**
 * Mounted exactly as src/index.ts does: no path-level middleware. Both
 * authMiddleware() and planGate('custom_templates') live on the handlers inside
 * templatesRoute, in that order (ATY-252).
 */
function createApp() {
  const app = new Hono();
  app.route('/', templatesRoute);
  return app;
}

/**
 * These routes are Scale-only, so every CRUD case here needs a Scale key. The
 * refusal side of the gate is covered in tests/middleware/auth.test.ts.
 */
function scaleKey(email: string): string {
  const user = createUser(email);
  const record = createApiKey(user.id);
  updatePlan(user.id, 'scale');
  return record.key;
}

describe('POST /templates', () => {
  it('creates a custom template', async () => {
    const key = scaleKey('tmpl@example.com');
    const app = createApp();

    const res = await app.request('/templates', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        name: 'my-card',
        layers: [
          { type: 'fill', color: '#000000' },
          { type: 'text', content: '{{title}}', fontSize: 48, x: 64, y: 100, width: 1072 },
        ],
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.name).toBe('my-card');
    expect(body.layerCount).toBe(2);
  });

  it('updates existing template on duplicate name', async () => {
    const key = scaleKey('tmpl2@example.com');
    const app = createApp();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };

    await app.request('/templates', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'dup', layers: [{ type: 'fill', color: '#000' }] }),
    });

    const res = await app.request('/templates', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'dup',
        layers: [
          { type: 'fill', color: '#fff' },
          { type: 'fill', color: '#000' },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.layerCount).toBe(2);
    expect(body.message).toBe('Template updated.');
  });

  it('returns 401 without auth', async () => {
    const app = createApp();
    const res = await app.request('/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x', layers: [{ type: 'fill', color: '#000' }] }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 400 for invalid layer type', async () => {
    const key = scaleKey('bad@example.com');
    const app = createApp();

    const res = await app.request('/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ name: 'bad', layers: [{ type: 'invalid' }] }),
    });
    expect(res.status).toBe(400);
  });
});

describe('GET /templates', () => {
  it('lists created templates', async () => {
    const key = scaleKey('list@example.com');
    const app = createApp();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };

    await app.request('/templates', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'a', layers: [{ type: 'fill', color: '#000' }] }),
    });
    await app.request('/templates', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'b', layers: [{ type: 'fill', color: '#fff' }] }),
    });

    const res = await app.request('/templates', { headers });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.templates).toHaveLength(2);
  });
});
