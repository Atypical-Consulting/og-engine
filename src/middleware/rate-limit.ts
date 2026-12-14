import type { Context, Next } from 'hono';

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

/** Drops every counter. Tests only — a window is otherwise only cleared by time. */
export function clearRateLimits(): void {
  store.clear();
}

/** What a caller needs in order to tell a client when its window reopens. */
export interface RateLimitInfo {
  /** Requests allowed per window. */
  max: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Epoch ms at which the current window resets. */
  resetAt: number;
  /** Milliseconds until `resetAt`. */
  retryAfterMs: number;
}

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  /**
   * Bucket namespace. Counters are keyed on `${routeKey}:${ip}`, so two call
   * sites share a counter only when they pass the same key.
   *
   * Before this existed, every `rateLimit()` registration on one app shared a
   * single per-IP counter: `/render` at 100/min and `/auth/register` at 20/hour
   * fought over the same number, so 20 registrations locked an IP out of
   * rendering for the rest of the minute, and 100 renders locked it out of
   * registering for the hour.
   *
   * Pass the *same* key deliberately when several paths should share one
   * allowance — the render family does, because it is one expensive resource
   * behind several URLs.
   */
  routeKey: string;
  /**
   * Renders the 429. Defaults to the JSON error body, which is what an API
   * client wants. HTML entry points (the `/signup` form) pass their own so a
   * throttled developer gets the page back with an honest error rather than a
   * JSON blob rendered as text.
   */
  onLimit: (c: Context, info: RateLimitInfo) => Response | Promise<Response>;
}

function jsonLimitResponse(c: Context, info: RateLimitInfo): Response {
  return c.json(
    {
      error: 'rate_limit_exceeded',
      message: `Too many requests. Limit: ${info.max} per ${info.windowMs / 1000}s.`,
      retryAfterMs: info.retryAfterMs,
      docs: 'https://og-engine.com/api-reference/errors#rate_limit_exceeded',
    },
    429,
  );
}

export function rateLimit(opts?: Partial<RateLimitOptions>) {
  const windowMs = opts?.windowMs ?? Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000);
  const max = opts?.max ?? Number(process.env.RATE_LIMIT_MAX ?? 100);
  const routeKey = opts?.routeKey ?? 'default';
  const onLimit = opts?.onLimit ?? jsonLimitResponse;

  return async (c: Context, next: Next) => {
    const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? c.req.header('x-real-ip') ?? 'unknown';

    const now = Date.now();
    const key = `${routeKey}:${ip}`;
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
      const retryAfterMs = entry.resetAt - now;
      c.header('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      return onLimit(c, { max, windowMs, resetAt: entry.resetAt, retryAfterMs });
    }

    await next();
  };
}
