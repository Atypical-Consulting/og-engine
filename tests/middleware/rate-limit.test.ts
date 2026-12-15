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

/**
 * ATY-406. #114 (namespace prefix) and #173 (attested key) rewrite the same key
 * computation, and each PR's own suite passes on the other's regression:
 *
 *  - Drop the namespace while keying on the attested address and #173's tests
 *    still pass — they assert bucket isolation within a single limiter.
 *  - Drop the attestation while keying with the namespace and #114's tests
 *    still pass — they assert namespace isolation on the old forwarded key.
 *
 * This asserts both halves at once, in the production configuration, on the
 * real mount shape from src/index.ts. It fails if either half regresses:
 * dropping the namespace makes the /validate read 98 instead of 99 and carries
 * the hour-long reset; dropping the attestation gives the forged
 * X-Forwarded-For its own fresh auth bucket reading 19 instead of 18; and
 * collapsing the key to a constant (the `unattested` fail-closed path reaching
 * attested traffic) makes the second caller read 18 instead of 19.
 */
describe('attested key and namespace prefix together (ATY-406)', () => {
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

  afterEach(() => {
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
    resetUnattestedWarning();
  });

  // Same namespaces, windows and maxima as the real mounts in src/index.ts.
  function mountedApp() {
    const app = new Hono();
    app.use('/validate', rateLimit({ windowMs: 60_000, max: 100, namespace: 'public' }));
    app.use('/auth/register', rateLimit({ windowMs: 3_600_000, max: 20, namespace: 'auth' }));
    app.all('/validate', (c) => c.text('ok'));
    app.all('/auth/register', (c) => c.text('ok'));

    return (path: string, headers: Record<string, string>) => app.request(path, { headers });
  }

  it('keys the signup cap on the attested address and keeps /validate out of its window', async () => {
    process.env.NODE_ENV = 'production';
    const call = mountedApp();
    const attested = { 'fly-client-ip': '192.0.2.70' };

    const authFirst = await call('/auth/register', attested);
    expect(authFirst.headers.get('X-RateLimit-Limit')).toBe('20');
    expect(authFirst.headers.get('X-RateLimit-Remaining')).toBe('19');
    const authReset = Number(authFirst.headers.get('X-RateLimit-Reset'));
    expect(authReset * 1000 - Date.now()).toBeGreaterThan(3_000_000);

    // Namespace half — a free /validate call from the same real caller neither
    // decrements the signup budget nor re-windows it down to 60 seconds.
    const validate = await call('/validate', attested);
    expect(validate.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(validate.headers.get('X-RateLimit-Remaining')).toBe('99');
    expect(Number(validate.headers.get('X-RateLimit-Reset')) * 1000 - Date.now()).toBeLessThan(61_000);

    // Attested half — a forged X-Forwarded-For next to the attested header does
    // not mint a second signup bucket; the counter continues and the hour-long
    // window is the same window, not a new one.
    const authSpoofed = await call('/auth/register', { ...attested, 'x-forwarded-for': '203.0.113.70' });
    expect(authSpoofed.headers.get('X-RateLimit-Remaining')).toBe('18');
    expect(Number(authSpoofed.headers.get('X-RateLimit-Reset'))).toBe(authReset);

    // ...and the key is still the caller's own address, not one shared bucket:
    // a genuinely different attested caller gets their own signup budget.
    const otherCaller = await call('/auth/register', { 'fly-client-ip': '192.0.2.71' });
    expect(otherCaller.headers.get('X-RateLimit-Remaining')).toBe('19');
  });

  it('an exhausted signup cap does not spend the attested caller’s render budget', async () => {
    process.env.NODE_ENV = 'production';
    const call = mountedApp();
    const attested = { 'fly-client-ip': '192.0.2.72' };

    for (let i = 0; i < 20; i++) await call('/auth/register', attested);
    expect((await call('/auth/register', attested)).status).toBe(429);

    const validate = await call('/validate', attested);
    expect(validate.status).toBe(200);
    expect(validate.headers.get('X-RateLimit-Remaining')).toBe('99');
  });
});
