/**
 * Permanent redirects for renamed docs-site URLs.
 *
 * The docs site is served by this app (`serveStatic({ root: './docs-dist' })`
 * in src/index.ts), so there is no proxy in front of Hono to hold a rewrite
 * rule — `fly.toml` carries only `[http_service] internal_port`. Astro's own
 * `redirects` config emits a static meta-refresh stub, which answers HTTP 200;
 * that does not pass link equity and makes a crawler execute the refresh to
 * follow it. This middleware answers the same paths with a real 301 before the
 * static handler can serve the stub.
 *
 * Mounted above `pageViewTracking()` on purpose. The stub used to be a 200 with
 * `text/html`, so the old slug was recorded as a page view of its own and the
 * destination got a second one — one visitor, two rows. A 301 is skipped by the
 * tracker's `status !== 200` guard, so the hop now records exactly one view, on
 * the destination.
 *
 * Deliberately a map of exact paths, not a pattern engine: `how-pretext-
 * measures-text` -> `how-og-engine-measures-text` is the only slug in the blog
 * directory's whole history that has ever been renamed (ATY-325).
 */

import type { MiddlewareHandler } from 'hono';

/** Source path (no trailing slash, no query) -> absolute target path. */
export const PERMANENT_REDIRECTS: Record<string, string> = {
  // ATY-98 option 2: the text-layout deep-dive was named after a library this
  // product never depended on. Rewritten and moved under ATY-221/ATY-267.
  '/blog/how-pretext-measures-text': '/blog/how-og-engine-measures-text/',
};

/** Strip trailing slashes so `/x` and `/x/` resolve to the same entry. */
function normalise(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

export function permanentRedirects(map: Record<string, string> = PERMANENT_REDIRECTS): MiddlewareHandler {
  return async (c, next) => {
    // Only navigations get rewritten; a POST to a retired slug should keep
    // falling through to the 404 handler rather than be bounced.
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();

    const target = map[normalise(c.req.path)];
    if (!target) return next();

    // Carry the query string across. A utm-tagged inbound link to the old slug
    // would otherwise land on the destination with no source, and classify as
    // direct traffic.
    const { search } = new URL(c.req.url);
    return c.redirect(search ? `${target}${search}` : target, 301);
  };
}
