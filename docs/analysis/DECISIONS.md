# OG Engine — Canonical Product Decisions

> This file is the single source of truth for product decisions.
> All documentation, analysis, and implementation MUST align with these decisions.
> Last updated: 2026-09-30

## Decision 1: Currency

**Decision:** EUR (€)
**Rationale:** Company is Atypical Consulting SRL, based in Belgium. Stripe account is EUR-denominated. All public-facing content uses €. Analysis documents already use € — docs site must be updated from $ to €.

## Decision 2: Feature Gating Model

**Decision:** Volume-only (all features available on all plans)
**Rationale:** Simpler to implement, simpler to explain, simpler to maintain. The only gating is:
- **Batch endpoint:** Pro+ (operational convenience, not a core feature)
- **Custom JSON templates:** Scale only

**Amended (2026-12-15, ATY-367):** this decision previously noted that `FEATURE_GATES`
also declared **CDN caching** as Pro+ but that no route called `planGate('cdn')`, and
tracked wiring it in ATY-195. The ruling on ATY-367 went the other way: cut the claim,
do not build the feature. The `cdn` key is gone from `FEATURE_GATES`, so the two entries
listed above are the only keys left in it.

**Declared is not the same as enforced.** A key in `FEATURE_GATES` gates nothing until
`planGate()` is wired *after* the `authMiddleware()` that populates the plan — the gate
reads `c.get('user')`, so a gate that runs earlier reads `undefined` and falls through.
Both remaining keys are enforced as of 2026-12-15:

- **batch** — `src/index.ts` registers `authMiddleware(), planGate('batch')` on
  `/render/batch`, in that order.
- **custom_templates** — enforced only since og-engine#126 (ATY-252), merged to `dev` as
  `4a8efd8`. Before it, a path-wide `planGate('custom_templates')` ran ahead of the
  per-route `authMiddleware()` in `src/api/templates.ts`, so a Free key created a
  template successfully. The gate now sits immediately after auth on each `/templates`
  handler and inside the `custom:` branch of `/render`.

The `cdn` key and the pre-ATY-252 `custom_templates` wiring were the same failure twice:
a gate that reads as enforced in this file and in the pricing copy, and refuses nothing
at runtime. Before describing any gate as enforced, check the middleware order at its
call site.

Response caching is **not gated**
— `src/engine/image-cache.ts` is an in-process LRU consulted by `POST /render` on every
plan, including Free, and it publishes its result as the `X-Cache: hit|miss` response
header. OG Engine does not run a CDN in front of the API. Do not reintroduce a `cdn`
gate, and do not describe CDN caching as a paid feature anywhere.

Two different things are called "format" in the API, and **neither is gated**:

- **Card format** — the top-level `format` key (`og`, `twitter`, `square`, `linkedin`,
  `story`, `readme`; see `src/engine/formats.ts`). **Never gated.** All plans get all
  card formats.
- **Output format** — `output.format`, which is `png | webp | pdf` and nothing else
  (`src/schemas/request.ts`). **All three are free on every plan, including Free**, and
  each costs exactly one render.

**Amended (2026-12-14, ATY-188):** this decision previously listed WebP output as
Starter+ and claimed it was enforced behind a named build-time paywall flag. Both halves
were wrong. That flag never existed anywhere in `src/` — this file was the only place in
the repo it was ever named, so the record documented a switch nobody could throw. And the
gate itself, while declared in `FEATURE_GATES`, was never wired to a route, so WebP in
fact always rendered on Free. The ruling on ATY-188 settled the question in that
direction on the merits as well: WebP has a ten-minute bypass (request PNG, convert
locally), so it was never a credible €10/mo trigger. Starter's real and
already-enforced trigger is the quota — 500 → 10,000 renders/month. The `webp` entry is
now removed from `FEATURE_GATES`, and `tests/api/render-output-formats.test.ts` plus the
`canAccessFeature` cases in `tests/middleware/auth.test.ts` fail if anyone re-adds it.

All plans also get every built-in template, every bundled font, and unlimited `/validate`.
The pricing page — not this file — is the authority on what we sell.

## Decision 3: /validate Authentication

**Decision:** Authenticated but free (accepts API key, does NOT count against quota)
**Rationale:** Auth allows tracking who validates (useful for analytics and future rate-limiting if abused), but metering would kill the DX value of "free unlimited validation." The endpoint accepts `Authorization: Bearer` header optionally — if provided, it's validated but not metered. If omitted, the request still succeeds (fully public for playground/testing).
**Wire behavior:** Optional auth. If key is present, it's validated. If absent, request proceeds without auth context. Never metered.

## Decision 4: /auth/register Key Delivery

**Decision:** For a **new** email, both — return the key in the HTTP response AND send it by email. For an **already-registered** email, return `409 account_exists` with no credential in the body and send no email.
**Rationale:** Instant access (key in response) preserves the "2 minutes to first image" promise for the activation path. Email provides a durable record and backup. The quick-start flow works without checking email.
**Amended (2026-10-01):** this decision originally said duplicate registration returns the existing key (per US-1.1), and the endpoint shipped that way. That was wrong. `/auth/register` is unauthenticated, so echoing the stored key back meant anyone who guessed or enumerated an email address received a working API key — unauthenticated credential disclosure, not idempotency. Options and accepted residual risk are recorded in ATY-68; Shape 1 (typed conflict) was chosen.
**Wire behavior (duplicate email):** `409` with `{ "error": "account_exists", "message": …, "docs": … }`. No `apiKey`, no `plan`, no `limit`. No email is sent — recovery is the caller's own `POST /auth/send-link` request, because auto-sending would let an anonymous caller put mail in a stranger's inbox. `409` rather than `200` so a client can diagnose the failure instead of discovering `apiKey` became `undefined`.
**Abuse bound:** `/auth/register` and `/auth/send-link` are rate limited at 20 requests/hour/IP (`src/index.ts`). Deliberately loose — signups can share a corporate NAT, and signup volume is a growth metric. `/auth/send-link`'s own limit is per-email (3 per 10 min) and therefore does not bound an attacker walking a list of addresses.
**Security note:** No email verification required for free tier. Paid upgrades go through Stripe which has its own verification.

## Decision 5: Quota Reset Mechanism

**Decision:** Billing-cycle based (Stripe `invoice.paid` webhook triggers reset for paid users; monthly cron on the 1st for free users)
**Rationale:** Billing-cycle resets are fair to users who sign up mid-month. Free users reset on the 1st (no Stripe invoice to trigger from). Documentation should say "resets each billing cycle" for paid plans and "resets on the 1st of each month" for free plans.

## Decision 6: Trial Period

**Decision:** No trial. Free tier IS the trial.
**Rationale:** GO-TO-MARKET.md's funnel is Free → Starter → Pro. A 14-day trial with full features undermines the free tier's purpose and adds Stripe complexity (trial periods, grace periods, trial-to-paid conversion). Delete all trial references.

## Decision 7: "Most Popular" Plan Badge

**Decision:** Pro (€39/mo)
**Rationale:** GTM revenue targets require ~€20 ARPU. Funneling users to Pro (€39) achieves this faster than Starter (€10). The "Most Popular" badge is aspirational positioning, not descriptive.

## Decision 8: Plan-Gated HTTP Status Code

**Decision:** 402 Payment Required
**Rationale:** Semantically correct — the user needs to pay to access this feature. 403 Forbidden implies permanent prohibition. 402 clearly communicates "upgrade to unlock." Update user stories to match.

## Decision 9: Rate-Limit Identity, and What the Published Bound Actually Guarantees

**Decision:** The rate limiter keys on a **proxy-attested** client address only. In production a caller-supplied `X-Forwarded-For` / `X-Real-IP` is never a bucket key; outside production it still is, so local development and the test suite stay per-IP and deterministic. `TRUST_FORWARDED_FOR=true|false` overrides in either direction.

**Rationale:** Fly's proxy *appends* the real client address to any `X-Forwarded-For` the caller already sent, so the first comma-separated entry — the one the limiter used to key on — was caller-chosen. Measured in production on 2026-10-02: two invented addresses from one real client each received their own full 20-request bucket on `/auth/register`, and the first decremented independently on replay. The limit was real and trivially bypassable. `Fly-Client-IP` is written by the proxy on every inbound request, so it is the only address a security control may key on. When no attested header is present in production, every such caller shares one `unattested` bucket: that throttles a little real traffic in an unexpected topology, where trusting the caller's header throttles nothing at all.

**Residual, stated so the docs do not over-promise:** the counter store is a module-level `Map` in `src/middleware/rate-limit.ts` — in-process and non-persistent. With `auto_stop_machines = "stop"` in `fly.toml`, the published bounds ("20 per hour per IP" on `/auth/register` and `/auth/send-link`, "100 per minute per IP" on the render endpoints and `/validate`) are in fact **per IP per machine lifetime**. A deploy, a scale event or a crash zeroes every bucket, and `min_machines_running = 1` is a floor rather than a ceiling — a second machine carries its own independent buckets and doubles the effective allowance per key, silently. A shared store (Redis or the SQLite volume) is the fix and is deliberately not in the ATY-132 change. Until it lands, treat the per-window numbers as a *bound per machine*, not a global guarantee.

**How to tell which state production is actually in:** `GET /health` echoes the limiter's own verdict as `clientIp: { key, source }`. Three outcomes matter and two of them are indistinguishable from bucket arithmetic alone — a proxy that overwrites a forged `Fly-Client-IP`, and a proxy that attests nothing at all, both produce a single monotonically decrementing bucket while calling for opposite remedies (ship it, versus `TRUST_FORWARDED_FOR=true` to restore per-caller isolation immediately). So: `source: "attested"` with a `key` that does not contain any value the caller sent is the healthy state; a `key` that *does* contain a caller-sent value means the attested header is forwardable and the bypass merely moved headers; `source: "unattested"` means every caller on that machine shares one bucket. `/health` carries no rate limiter, so reading it cannot contaminate a bucket, and the one-shot unattested warning is owned by `rateLimitKey()` rather than `resolveClientIp()`, so reading it cannot consume that signal either. The disclosure is the caller's own address back to them, as any `ifconfig.me` returns, plus one enum.

**Also out of scope here:** per-IP keying bounds volume *per source*, not the mail we send on an anonymous caller's behalf. A caller spread across 50 addresses still puts 1,000 magic-link emails per hour into inboxes that did not ask for them, which is a sending-domain reputation risk rather than an abuse-of-quota one. The control for that is a global ceiling on outbound transactional mail with an alert, independent of caller identity.
