import type { Context } from 'hono';

/**
 * The client IP a security control is allowed to key on.
 *
 * This is deliberately not `clientIp()` from src/analytics/identity.ts. That one
 * is best-effort: for a visitor hash, a wrong-but-stable value costs us an
 * imprecise funnel. Here a wrong value costs us the limit itself, because
 * `X-Forwarded-For` is set by the caller. Fly's proxy *appends* the real client
 * address to whatever the caller already sent, so the first comma-separated
 * entry is attacker-chosen and rotating it yields unlimited fresh buckets.
 *
 * So the trust boundary is explicit: prefer a header our own proxy attests,
 * and in production refuse to key on a caller-attested one at all.
 */

/**
 * Headers written by the terminating proxy on every inbound request, replacing
 * any value the caller supplied. Fly sets `Fly-Client-IP`; `CF-Connecting-IP`
 * is kept for the same reason src/analytics/identity.ts carries it — it costs
 * one lookup and survives a move behind Cloudflare.
 */
const ATTESTED_IP_HEADERS = ['fly-client-ip', 'cf-connecting-ip'] as const;

/**
 * Key shared by every request that reaches production without proxy
 * attestation. One shared bucket is the fail-closed choice: it throttles a
 * little real traffic in an unexpected topology, where a caller-supplied header
 * would throttle nothing at all.
 */
export const UNATTESTED_KEY = 'unattested';

/** Key used when no address is available at all (local requests in tests). */
export const UNKNOWN_KEY = 'unknown';

export type ClientIpSource =
  /** From a proxy header the caller cannot set through that proxy. */
  | 'attested'
  /** From `X-Forwarded-For`/`X-Real-IP`, trusted only outside production. */
  | 'forwarded'
  /** Nothing trustworthy was available; callers share one bucket. */
  | 'unattested';

export interface ClientIpResolution {
  /** The value to key on. Never caller-controlled when source is `attested`. */
  key: string;
  source: ClientIpSource;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Whether `X-Forwarded-For`/`X-Real-IP` may be keyed on.
 *
 * Default: yes outside production (local dev and the test suite set the header
 * explicitly and expect per-IP isolation), no in production. `TRUST_FORWARDED_FOR`
 * overrides in both directions so a different topology — a reverse proxy we do
 * trust, or a Fly outage where we want to tighten further — is one env var, not
 * a deploy of new code.
 */
function trustsForwardedHeaders(): boolean {
  const raw = process.env.TRUST_FORWARDED_FOR?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return !isProduction();
}

let warnedUnattested = false;

/**
 * Resolves the address to key rate limiting on, and says where it came from.
 *
 * Order of preference:
 *  1. A proxy-attested header (`Fly-Client-IP`, `CF-Connecting-IP`).
 *  2. `X-Forwarded-For` / `X-Real-IP`, only when forwarded headers are trusted.
 *  3. A single shared key, so an unattested caller cannot mint buckets.
 *
 * Deliberately side-effect free, so a diagnostic reader — `/health` echoes this
 * verdict — cannot consume the one-shot warning that `rateLimitKey()` owns.
 */
export function resolveClientIp(c: Context): ClientIpResolution {
  for (const header of ATTESTED_IP_HEADERS) {
    const value = c.req.header(header)?.trim();
    if (value) return { key: value, source: 'attested' };
  }

  if (trustsForwardedHeaders()) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return { key: forwarded, source: 'forwarded' };
    const real = c.req.header('x-real-ip')?.trim();
    if (real) return { key: real, source: 'forwarded' };
    return { key: UNKNOWN_KEY, source: 'forwarded' };
  }

  return { key: UNATTESTED_KEY, source: 'unattested' };
}

/**
 * The bucket key for `rateLimit()`.
 *
 * Owns the unattested warning, rather than `resolveClientIp()`, because only a
 * request that actually consumed a bucket is evidence of the condition. A
 * `/health` read resolves the same verdict without burning the one shot.
 */
export function rateLimitKey(c: Context): string {
  const { key, source } = resolveClientIp(c);

  // Loud once, not per request: in production this means Fly stopped attesting
  // and everyone is now sharing one bucket, which is worth noticing early.
  if (source === 'unattested' && !warnedUnattested) {
    warnedUnattested = true;
    console.warn(
      '[rate-limit] no proxy-attested client IP on a production request — ' +
        `every unattested caller now shares the "${UNATTESTED_KEY}" bucket. ` +
        'Expected Fly-Client-IP to be set by the Fly proxy.',
    );
  }

  return key;
}

/** Test-only: lets a suite assert the warning fires exactly once. */
export function resetUnattestedWarning(): void {
  warnedUnattested = false;
}
