import type { Context, Next } from 'hono';
import { rateLimitKey } from './client-ip';

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const store = new Map<string, RateLimitEntry>();

// Clean up expired entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store) {
    if (entry.resetAt <= now) store.delete(key);
  }
}, 60_000);

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  /**
   * Bucket namespace. Counters and windows are shared by every limiter using
   * the same namespace, and isolated between namespaces. Limiters that enforce
   * one shared budget (the public render/validate quota) pass the same value on
   * purpose; limiters with a different window or max MUST NOT share one, or the
   * first request to arrive decides the window for all of them.
   *
   * Defaults to a per-instance id, so an un-namespaced limiter is isolated.
   */
  namespace: string;
}

let instanceSeq = 0;

export function rateLimit(opts?: Partial<RateLimitOptions>) {
  const windowMs = opts?.windowMs ?? Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000);
  const max = opts?.max ?? Number(process.env.RATE_LIMIT_MAX ?? 100);
  const namespace = opts?.namespace ?? `limiter-${++instanceSeq}`;

  return async (c: Context, next: Next) => {
    // Proxy-attested where we can get it. Keying on a caller-supplied header
    // lets one client mint a fresh bucket per request — see ./client-ip.ts.
    const ip = rateLimitKey(c);

    const now = Date.now();
    const key = `${namespace}|${ip}`;
    let entry = store.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      store.set(key, entry);
    }

    entry.count++;

    c.header('X-RateLimit-Limit', String(max));
    c.header('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));
    c.header('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > max) {
      return c.json(
        {
          error: 'rate_limit_exceeded',
          message: `Too many requests. Limit: ${max} per ${windowMs / 1000}s.`,
          retryAfterMs: entry.resetAt - now,
          docs: 'https://og-engine.com/api-reference/errors#rate_limit_exceeded',
        },
        429,
      );
    }

    await next();
  };
}
