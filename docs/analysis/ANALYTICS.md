# Docs-site analytics and signup attribution

First-party, cookieless, zero recurring cost. Answers three questions:

1. **Per-page traffic** — for any docs URL over a window: page views, sessions, and the source
   (organic search / AI assistant / social / referral / campaign / direct) each session arrived with.
2. **Attribution** — for a signup created by `POST /auth/register`, which page the visitor last read.
3. **Upgrade intent** — who clicked a priced CTA, for which plan, from which surface, and whether they
   actually reached Stripe (`upgrade_clicks`, below).

Nothing is sent to a third party. There is no analytics vendor, no subscription, and no new dependency:
the data lives in the SQLite database the service already runs on.

---

## How a page view is recorded

`pageViewTracking()` (`src/middleware/analytics.ts`) is mounted in `src/index.ts` immediately before the
static docs handler. Every API route is registered ahead of it, so it only ever wraps requests that
reach the docs site. It records a row when **all** of these hold:

- method is `GET`
- response status is `200`
- response `Content-Type` is `text/html` (so assets, JSON and 404s are skipped)
- the request is not a prefetch (`Sec-Purpose: prefetch`)
- the user agent is not a known crawler, monitor or scripted client

A failure inside the middleware is logged and swallowed. Analytics never takes the docs site down.

Turn the whole thing off with `ANALYTICS_ENABLED=false`. No migration, no redeploy of new code.

## Identity: cookieless, daily-rotating

There is no cookie and no `localStorage`. Each request gets two hashes, both salted with a secret
that **rotates every UTC day** (`analytics_salts`):

| Hash | Input | Purpose |
|---|---|---|
| `visitor_hash` | daily salt + client IP + user agent | identifies one browser for one day |
| `network_hash` | daily salt + client IP | joins a browser read to a terminal `curl` from the same machine |

**No raw IP and no user-agent string is ever written to disk.** Because the salt rotates daily and is
never exported, yesterday's hashes cannot be re-derived or joined to today's. This is the same
construction Plausible and Fathom use, and it is why no consent banner is required.

Sessions: a page view joins the visitor's existing session if their previous view was within
`SESSION_TIMEOUT_MINUTES` (30), otherwise it opens a new one. The first view of a session is the
landing page and carries the arrival source; later views inherit that source, so a per-page breakdown
reads "where did the people reading this page come from" rather than "they clicked an internal link".

## Attribution: three strategies, reported separately

og-engine has two very different signup paths — the in-page `SignupForm`, and a `curl` pasted into a
terminal from the quick-start page. No single mechanism covers both, so attribution is layered and the
tier used is stored on every row as `confidence`:

| `confidence` | How it was resolved | Accuracy |
|---|---|---|
| `explicit` | the caller sent `?src=<page path>` — the signup form appends it, and the documented curl snippets carry it | exact |
| `visitor` | the same browser (IP + user agent) read a docs page in the last 24h | exact for the in-page form |
| `network` | the same public IP read a docs page in the last 60 minutes | right most of the time; **wrong behind shared NAT** |
| `none` | nothing matched | unattributed, and counted as such |

`network` is the tier that catches "read the docs, then ran curl". It is kept as its own tier rather
than silently folded into the total so a reader can discount it. **Read `byConfidence` before you trust
a conversion rate.**

### Known limits — state these when you report numbers

- Cross-device (reads on a laptop, signs up on a phone) is not joined and lands in `none`.
- A corporate or café NAT can attribute a signup to a page a *different* person read → `network` tier.
- A user who strips `?src=` from the curl snippet falls back to `network`.
- Data starts at deploy. There is no backfill; pre-deploy traffic does not exist in these tables.

## Retention

`page_views` and `upgrade_clicks` rows are purged after 180 days, salts after 2 days
(`purgeOldAnalytics()`, run once per process on the first recorded page view). Both tables carry a
visitor hash, so one window covers both and there is no second retention promise to keep straight.

---

## Running the numbers

### Via the API (what to paste into a report)

Both endpoints are read-only and aggregate-only, and take the read-only `ADMIN_STATS_TOKEN` bearer —
the same one `GET /admin/stats` takes. `ADMIN_CRON_SECRET` is still accepted so existing callers keep
working, but hand out the stats token instead: it cannot reach the destructive
`/admin/reset-free-quotas`. No new secret.

```bash
# Question 1 — per-page traffic with source/referrer broken out
curl -s -H "Authorization: Bearer $ADMIN_STATS_TOKEN" \
  "https://og-engine.com/admin/analytics/pages?days=30" | jq

# Question 2 — sessions → signups per page, plus attribution confidence
# Question 3 — upgrade clicks by plan and outcome, in the same payload
curl -s -H "Authorization: Bearer $ADMIN_STATS_TOKEN" \
  "https://og-engine.com/admin/analytics/funnel?days=30" | jq
```

A compact table from the funnel endpoint:

```bash
curl -s -H "Authorization: Bearer $ADMIN_STATS_TOKEN" \
  "https://og-engine.com/admin/analytics/funnel?days=30" \
  | jq -r '["PAGE","SESSIONS","SIGNUPS","CONV%","SYNTH"],
           (.rows[] | [.path, .sessions, .signups, .conversionRate, .syntheticSignups]) | @tsv' \
  | column -t
```

### Probe signups are excluded, and the exclusion is reported

Production register probes create real accounts on reserved domains
(`probe-aty112@example.invalid`). ATY-448 removed them from `GET /admin/stats`; ATY-513 removed them
from this endpoint too, by joining `signup_attribution` back to `users` at read time.

- `totals.signups`, `totals.attributedSignups`, `totals.byConfidence`, `totals.bySource` and every
  `rows[].signups` / `rows[].conversionRate` count real accounts only.
- `totals.syntheticSignupsExcluded` and `rows[].syntheticSignups` report what was removed, so
  `signups + syntheticSignupsExcluded` reproduces a pre-ATY-513 reading without a second query.
- The join is a `LEFT JOIN`: `signup_attribution.user_id` has no foreign key, so an attribution row
  whose account was deleted still counts as a **real** signup rather than being dropped.

Nothing is backfilled or deleted — the predicate lives in `src/utils/synthetic-email.ts` and the rows
stay auditable.

### Via SQL (direct against the database on the box)

```sql
-- Per-page traffic, last 30 days, with source breakdown
SELECT path,
       COUNT(*)                     AS pageviews,
       COUNT(DISTINCT session_id)   AS sessions,
       SUM(is_entry)                AS entries,
       source,
       COALESCE(referrer_host, '—') AS referrer
FROM page_views
WHERE created_at >= datetime('now', '-30 days')
GROUP BY path, source, referrer_host
ORDER BY sessions DESC;

-- Page → signup, last 30 days.
-- `is_probe` mirrors syntheticEmailSql() in src/utils/synthetic-email.ts: reserved
-- domains only. The LEFT JOIN onto users keeps an orphan attribution row (deleted
-- account) counted as real, which is what the endpoint does.
SELECT pv.path,
       COUNT(DISTINCT pv.session_id) AS sessions,
       COALESCE(s.signups, 0)        AS signups,
       ROUND(100.0 * COALESCE(s.signups, 0) / COUNT(DISTINCT pv.session_id), 2) AS conversion_pct,
       COALESCE(s.synthetic, 0)      AS synthetic_signups
FROM page_views pv
LEFT JOIN (
  SELECT sa.last_page,
         SUM(CASE WHEN u.email IS NULL OR NOT (
               lower(trim(u.email)) LIKE '%@%.test'    OR lower(trim(u.email)) LIKE '%@%.example'
            OR lower(trim(u.email)) LIKE '%@%.invalid' OR lower(trim(u.email)) LIKE '%@%.localhost'
            OR lower(trim(u.email)) LIKE '%@example.com'
            OR lower(trim(u.email)) LIKE '%@example.net'
            OR lower(trim(u.email)) LIKE '%@example.org'
         ) THEN 1 ELSE 0 END) AS signups,
         COUNT(*) - SUM(CASE WHEN u.email IS NULL OR NOT (
               lower(trim(u.email)) LIKE '%@%.test'    OR lower(trim(u.email)) LIKE '%@%.example'
            OR lower(trim(u.email)) LIKE '%@%.invalid' OR lower(trim(u.email)) LIKE '%@%.localhost'
            OR lower(trim(u.email)) LIKE '%@example.com'
            OR lower(trim(u.email)) LIKE '%@example.net'
            OR lower(trim(u.email)) LIKE '%@example.org'
         ) THEN 1 ELSE 0 END) AS synthetic
  FROM signup_attribution sa
  LEFT JOIN users u ON u.id = sa.user_id
  WHERE sa.created_at >= datetime('now', '-30 days')
  GROUP BY sa.last_page
) s ON s.last_page = pv.path
WHERE pv.created_at >= datetime('now', '-30 days')
GROUP BY pv.path
ORDER BY signups DESC, sessions DESC;

-- How much of the attribution can you actually trust?
-- Probes are not filtered here on purpose: this is the raw shape of the table.
-- Compare it against totals.byConfidence, which is filtered.
SELECT confidence, COUNT(*) AS signups
FROM signup_attribution
WHERE created_at >= datetime('now', '-30 days')
GROUP BY confidence;
```

## Upgrade clicks (`upgrade_clicks`)

The highest-intent event in the funnel, and the one step it used to skip entirely (ATY-497). A visitor
who clicks a priced **Upgrade** button has told us more about willingness to pay than anything else we
can observe, and until this table existed the click produced **zero rows**: `pageViewTracking()` is
mounted *below* `upgradeRoute` in `src/index.ts` and records successful HTML `GET`s only, while
`GET /upgrade/:plan` answers a `302`. Moving the mount would not have fixed it.

The row is written server-side by `recordClick()` in `src/api/upgrade.ts`, before the redirect is
returned. Server-side is not a preference: the CTAs on the docs site are static Astro markdown rendered
at image build time, so a JS beacon would need script on a page we cannot parameterise — and ad
blockers eat it anyway. The route already runs per request with the session cookie in hand, so it is
the only place that sees every click from every surface.

| Column | Value |
|---|---|
| `plan` | `starter` / `pro` / `scale`, or the sanitised segment for an unknown plan (`other` if it is not slug-shaped) |
| `outcome` | `to_stripe`, `bounced_no_link`, `bounced_unknown_plan` |
| `user_id` | `users.id` when `oge_session` resolved, `NULL` for an anonymous click |
| `visitor_hash` | the daily-salted hash from `identifyVisitor()` — never a raw IP or user agent |
| `source` | the classified traffic source; a click from our own site inherits the source of the visitor's last page view |
| `referrer_host` | host of the referring page, external or internal |
| `referrer_path` | **same-origin only** — the normalised path of the CTA surface, so `/`, `/pricing/` and `/dashboard/billing/` stay separate rows. `NULL` for a third-party referrer |

**The outcome split is the point.** `GET /upgrade/:plan` deliberately never 404s and never 500s, so an
unknown plan *and* a plan whose Payment Link is unset both answer the same `302` to `/pricing/`. From
the outside those are indistinguishable from a healthy funnel. `DEFAULT_PAYMENT_LINKS.scale` is
committed as `null`, so Scale sells only while `STRIPE_PAYMENT_LINK_SCALE` is set as a Fly secret — if
that value is ever lost, every €99 buyer is returned to the marketing page with no error and no log
line. `bouncedNoLink` is the counter that catches it. **Read it first; it is zero on a healthy funnel.**

Bots and prefetches are dropped with the same `isAutomatedClient()` / `isPrefetch()` helpers the
page-view tracker uses: a prefetched `/upgrade/pro` is not intent, and counting it would turn the
free→paid rate into noise.

### The swallow is observable

The whole write is wrapped. A sick database, a missing salt or a schema that has not converged costs us
the row, never the sale — `tests/analytics/upgrade-clicks.test.ts` proves that by dropping the table and
asserting the `302` still lands on `buy.stripe.com`.

But a swallowed insert and a click that never happened leave the same absence of a row and the same zero
in the aggregate, and the error term is not random — writes fail under contention, i.e. correlated with
traffic — so the counter would under-report hardest exactly when the number matters most. A metric with
an invisible, load-correlated error term is worse than a missing one. So:

- the catch logs under its own prefix, `[upgrade-click]`, never the page-view tracker's `[analytics]`;
- every drop is counted in `src/analytics/write-failures.ts` and reported as
  `upgradeClicks.writeFailures` next to the counts.

That tally is **deliberately not a table.** The failures it counts are database failures, so a counter
stored in the same database would disappear exactly when it has something to say. The cost is that it
resets when the process restarts, which is why `since` is reported next to it: `dropped: 0` means "none
since `since`", never "none ever". A non-zero value is trustworthy; a zero is a weaker claim than the
click counts themselves.

For the same reason the *read* is wrapped too. Drop `upgrade_clicks` under a running process and the
unwrapped query answered `500`, taking the signup funnel numbers and the drop tally down with it. The
block now degrades to `available: false` with the reason and the tally, and the counts are **omitted
rather than zeroed** — `clicks: 0` would quietly read as a quiet week.

### `ANALYTICS_ENABLED=false` switches the revenue counter off too

This is a deliberate choice, not an oversight. `analyticsEnabled()` is the privacy switch for everything
that hashes a visitor's IP, and this route hashes it through `identifyVisitor()`, so the flag has to
reach it. The consequence is that one env var now also switches off the free→paid measurement — the
funnel's only read on the step that produces MRR. The route keeps selling either way; it just stops
being measurable. The old promise in `src/middleware/analytics.ts` that "nothing else in the request
path depends on it" is no longer true and the comment there now names the new blast radius.

No Stripe `price_` id and no Payment Link URL is stored or returned; the table holds the plan slug only.

```bash
# The free→paid multiplier, read straight off the funnel endpoint.
# Check `writeFailures.dropped` and `available` before you quote the counts.
curl -s -H "Authorization: Bearer $ADMIN_STATS_TOKEN" \
  "https://og-engine.com/admin/analytics/funnel?days=30" \
  | jq '.upgradeClicks | {available, clicks, toStripe, bouncedNoLink, bouncedUnknownPlan, writeFailures}'

# Tier mix and surface attribution
curl -s -H "Authorization: Bearer $ADMIN_STATS_TOKEN" \
  "https://og-engine.com/admin/analytics/funnel?days=30" \
  | jq -r '["PLAN","OUTCOME","CLICKS","SIGNED_IN","ANON"],
           (.upgradeClicks.byPlanAndOutcome[] | [.plan,.outcome,.clicks,.signedIn,.anonymous]) | @tsv' \
  | column -t
```

```sql
-- Which surface produces the clicks that actually reach Stripe
SELECT COALESCE(referrer_path, 'unknown') AS surface,
       COUNT(*) AS clicks,
       SUM(CASE WHEN outcome = 'to_stripe' THEN 1 ELSE 0 END) AS to_stripe
FROM upgrade_clicks
WHERE created_at >= datetime('now', '-30 days')
GROUP BY surface
ORDER BY clicks DESC;
```

`getUpgradeClicks(days)` (`src/db/analytics.ts`) returns all of the above in one object, and
`GET /admin/analytics/funnel` returns it as `upgradeClicks`. Counts only — no visitor hash and no user
id crosses the response boundary.

## Plan-gate refusals (`plan_gate_rejections`)

Every `402 plan_required` is appended to `plan_gate_rejections` by `planRequiredResponse()`
(`src/middleware/auth.ts`), which is the single refusal body shared by `planGate` and the `custom:`
branch of `/render` (ATY-252).

This is the only demand signal the paid tiers have above the quota ladder. A 402 on
`custom_templates` is a caller who built a custom template and tried to use it — i.e. a
self-identified Scale prospect — and no Scale checkout exists yet, so that intent is invisible
everywhere else in the funnel.

| Column | Value |
|---|---|
| `feature` | the `FEATURE_GATES` key that refused, e.g. `custom_templates`, `batch`, `cdn` |
| `plan` | the caller's plan at the moment of refusal |
| `method` | HTTP method |
| `endpoint` | the **registered** route path, e.g. `/templates` or `/templates/:id` |

No API key, no email, no user id, no template name or contents — plan and route only, so a
`DELETE /templates/:id` never stores the id. The write is best-effort and wrapped: a logging failure
must never turn a 402 into a 500. It is deliberately **not** behind `ANALYTICS_ENABLED`, which governs
docs page-view tracking (visitor hashes); this table holds no visitor data and is billing signal.

```sql
-- custom_templates 402s in the last 7 days, grouped by plan
SELECT plan, COUNT(*) AS rejections
FROM plan_gate_rejections
WHERE feature = 'custom_templates'
  AND created_at >= datetime('now', '-7 days')
GROUP BY plan
ORDER BY rejections DESC;

-- Same window, broken out by the endpoint they hit
SELECT plan, method, endpoint, COUNT(*) AS rejections
FROM plan_gate_rejections
WHERE feature = 'custom_templates'
  AND created_at >= datetime('now', '-7 days')
GROUP BY plan, method, endpoint
ORDER BY rejections DESC;
```

`getPlanGateRejections(days, feature?)` (`src/db/analytics.ts`) returns the second query's rows.
Unlike `page_views`, these rows are **not** covered by `purgeOldAnalytics` — they carry no identity,
and the series is the only history of paid-tier demand we have.

## Event schema — do not rename these

`source` values: `direct`, `organic_search`, `ai_assistant`, `social`, `referral`, `campaign`.
`confidence` values: `explicit`, `visitor`, `network`, `none`.
`plan_gate_rejections.feature` values: the `FEATURE_GATES` keys in `src/middleware/auth.ts`.
`upgrade_clicks.outcome` values: `to_stripe`, `bounced_no_link`, `bounced_unknown_plan`.

Renaming any of them silently destroys the historical funnel. Add a value rather than repurposing one.

## Relationship to the Umami tag

`docs/site/src/components/Analytics.astro` can emit an Umami tag when `PUBLIC_UMAMI_WEBSITE_ID` is set
at build time. It is unset, so no tag ships today. Umami is complementary, not required: it would give
richer client-side behaviour (scroll, clicks) but cannot see `POST /auth/register`, so it cannot answer
question 2 on its own. Umami Cloud is a paid subscription beyond its free tier, and self-hosting it
needs another container plus a Postgres database. Neither is needed for the two questions above.
