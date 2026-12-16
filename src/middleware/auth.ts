import type { Context, Next } from 'hono';
import { planRank } from '../billing/prices';
import {
  type ApiKeyRecord,
  findApiKeyByKey,
  findUserById,
  incrementUsage,
  logRender,
  type Plan,
  type UserRecord,
} from '../db';
import { recordPlanGateRejection } from '../db/analytics';
import { ensureCurrentFreePeriod } from '../db/quota';
import { isUpgradePlan } from '../utils/checkout-link';
import { getRenderAudit, UNATTRIBUTED_FORMAT } from './render-audit';

// Plan feature access per DECISIONS.md
// Output formats are never gated: png, webp and pdf all cost one render on every
// plan, including Free (ATY-188). Do not add `webp` back without a ruling.
// The `cdn` gate was removed as unimplemented (ATY-367): no route called
// planGate('cdn'), nothing emitted Cache-Control/ETag, and there is no CDN in
// front of the API. Response caching is the in-process LRU in
// src/engine/image-cache.ts, which runs on every plan.
const FEATURE_GATES: Record<string, Plan[]> = {
  batch: ['pro', 'scale'],
  custom_templates: ['scale'],
};

export function canAccessFeature(plan: Plan, feature: string): boolean {
  const allowed = FEATURE_GATES[feature];
  if (!allowed) return true; // no gate = everyone
  return allowed.includes(plan);
}

/**
 * Where a refused caller should be sent to fix the refusal (ATY-412).
 *
 * `/pricing` is the wrong destination for a 402. The caller has already decided
 * they want the feature — they just built against it — and the only thing they
 * still need is the tier that unlocks it. So this resolves the *cheapest* plan
 * in that feature's gate and points at `GET /upgrade/:plan` (src/api/upgrade.ts),
 * the one hop that carries `oge_session` into Stripe.
 *
 * Ordering comes from `planRank`, the same ascending order billing uses to tell
 * an upgrade from a downgrade, so there is one plan order in the codebase and
 * not two. The tier is *derived* from FEATURE_GATES and never hard-coded:
 * widening a gate moves this link down with it, so a re-gated feature cannot go
 * on pointing refused buyers at a tier they no longer need.
 *
 * Falls back to `/pricing` for an unknown or empty gate, or one whose cheapest
 * plan is not self-serve. That is also where `/upgrade/:plan` lands a plan with
 * no Payment Link configured, which is `scale` today — so shipping this ahead of
 * `STRIPE_PAYMENT_LINK_SCALE` changes nothing for a buyer, and starts working
 * the moment that value is set.
 */
function upgradeUrlForFeature(feature: string): string {
  const cheapest = [...(FEATURE_GATES[feature] ?? [])].sort((a, b) => planRank(a) - planRank(b))[0];
  if (!cheapest || !isUpgradePlan(cheapest)) return 'https://og-engine.com/pricing';
  return `https://og-engine.com/upgrade/${cheapest}`;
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

    const stored = record.user_id ? findUserById(record.user_id) : null;
    // Roll a free user into the current calendar month before judging their
    // quota. The monthly reset cron failed six times and skipped a month
    // (ATY-271); without this, that leaves capped free users capped forever.
    // No-op for paid plans and inside the current period. See src/db/quota.ts.
    const user = stored ? ensureCurrentFreePeriod(stored) : null;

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
 * The single 402 `plan_required` body.
 *
 * Shared by `planGate` and by the in-handler check on the `custom:` branch of
 * /render (ATY-252), so a caller refused by either one sees byte-identical
 * JSON. Do not inline a second copy of this literal — the two refusal sites
 * drifting apart is exactly how a documented error contract rots.
 *
 * Writing the refusal to `plan_gate_rejections` is the point, not a
 * nice-to-have: a 402 here is a caller who built something the gated tier
 * sells, which is the only Scale-demand signal the funnel has. The write is
 * best-effort — a logging failure must never turn a 402 into a 500 — and
 * deliberately *not* behind ANALYTICS_ENABLED, which governs docs page-view
 * tracking (visitor hashes) and not PII-free billing signal.
 *
 * `details.upgradeUrl` is per-feature, not a fixed pricing link — see
 * {@link upgradeUrlForFeature}. Everything else in this body, including the 402
 * status and the `details` keys, is a published contract (errors.mdx); change
 * the destination, not the shape.
 */
export function planRequiredResponse(c: Context, plan: Plan | string, feature: string): Response {
  try {
    recordPlanGateRejection({
      feature,
      plan,
      method: c.req.method,
      // The *registered* path, so `DELETE /templates/:id` never stores the id.
      endpoint: c.req.routePath ?? c.req.path,
    });
  } catch {
    // ignore — the refusal itself is what the caller is owed
  }

  return c.json(
    {
      error: 'plan_required',
      message: `This feature requires a higher plan. Your plan: ${plan}.`,
      details: {
        feature,
        currentPlan: plan,
        requiredPlans: FEATURE_GATES[feature],
        upgradeUrl: upgradeUrlForFeature(feature),
      },
      docs: 'https://og-engine.com/api-reference/errors#plan_required',
    },
    402,
  );
}

/**
 * Plan gate middleware — returns 402 if the user's plan doesn't include a feature.
 * Per DECISIONS.md Decision 8: use 402 Payment Required.
 *
 * Must be registered *after* `authMiddleware()` on the same handler. It reads
 * the plan from `c.get('user')` and no-ops when that is unset, so a path-level
 * `app.use()` registration in front of per-route auth silently gates nothing —
 * that was ATY-252.
 */
export function planGate(feature: string) {
  return async (c: Context, next: Next) => {
    const user = c.get('user' as never) as UserRecord | undefined;
    if (user && !canAccessFeature(user.plan as Plan, feature)) {
      return planRequiredResponse(c, user.plan, feature);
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
 *
 * The payload, card format and template come from the {@link RenderAudit} the
 * handler publishes, not from the request this middleware holds: by the time
 * billing runs the handler has consumed the body, so `c.req.raw.clone()` throws
 * `bodyUsed` and every row used to land as `'{}'`/`'og'` (ATY-305).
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
      const audit = getRenderAudit(c);

      if (!audit) {
        // A metered 2xx whose handler published no audit. Loud, because the
        // alternative is a row that reads like a plausible OG/png render and
        // quietly biases /usage and the admin output-format split.
        console.error(
          `[usage] ${endpoint} returned ${c.res.status} without a render audit; ` +
            `logging it as format="${UNATTRIBUTED_FORMAT}" with an empty payload. ` +
            'The handler must call setRenderAudit() on every 2xx path.',
        );
      }

      logRender({
        userId: user.id,
        apiKeyId: record.id,
        endpoint,
        // `{}` is the canonical "nothing captured" marker — it is what
        // getFunnelStats() counts as empty_payload_renders and excludes from
        // output-format attribution. Do not replace it with a sentinel object.
        requestPayload: audit?.requestPayload ?? {},
        format: audit?.format ?? UNATTRIBUTED_FORMAT,
        template: audit?.template,
        renderTimeMs: renderTimeMs ? parseFloat(renderTimeMs) : undefined,
      });
    }
  };
}
