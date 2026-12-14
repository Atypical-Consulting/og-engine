import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearRateLimits, rateLimit } from '../../src/middleware/rate-limit';

beforeEach(() => {
  clearRateLimits();
});

describe('rateLimit middleware', () => {
  it('allows requests within the limit', async () => {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 60_000, max: 5, routeKey: 'within' }));
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test');
    expect(res.status).toBe(200);
    expect(res.headers.get('X-RateLimit-Limit')).toBe('5');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('4');
  });

  it('returns 429 when limit is exceeded', async () => {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 60_000, max: 2, routeKey: 'exceeded' }));
    app.get('/test', (c) => c.text('ok'));

    await app.request('/test');
    await app.request('/test');
    const res = await app.request('/test');

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    const body = await res.json();
    expect(body.error).toBe('rate_limit_exceeded');
  });

  it('sets rate limit headers', async () => {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 60_000, max: 10, routeKey: 'headers' }));
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test');
    expect(res.headers.get('X-RateLimit-Limit')).toBe('10');
    expect(res.headers.get('X-RateLimit-Reset')).toBeTruthy();
  });

  it('keeps a tight route from starving a loose one on the same IP', async () => {
    // This is the defect per-route keying fixes: /auth/register at 20/hour and
    // /render at 100/min used to share one counter per IP, so exhausting the
    // tight limit took the loose one down with it.
    const app = new Hono();
    app.use('/tight', rateLimit({ windowMs: 3_600_000, max: 2, routeKey: 'tight' }));
    app.use('/loose', rateLimit({ windowMs: 60_000, max: 100, routeKey: 'loose' }));
    app.get('/tight', (c) => c.text('ok'));
    app.get('/loose', (c) => c.text('ok'));

    await app.request('/tight');
    await app.request('/tight');
    expect((await app.request('/tight')).status).toBe(429);

    const loose = await app.request('/loose');
    expect(loose.status).toBe(200);
    expect(loose.headers.get('X-RateLimit-Remaining')).toBe('99');
  });

  it('shares one counter when two paths pass the same route key', async () => {
    const app = new Hono();
    app.use('/a', rateLimit({ windowMs: 60_000, max: 2, routeKey: 'shared' }));
    app.use('/b', rateLimit({ windowMs: 60_000, max: 2, routeKey: 'shared' }));
    app.get('/a', (c) => c.text('ok'));
    app.get('/b', (c) => c.text('ok'));

    expect((await app.request('/a')).status).toBe(200);
    expect((await app.request('/b')).status).toBe(200);
    expect((await app.request('/b')).status).toBe(429);
  });

  it('counts per IP within a route key', async () => {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 60_000, max: 1, routeKey: 'per-ip' }));
    app.get('/test', (c) => c.text('ok'));

    await app.request('/test', { headers: { 'x-forwarded-for': '203.0.113.1' } });
    expect((await app.request('/test', { headers: { 'x-forwarded-for': '203.0.113.1' } })).status).toBe(429);
    expect((await app.request('/test', { headers: { 'x-forwarded-for': '203.0.113.2' } })).status).toBe(200);
  });

  it('hands the 429 to onLimit when the caller renders its own', async () => {
    const app = new Hono();
    app.use(
      '*',
      rateLimit({
        windowMs: 60_000,
        max: 1,
        routeKey: 'custom',
        onLimit: (c, info) => c.html(`<p>${info.max} per ${info.windowMs / 1000}s</p>`, 429),
      }),
    );
    app.get('/test', (c) => c.text('ok'));

    await app.request('/test');
    const res = await app.request('/test');

    expect(res.status).toBe(429);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(await res.text()).toBe('<p>1 per 60s</p>');
  });
});
