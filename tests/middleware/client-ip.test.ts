import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetUnattestedWarning, resolveClientIp, UNATTESTED_KEY, UNKNOWN_KEY } from '../../src/middleware/client-ip';

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_TRUST = process.env.TRUST_FORWARDED_FOR;

/** Runs resolveClientIp() against one real request and returns its verdict. */
async function resolve(headers: Record<string, string>) {
  const app = new Hono();
  let seen: ReturnType<typeof resolveClientIp> | undefined;
  app.get('/probe', (c) => {
    seen = resolveClientIp(c);
    return c.text('ok');
  });

  await app.request('/probe', { headers });
  if (!seen) throw new Error('handler did not run');
  return seen;
}

beforeEach(() => {
  resetUnattestedWarning();
  delete process.env.TRUST_FORWARDED_FOR;
});

afterEach(() => {
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  if (ORIGINAL_TRUST === undefined) delete process.env.TRUST_FORWARDED_FOR;
  else process.env.TRUST_FORWARDED_FOR = ORIGINAL_TRUST;
  vi.restoreAllMocks();
});

describe('resolveClientIp', () => {
  it('prefers the proxy-attested header over a caller-supplied X-Forwarded-For', async () => {
    process.env.NODE_ENV = 'production';

    const resolved = await resolve({
      'fly-client-ip': '198.51.100.7',
      'x-forwarded-for': '203.0.113.1',
    });

    expect(resolved).toEqual({ key: '198.51.100.7', source: 'attested' });
  });

  it('still prefers the attested header outside production', async () => {
    process.env.NODE_ENV = 'test';

    const resolved = await resolve({
      'cf-connecting-ip': '198.51.100.8',
      'x-forwarded-for': '203.0.113.2',
    });

    expect(resolved).toEqual({ key: '198.51.100.8', source: 'attested' });
  });

  it('ignores a caller-supplied X-Forwarded-For in production', async () => {
    process.env.NODE_ENV = 'production';

    const resolved = await resolve({ 'x-forwarded-for': '203.0.113.3' });

    expect(resolved).toEqual({ key: UNATTESTED_KEY, source: 'unattested' });
  });

  it('ignores a caller-supplied X-Real-IP in production too', async () => {
    process.env.NODE_ENV = 'production';

    const resolved = await resolve({ 'x-real-ip': '203.0.113.4' });

    expect(resolved).toEqual({ key: UNATTESTED_KEY, source: 'unattested' });
  });

  it('honours X-Forwarded-For outside production so dev and tests stay per-IP', async () => {
    process.env.NODE_ENV = 'test';

    const resolved = await resolve({ 'x-forwarded-for': '203.0.113.5, 70.41.3.18' });

    expect(resolved).toEqual({ key: '203.0.113.5', source: 'forwarded' });
  });

  it('falls back to X-Real-IP outside production', async () => {
    process.env.NODE_ENV = 'test';

    const resolved = await resolve({ 'x-real-ip': '203.0.113.6' });

    expect(resolved).toEqual({ key: '203.0.113.6', source: 'forwarded' });
  });

  it('keys headerless local requests on the unknown bucket', async () => {
    process.env.NODE_ENV = 'test';

    const resolved = await resolve({});

    expect(resolved).toEqual({ key: UNKNOWN_KEY, source: 'forwarded' });
  });

  it('TRUST_FORWARDED_FOR=true re-enables forwarded headers in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.TRUST_FORWARDED_FOR = 'true';

    const resolved = await resolve({ 'x-forwarded-for': '203.0.113.7' });

    expect(resolved).toEqual({ key: '203.0.113.7', source: 'forwarded' });
  });

  it('TRUST_FORWARDED_FOR=false disables them outside production', async () => {
    process.env.NODE_ENV = 'test';
    process.env.TRUST_FORWARDED_FOR = 'false';

    const resolved = await resolve({ 'x-forwarded-for': '203.0.113.8' });

    expect(resolved).toEqual({ key: UNATTESTED_KEY, source: 'unattested' });
  });

  it('warns once, not per request, when production has no attested header', async () => {
    process.env.NODE_ENV = 'production';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await resolve({ 'x-forwarded-for': '203.0.113.9' });
    await resolve({ 'x-forwarded-for': '203.0.113.10' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('no proxy-attested client IP');
  });
});
