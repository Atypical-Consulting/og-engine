/**
 * Records one row per docs page view.
 *
 * Mounted immediately before the static docs handler in src/index.ts, so it
 * only ever sees requests that no API route claimed. It then records only
 * successful HTML GETs — assets, API JSON and 404s are skipped.
 *
 * Set ANALYTICS_ENABLED=false to turn the whole thing off without a deploy of
 * new code. The flag no longer stops at this middleware — read analyticsEnabled()
 * below before you set it.
 */

import type { MiddlewareHandler } from 'hono';
import {
  classifySource,
  identifyVisitor,
  isAutomatedClient,
  isPrefetch,
  normalisePath,
  referrerHost,
} from '../analytics/identity';
import { getDailySalt, purgeOldAnalytics, recordPageView } from '../db/analytics';

/**
 * The single privacy switch for everything that hashes a visitor's IP.
 *
 * It used to govern page-view tracking alone, and this module's header used to
 * promise that nothing else in the request path depended on it. That stopped
 * being true with ATY-497: `GET /upgrade/:plan` honours it too, because that
 * route also hashes the client IP through `identifyVisitor()` and someone
 * switching analytics off is switching *that* off, not a subset of it.
 *
 * **Know the new blast radius before you set it.** `ANALYTICS_ENABLED=false` now
 * also switches off the upgrade-click counter, i.e. the free→paid measurement —
 * the funnel's only read on the step that produces MRR. The route keeps selling
 * either way; it just stops being measurable. Nothing else is affected: no
 * entitlement, no redirect target and no checkout behaviour reads this flag.
 */
export function analyticsEnabled(): boolean {
  return process.env.ANALYTICS_ENABLED !== 'false';
}

let purgedThisProcess = false;

export function pageViewTracking(): MiddlewareHandler {
  return async (c, next) => {
    await next();

    if (!analyticsEnabled()) return;
    if (c.req.method !== 'GET') return;
    if (c.res.status !== 200) return;
    if (!(c.res.headers.get('Content-Type') ?? '').includes('text/html')) return;
    if (isPrefetch(c)) return;
    if (isAutomatedClient(c.req.header('User-Agent'))) return;

    try {
      if (!purgedThisProcess) {
        purgedThisProcess = true;
        purgeOldAnalytics();
      }

      const salt = getDailySalt();
      const { visitorHash, networkHash } = identifyVisitor(c, salt);
      const url = new URL(c.req.url);
      const refHost = referrerHost(c.req.header('Referer') ?? c.req.header('Referrer'));
      const utmSource = url.searchParams.get('utm_source');

      recordPageView({
        path: normalisePath(url.pathname),
        visitorHash,
        networkHash,
        source: classifySource({ referrerHost: refHost, utmSource, selfHost: url.hostname.replace(/^www\./, '') }),
        referrerHost: refHost,
        utmSource,
        utmMedium: url.searchParams.get('utm_medium'),
        utmCampaign: url.searchParams.get('utm_campaign'),
      });
    } catch (err) {
      // Analytics must never take the docs site down.
      console.error('[analytics] failed to record page view:', err);
    }
  };
}
