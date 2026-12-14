import type { Context, Next } from 'hono';
import {
  type ApiKeyRecord,
  findApiKeyByKey,
  findUserById,
  incrementUsage,
  logRender,
  type Plan,
  type UserRecord,
} from '../db';

// Plan feature access per DECISIONS.md
// Output formats are never gated: png, webp and pdf all cost one render on every
// plan, including Free (ATY-188). Do not add `webp` back without a ruling.
const FEATURE_GATES: Record<string, Plan[]> = {
  batch: ['pro', 'scale'],
  cdn: ['pro', 'scale'],
  custom_templates: ['scale'],
};

export function canAccessFeature(plan: Plan, feature: string): boolean {
  const allowed = FEATURE_GATES[feature];
  if (!allowed) return true; // no gate = everyone
  return allowed.includes(plan);
}

/**
 * Required auth middleware — rejects unauthenticated requests.
 *
 * Authentication only. It resolves the API key and user into the context and
 * stops there; it deliberately does NOT enforce quota (ATY-298). Quota is a
 * separate, opt-in gate — see `quotaGate()` — because this middleware also
 * guards reads that consume nothing (`GET /usage`, `GET /billing/portal`,
 * template and trigger CRUD). When the quota check lived here, every route
 * mounted with `authMiddleware()` silently inherited a 429 it did not want,
 * and the one endpoint that reports your quota became unreadable at quota.
 *
 * Any route that consumes renders MUST compose `quotaGate()` after this.
 */
export function authMiddleware() {
  return async (c: Context, next: Next) => {
    const auth = c.req.header('Authorization');
    if (!auth?.startsWith('Bearer ')) {
      return c.json(
        {
          error: 'unauthorized',
          message: 'Missing or malformed API key. Use: Authorization: Bearer oge_sk_...',
          docs: 'https://og-engine.com/api-reference/errors#unauthorized',
        },
        401,
      );
    }

    const key = auth.slice(7);
    const record = findApiKeyByKey(key);

    if (!record?.active) {
      return c.json(
        {
          error: 'unauthorized',
          message: 'Invalid or deactivated API key.',
          docs: 'https://og-engine.com/api-reference/errors#unauthorized',
        },
        401,
      );
    }

    const user = record.user_id ? findUserById(record.user_id) : null;

    c.set('apiKey', record);
    if (user) c.set('user', user);
    await next();
  };
}

/**
 * Quota gate — returns 429 when the user has no monthly renders left.
 *
 * Mount this ONLY on endpoints that consume renders, and always after
 * `authMiddleware()` (it reads the `user` this sets in context). Endpoints that
 * merely read or configure must not carry it: `GET /usage` is the only way to
 * read your remaining quota, so gating it made the number unreadable at exactly
 * the moment it matters, and `GET /billing/portal` is the upgrade path itself
 * (ATY-298).
 *
 * No user in context = no gate. That matches `authMiddleware()`, which admits a
 * valid key whose `user_id` does not resolve, and keeps this middleware a pure
 * add-on rather than a second authentication check.
 *
 * Known limitation (ATY-247): this is an "any room left?" check, not a
 * "room for N renders?" check. It cannot be, because the request body is not
 * parsed here and a batch's billable count is only known once the renders
 * settle. A user at 49,999/50,000 sending a 50-item batch is therefore
 * admitted and metered to 50,049 — the period can overshoot its limit by at
 * most batch_max - 1 = 49 renders, once, and the next request is rejected.
 * A pre-flight reservation would close that; see ATY-250.
 */
export function quotaGate() {
  return async (c: Context, next: Next) => {
    const user = c.get('user' as never) as UserRecord | undefined;

    if (user && user.calls_used >= user.calls_limit) {
      return c.json(
        {
          error: 'quota_exceeded',
          message: 'Monthly render quota exceeded. Upgrade your plan or wait for reset.',
          details: {
            limit: user.calls_limit,
            used: user.calls_used,
            plan: user.plan,
            periodStart: user.period_start,
            upgradeUrl: 'https://og-engine.com/pricing',
          },
          docs: 'https://og-engine.com/api-reference/errors#quota_exceeded',
        },
        429,
      );
    }

    await next();
  };
}

/**
 * Optional auth middleware — validates key if present, but allows unauthenticated.
 * Per DECISIONS.md Decision 3: /validate accepts auth optionally, never metered.
 */
export function optionalAuthMiddleware() {
  return async (c: Context, next: Next) => {
    const auth = c.req.header('Authorization');
    if (auth?.startsWith('Bearer ')) {
      const key = auth.slice(7);
      const record = findApiKeyByKey(key);
      if (record?.active) {
        c.set('apiKey', record);
        const user = record.user_id ? findUserById(record.user_id) : null;
        if (user) c.set('user', user);
      } else if (record) {
        return c.json(
          {
            error: 'unauthorized',
            message: 'Invalid or deactivated API key.',
            docs: 'https://og-engine.com/api-reference/errors#unauthorized',
          },
          401,
        );
      }
      // If key not found, proceed without auth (per Decision 3)
    }
    await next();
  };
}

/**
 * Plan gate middleware — returns 402 if the user's plan doesn't include a feature.
 * Per DECISIONS.md Decision 8: use 402 Payment Required.
 */
export function planGate(feature: string) {
  return async (c: Context, next: Next) => {
    const user = c.get('user' as never) as UserRecord | undefined;
    if (user && !canAccessFeature(user.plan as Plan, feature)) {
      return c.json(
        {
          error: 'plan_required',
          message: `This feature requires a higher plan. Your plan: ${user.plan}.`,
          details: {
            feature,
            currentPlan: user.plan,
            requiredPlans: FEATURE_GATES[feature],
            upgradeUrl: 'https://og-engine.com/pricing',
          },
          docs: 'https://og-engine.com/api-reference/errors#plan_required',
        },
        402,
      );
    }
    await next();
  };
}

/**
 * How many renders this response owes the meter.
 *
 * We sell renders, not requests (PLAN_LIMITS in src/db/index.ts, pricing.mdx),
 * so a /render/batch response that delivered 10 images costs 10 (ATY-247). The
 * count comes from X-Batch-Count, which src/api/batch.ts sets to the number of
 * *fulfilled* items — billing and the response header therefore come from one
 * source, and a failed item is never billed. Single-render endpoints set no
 * such header and cost 1.
 *
 * A present-but-unparseable header falls back to 1: under-metering is the bug
 * this function exists to fix, so the fallback must not be 0.
 */
function billableRenders(c: Context): number {
  const header = c.res.headers.get('X-Batch-Count');
  if (header === null) return 1;
  const count = Number.parseInt(header, 10);
  return Number.isInteger(count) && count >= 0 ? count : 1;
}

/**
 * Usage tracking middleware — increments counter and logs usage after response.
 * Applied AFTER auth, only on metered endpoints (/render, /render/batch).
 *
 * The quota counter and render_history deliberately count different things:
 * calls_used counts renders delivered, render_history gets one row per API
 * request (it stores that request's payload). For a batch user the two diverge
 * by design — /usage reports `quota.used` from the former and `usage.total`
 * from the latter.
 */
export function usageTracking(endpoint: string) {
  return async (c: Context, next: Next) => {
    const record = c.get('apiKey' as never) as ApiKeyRecord | undefined;
    const user = c.get('user' as never) as UserRecord | undefined;

    await next();

    // Only track on successful responses
    if (record && user && c.res.status >= 200 && c.res.status < 300) {
      incrementUsage(user.id, billableRenders(c));
      const renderTimeMs = c.res.headers.get('X-Render-Time-Ms');
      let requestPayload: object = {};
      try {
        const cloned = c.req.raw.clone();
        const text = await cloned.text();
        if (text) requestPayload = JSON.parse(text) as object;
      } catch {
        // ignore parse errors — payload stays {}
      }
      const format = (requestPayload as Record<string, unknown>).format as string | undefined;
      const template = (requestPayload as Record<string, unknown>).template as string | undefined;
      logRender({
        userId: user.id,
        apiKeyId: record.id,
        endpoint,
        requestPayload,
        format: format ?? 'og',
        template,
        renderTimeMs: renderTimeMs ? parseFloat(renderTimeMs) : undefined,
      });
    }
  };
}
