import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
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

  // ATY-220: the store used to be keyed by IP alone, so every mounted limiter
  // shared one counter *and* one window. A single free /validate call created a
  // 60s bucket and the /auth/* cap of 20 then applied to that minute instead of
  // its configured hour — 20 signup attempts per minute, ~60x the intended cap.
  describe('bucket isolation between mounted limiters (ATY-220)', () => {
    // Distinct IP per test: the store is module-level and persists across tests.
    const build = (ip: string) => {
      const app = new Hono();
      app.use('/validate', rateLimit({ windowMs: 60_000, max: 100, namespace: 'public' }));
      app.use('/auth/register', rateLimit({ windowMs: 3_600_000, max: 20, namespace: 'auth' }));
      app.all('/validate', (c) => c.text('ok'));
      app.all('/auth/register', (c) => c.text('ok'));

      return (path: string) => app.request(path, { headers: { 'x-forwarded-for': ip } });
    };

    it('a /validate request does not decrement or re-window the /auth/* counter', async () => {
      const call = build('203.0.113.10');

      const authFirst = await call('/auth/register');
      expect(authFirst.headers.get('X-RateLimit-Limit')).toBe('20');
      expect(authFirst.headers.get('X-RateLimit-Remaining')).toBe('19');
      const authReset = Number(authFirst.headers.get('X-RateLimit-Reset'));

      await call('/validate');
      await call('/validate');
      await call('/validate');

      const authAfter = await call('/auth/register');
      // Counter continues from auth's own count of 1, unaffected by the three
      // intervening /validate calls. Pre-fix this reported 15.
      expect(authAfter.headers.get('X-RateLimit-Remaining')).toBe('18');
      // Window is still the configured hour, not /validate's 60 seconds.
      expect(Number(authAfter.headers.get('X-RateLimit-Reset'))).toBe(authReset);
      expect(authReset * 1000 - Date.now()).toBeGreaterThan(3_000_000);
    });

    it('an /auth/* request does not decrement or re-window the /validate counter', async () => {
      const call = build('203.0.113.11');

      const validateFirst = await call('/validate');
      expect(validateFirst.headers.get('X-RateLimit-Limit')).toBe('100');
      expect(validateFirst.headers.get('X-RateLimit-Remaining')).toBe('99');
      const validateReset = Number(validateFirst.headers.get('X-RateLimit-Reset'));

      await call('/auth/register');

      const validateAfter = await call('/validate');
      expect(validateAfter.headers.get('X-RateLimit-Remaining')).toBe('98');
      // Window stays a minute; pre-fix an /auth/* call pushed this ~an hour out.
      expect(Number(validateAfter.headers.get('X-RateLimit-Reset'))).toBe(validateReset);
      expect(validateReset * 1000 - Date.now()).toBeLessThan(61_000);
    });

    it('exhausting the /auth/* cap does not lock out /validate', async () => {
      const call = build('203.0.113.12');

      for (let i = 0; i < 20; i++) await call('/auth/register');
      expect((await call('/auth/register')).status).toBe(429);

      const validate = await call('/validate');
      expect(validate.status).toBe(200);
      expect(validate.headers.get('X-RateLimit-Remaining')).toBe('99');
    });
  });
});
