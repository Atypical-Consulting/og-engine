import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetUnattestedWarning } from '../../src/middleware/client-ip';
import { rateLimit } from '../../src/middleware/rate-limit';

describe('rateLimit middleware', () => {
  it('allows requests within the limit', async () => {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 60_000, max: 5 }));
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test');
    expect(res.status).toBe(200);
    expect(res.headers.get('X-RateLimit-Limit')).toBe('5');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('4');
  });

  it('returns 429 when limit is exceeded', async () => {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 60_000, max: 2 }));
    app.get('/test', (c) => c.text('ok'));

    await app.request('/test');
    await app.request('/test');
    const res = await app.request('/test');

    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe('rate_limit_exceeded');
  });

  it('sets rate limit headers', async () => {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 60_000, max: 10 }));
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test');
    expect(res.headers.get('X-RateLimit-Limit')).toBe('10');
    expect(res.headers.get('X-RateLimit-Reset')).toBeTruthy();
  });
});

/**
 * ATY-132. The limiter used to key on `X-Forwarded-For`, which the caller sets
 * — Fly's proxy appends the real address rather than replacing the header, so
 * the first entry was attacker-chosen and rotating it minted a fresh bucket per
 * request. These are the assertions that fail if that ever comes back.
 *
 * The middleware store is module-level, so each test below keys on a bucket no
 * other test in this file touches.
 */
describe('rateLimit bucket key', () => {
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

  afterEach(() => {
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
    resetUnattestedWarning();
    vi.restoreAllMocks();
  });

  function appWith(max: number) {
    const app = new Hono();
    app.use('*', rateLimit({ windowMs: 3_600_000, max }));
    app.get('/test', (c) => c.text('ok'));
    return app;
  }

  it('does not mint a new bucket per spoofed X-Forwarded-For in production', async () => {
    process.env.NODE_ENV = 'production';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = appWith(20);

    // 20 requests, 20 different forged addresses, one real unattested client.
    for (let i = 1; i <= 20; i++) {
      const res = await app.request('/test', { headers: { 'x-forwarded-for': `198.51.100.${i}` } });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-RateLimit-Remaining')).toBe(String(20 - i));
    }

    const blocked = await app.request('/test', { headers: { 'x-forwarded-for': '198.51.100.21' } });
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).error).toBe('rate_limit_exceeded');
  });

  it('isolates per IP when the proxy attests it', async () => {
    process.env.NODE_ENV = 'production';
    const app = appWith(2);

    const first = await app.request('/test', { headers: { 'fly-client-ip': '192.0.2.40' } });
    expect(first.headers.get('X-RateLimit-Remaining')).toBe('1');

    // A different attested address is a genuinely different caller.
    const other = await app.request('/test', { headers: { 'fly-client-ip': '192.0.2.41' } });
    expect(other.status).toBe(200);
    expect(other.headers.get('X-RateLimit-Remaining')).toBe('1');
  });

  it('a caller-supplied X-Forwarded-For cannot escape an attested bucket', async () => {
    process.env.NODE_ENV = 'production';
    const app = appWith(1);

    const first = await app.request('/test', { headers: { 'fly-client-ip': '192.0.2.50' } });
    expect(first.status).toBe(200);

    const spoofed = await app.request('/test', {
      headers: { 'fly-client-ip': '192.0.2.50', 'x-forwarded-for': '203.0.113.99' },
    });
    expect(spoofed.status).toBe(429);
  });

  it('keeps per-IP forwarded buckets outside production so local dev stays usable', async () => {
    process.env.NODE_ENV = 'test';
    const app = appWith(1);

    const first = await app.request('/test', { headers: { 'x-forwarded-for': '192.0.2.60' } });
    expect(first.status).toBe(200);

    const second = await app.request('/test', { headers: { 'x-forwarded-for': '192.0.2.61' } });
    expect(second.status).toBe(200);
  });
});
