/**
 * First-party docs-site analytics storage.
 *
 * Lives in its own schema block rather than src/db/index.ts so the funnel
 * tables can be dropped in a single revert if they ever stop earning their
 * keep. Nothing here stores personal data: no IP, no user agent, no email,
 * no query strings. See docs/analysis/ANALYTICS.md.
 */

import { syntheticEmailSql } from '../utils/synthetic-email';
import { getDb } from './index';
import type { SqliteDatabase } from './sqlite';

/** Minutes of inactivity after which the next page view starts a new session. */
export const SESSION_TIMEOUT_MINUTES = 30;
/** How long raw page-view rows are kept before they are purged. */
export const PAGE_VIEW_RETENTION_DAYS = 180;
/** Window in which a terminal signup is still joined to a browser read on the same network. */
export const NETWORK_ATTRIBUTION_WINDOW_MINUTES = 60;
/** Window in which a browser signup is joined back to that browser's last page read. */
export const VISITOR_ATTRIBUTION_WINDOW_MINUTES = 24 * 60;

/** How confident we are that the signup really came from the recorded page. */
export type AttributionConfidence = 'explicit' | 'visitor' | 'network' | 'none';

export interface PageViewRecord {
  id: string;
  path: string;
  visitor_hash: string;
  network_hash: string;
  session_id: string;
  is_entry: number;
  source: string;
  referrer_host: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  created_at: string;
}

export interface SignupAttributionRecord {
  user_id: string;
  api_key_id: string | null;
  last_page: string | null;
  landing_page: string | null;
  session_id: string | null;
  source: string | null;
  referrer_host: string | null;
  confidence: AttributionConfidence;
  created_at: string;
}

const migrated = new WeakSet<SqliteDatabase>();

/**
 * Idempotent schema creation. Memoised per database handle so reopening the
 * database (tests call closeDb) re-runs it, but a hot request path does not.
 */
export function analyticsDb(): SqliteDatabase {
  const d = getDb();
  if (migrated.has(d)) return d;

  d.exec(`
    CREATE TABLE IF NOT EXISTS analytics_salts (
      day TEXT PRIMARY KEY,
      salt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS page_views (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      visitor_hash TEXT NOT NULL,
      network_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      is_entry INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL,
      referrer_host TEXT,
      utm_source TEXT,
      utm_medium TEXT,
      utm_campaign TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_page_views_created_at ON page_views(created_at);
    CREATE INDEX IF NOT EXISTS idx_page_views_path ON page_views(path);
    CREATE INDEX IF NOT EXISTS idx_page_views_visitor ON page_views(visitor_hash, created_at);
    CREATE INDEX IF NOT EXISTS idx_page_views_network ON page_views(network_hash, created_at);
    CREATE INDEX IF NOT EXISTS idx_page_views_session ON page_views(session_id);

    CREATE TABLE IF NOT EXISTS signup_attribution (
      user_id TEXT PRIMARY KEY,
      api_key_id TEXT,
      last_page TEXT,
      landing_page TEXT,
      session_id TEXT,
      source TEXT,
      referrer_host TEXT,
      confidence TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_signup_attribution_last_page ON signup_attribution(last_page);
    CREATE INDEX IF NOT EXISTS idx_signup_attribution_created_at ON signup_attribution(created_at);

    CREATE TABLE IF NOT EXISTS plan_gate_rejections (
      id TEXT PRIMARY KEY,
      feature TEXT NOT NULL,
      plan TEXT NOT NULL,
      method TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_plan_gate_rejections_created_at ON plan_gate_rejections(created_at);
    CREATE INDEX IF NOT EXISTS idx_plan_gate_rejections_feature ON plan_gate_rejections(feature, created_at);

    CREATE TABLE IF NOT EXISTS upgrade_clicks (
      id TEXT PRIMARY KEY,
      plan TEXT NOT NULL,
      outcome TEXT NOT NULL,
      user_id TEXT,
      visitor_hash TEXT NOT NULL,
      source TEXT NOT NULL,
      referrer_host TEXT,
      referrer_path TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_upgrade_clicks_created_at ON upgrade_clicks(created_at);
    CREATE INDEX IF NOT EXISTS idx_upgrade_clicks_plan ON upgrade_clicks(plan, outcome, created_at);
  `);

  migrated.add(d);
  return d;
}

function nowIso(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

// ─── Daily salt ──────────────────────────────────────────────

/** UTC day key, e.g. 2026-10-01. */
export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Salt for the given UTC day, created on first use. Rotating daily means a
 * visitor hash is only ever comparable within one day, which is what makes
 * the scheme cookieless *and* non-identifying.
 */
export function getDailySalt(day: string = utcDay()): string {
  const d = analyticsDb();
  const existing = d.prepare('SELECT salt FROM analytics_salts WHERE day = ?').get(day) as { salt: string } | undefined;
  if (existing) return existing.salt;

  const salt = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  d.prepare('INSERT OR IGNORE INTO analytics_salts (day, salt) VALUES (?, ?)').run(day, salt);
  const stored = d.prepare('SELECT salt FROM analytics_salts WHERE day = ?').get(day) as { salt: string } | undefined;
  return stored?.salt ?? salt;
}

// ─── Recording ───────────────────────────────────────────────

export interface RecordPageViewInput {
  path: string;
  visitorHash: string;
  networkHash: string;
  /** Classified source, or null for internal navigation (inherits the session's source). */
  source: string | null;
  referrerHost: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
}

/**
 * Append one page view, stitching it into the visitor's current session when
 * the previous view was recent enough.
 */
export function recordPageView(input: RecordPageViewInput): PageViewRecord {
  const d = analyticsDb();

  const previous = d
    .prepare(
      `SELECT * FROM page_views
       WHERE visitor_hash = ? AND created_at >= datetime('now', ?)
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(input.visitorHash, `-${SESSION_TIMEOUT_MINUTES} minutes`) as PageViewRecord | undefined;

  const isEntry = previous ? 0 : 1;
  const sessionId = previous?.session_id ?? crypto.randomUUID();

  // Internal navigation keeps the source the session arrived with, so a
  // per-page source breakdown answers "where did the people reading this page
  // come from", not "they clicked a link on our own site".
  const source = input.source ?? previous?.source ?? 'direct';
  const refHost = input.source ? input.referrerHost : (previous?.referrer_host ?? null);

  const row: PageViewRecord = {
    id: crypto.randomUUID(),
    path: input.path,
    visitor_hash: input.visitorHash,
    network_hash: input.networkHash,
    session_id: sessionId,
    is_entry: isEntry,
    source,
    referrer_host: refHost,
    utm_source: input.utmSource ?? previous?.utm_source ?? null,
    utm_medium: input.utmMedium ?? previous?.utm_medium ?? null,
    utm_campaign: input.utmCampaign ?? previous?.utm_campaign ?? null,
    created_at: nowIso(),
  };

  d.prepare(`
    INSERT INTO page_views (id, path, visitor_hash, network_hash, session_id, is_entry, source, referrer_host, utm_source, utm_medium, utm_campaign, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.path,
    row.visitor_hash,
    row.network_hash,
    row.session_id,
    row.is_entry,
    row.source,
    row.referrer_host,
    row.utm_source,
    row.utm_medium,
    row.utm_campaign,
    row.created_at,
  );

  return row;
}

// ─── Attribution lookups ─────────────────────────────────────

export function findLastPageViewByVisitor(visitorHash: string, withinMinutes = VISITOR_ATTRIBUTION_WINDOW_MINUTES) {
  const d = analyticsDb();
  return (
    (d
      .prepare(
        `SELECT * FROM page_views
         WHERE visitor_hash = ? AND created_at >= datetime('now', ?)
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(visitorHash, `-${withinMinutes} minutes`) as PageViewRecord | undefined) ?? null
  );
}

export function findLastPageViewByNetwork(networkHash: string, withinMinutes = NETWORK_ATTRIBUTION_WINDOW_MINUTES) {
  const d = analyticsDb();
  return (
    (d
      .prepare(
        `SELECT * FROM page_views
         WHERE network_hash = ? AND created_at >= datetime('now', ?)
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(networkHash, `-${withinMinutes} minutes`) as PageViewRecord | undefined) ?? null
  );
}

export function findSessionEntry(sessionId: string): PageViewRecord | null {
  const d = analyticsDb();
  return (
    (d.prepare('SELECT * FROM page_views WHERE session_id = ? ORDER BY created_at ASC LIMIT 1').get(sessionId) as
      | PageViewRecord
      | undefined) ?? null
  );
}

export interface RecordSignupAttributionInput {
  userId: string;
  apiKeyId: string | null;
  lastPage: string | null;
  landingPage: string | null;
  sessionId: string | null;
  source: string | null;
  referrerHost: string | null;
  confidence: AttributionConfidence;
}

/**
 * One row per user. Writing is idempotent: a replayed registration for the
 * same user must not create a second attribution or double-count the funnel.
 */
export function recordSignupAttribution(input: RecordSignupAttributionInput): void {
  const d = analyticsDb();
  d.prepare(`
    INSERT OR IGNORE INTO signup_attribution (user_id, api_key_id, last_page, landing_page, session_id, source, referrer_host, confidence, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.userId,
    input.apiKeyId,
    input.lastPage,
    input.landingPage,
    input.sessionId,
    input.source,
    input.referrerHost,
    input.confidence,
    nowIso(),
  );
}

export function findSignupAttribution(userId: string): SignupAttributionRecord | null {
  const d = analyticsDb();
  return (
    (d.prepare('SELECT * FROM signup_attribution WHERE user_id = ?').get(userId) as
      | SignupAttributionRecord
      | undefined) ?? null
  );
}

// ─── Reporting ───────────────────────────────────────────────

/**
 * Attribution rows that count as a signup, read through a join onto `users`.
 *
 * ATY-448 removed reserved-domain probe accounts from `getFunnelStats()` in
 * src/db/index.ts, but that fix stopped at `/admin/stats`. The funnel this file
 * serves reads `signup_attribution`, which stores a `user_id` and no email, so
 * every attributed probe registration was still inflating `signups`,
 * `attributedSignups`, `byConfidence`, `bySource` and — the number a landing
 * page is actually judged on — the per-page `conversionRate`.
 *
 * `signup_attribution` and `users` live in the same SQLite database
 * (`analyticsDb()` returns `getDb()`), so this is a read-time join: no write-path
 * stamp, no migration, and it applies retroactively to rows already recorded.
 *
 * `user_id` is a bare `TEXT PRIMARY KEY` with no foreign key, so the join is a
 * LEFT JOIN and an orphan row — an attribution whose user was deleted — counts
 * as **real**. An inner join would silently drop it and trade one bias for
 * another. Deliberately only a deleted probe is miscounted that way, and that is
 * the safer direction: under-reporting a real signup is the worse error.
 */
const REAL_SIGNUP_SQL = `(u.email IS NULL OR NOT (${syntheticEmailSql('u.email')}))`;

/** `CASE` arms that split a joined attribution row into real vs. synthetic. */
const REAL_SIGNUP_CASE = `CASE WHEN ${REAL_SIGNUP_SQL} THEN 1 ELSE 0 END`;
const SYNTHETIC_SIGNUP_CASE = `CASE WHEN ${REAL_SIGNUP_SQL} THEN 0 ELSE 1 END`;

/** `signup_attribution` joined to the account it belongs to, if that row survives. */
const SIGNUP_ATTRIBUTION_JOIN = `FROM signup_attribution sa LEFT JOIN users u ON u.id = sa.user_id`;

export interface PageTrafficRow {
  path: string;
  pageviews: number;
  sessions: number;
  entries: number;
  sources: Record<string, number>;
  topReferrers: { host: string; sessions: number }[];
}

/**
 * Question 1: per-page traffic for a window, with source broken out.
 * `sessions` counts distinct sessions that viewed the page at least once.
 */
export function getPageTraffic(days: number): PageTrafficRow[] {
  const d = analyticsDb();
  const since = `-${days} days`;

  const base = d
    .prepare(
      `SELECT path,
              COUNT(*) AS pageviews,
              COUNT(DISTINCT session_id) AS sessions,
              SUM(is_entry) AS entries
       FROM page_views
       WHERE created_at >= datetime('now', ?)
       GROUP BY path
       ORDER BY sessions DESC, pageviews DESC`,
    )
    .all(since) as { path: string; pageviews: number; sessions: number; entries: number | null }[];

  const bySource = d
    .prepare(
      `SELECT path, source, COUNT(DISTINCT session_id) AS sessions
       FROM page_views
       WHERE created_at >= datetime('now', ?)
       GROUP BY path, source`,
    )
    .all(since) as { path: string; source: string; sessions: number }[];

  const byReferrer = d
    .prepare(
      `SELECT path, referrer_host AS host, COUNT(DISTINCT session_id) AS sessions
       FROM page_views
       WHERE created_at >= datetime('now', ?) AND referrer_host IS NOT NULL
       GROUP BY path, referrer_host
       ORDER BY sessions DESC`,
    )
    .all(since) as { path: string; host: string; sessions: number }[];

  return base.map((row) => ({
    path: row.path,
    pageviews: row.pageviews,
    sessions: row.sessions,
    entries: row.entries ?? 0,
    sources: Object.fromEntries(bySource.filter((s) => s.path === row.path).map((s) => [s.source, s.sessions])),
    topReferrers: byReferrer
      .filter((r) => r.path === row.path)
      .slice(0, 5)
      .map((r) => ({ host: r.host, sessions: r.sessions })),
  }));
}

export interface PageFunnelRow {
  path: string;
  sessions: number;
  signups: number;
  conversionRate: number;
  /**
   * Reserved-domain registrations attributed to this page and excluded from
   * `signups`/`conversionRate`. Per-page rather than total-only so a single
   * contaminated page is identifiable instead of just a corrected grand total.
   */
  syntheticSignups: number;
}

/**
 * Question 2: sessions → signups, per page. A signup lands on the page the
 * visitor last read before calling POST /auth/register.
 *
 * Probe registrations are excluded from `signups` and therefore from
 * `conversionRate` — see {@link REAL_SIGNUP_SQL}. A page whose only signups were
 * probes still appears, with `signups: 0` and a non-zero `syntheticSignups`.
 */
export function getPageFunnel(days: number): PageFunnelRow[] {
  const d = analyticsDb();
  const since = `-${days} days`;

  const sessions = d
    .prepare(
      `SELECT path, COUNT(DISTINCT session_id) AS sessions
       FROM page_views
       WHERE created_at >= datetime('now', ?)
       GROUP BY path`,
    )
    .all(since) as { path: string; sessions: number }[];

  const signups = d
    .prepare(
      `SELECT sa.last_page AS path,
              SUM(${REAL_SIGNUP_CASE}) AS signups,
              SUM(${SYNTHETIC_SIGNUP_CASE}) AS synthetic
       ${SIGNUP_ATTRIBUTION_JOIN}
       WHERE sa.created_at >= datetime('now', ?) AND sa.last_page IS NOT NULL
       GROUP BY sa.last_page`,
    )
    .all(since) as { path: string; signups: number; synthetic: number }[];

  const paths = new Set<string>([...sessions.map((s) => s.path), ...signups.map((s) => s.path)]);

  return [...paths]
    .map((path) => {
      const s = sessions.find((r) => r.path === path)?.sessions ?? 0;
      const signup = signups.find((r) => r.path === path);
      const c = signup?.signups ?? 0;
      return {
        path,
        sessions: s,
        signups: c,
        conversionRate: s === 0 ? 0 : Number(((c / s) * 100).toFixed(2)),
        syntheticSignups: signup?.synthetic ?? 0,
      };
    })
    .sort((a, b) => b.signups - a.signups || b.sessions - a.sessions);
}

export interface FunnelTotals {
  pageviews: number;
  sessions: number;
  signups: number;
  attributedSignups: number;
  byConfidence: Record<AttributionConfidence, number>;
  bySource: Record<string, number>;
  /**
   * Reserved-domain registrations removed from every signup counter above.
   *
   * Reported, not hidden, for the same reason as the `synthetic_*_excluded`
   * counters on `/admin/stats`: `signups + syntheticSignupsExcluded` reproduces
   * the pre-fix figure, so one reading reconstructs the contaminated number by
   * addition and week-over-week comparisons against readings taken before this
   * deploy stay possible without a second query.
   *
   * `byConfidence` and `bySource` are not individually reconstructible that way
   * — the exclusion is reported as one total, not per bucket. When this is 0,
   * every bucket is provably identical with or without the exclusion.
   */
  syntheticSignupsExcluded: number;
}

export function getFunnelTotals(days: number): FunnelTotals {
  const d = analyticsDb();
  const since = `-${days} days`;

  const views = d
    .prepare(
      `SELECT COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions
       FROM page_views WHERE created_at >= datetime('now', ?)`,
    )
    .get(since) as { pageviews: number; sessions: number };

  const confidence = d
    .prepare(
      `SELECT sa.confidence AS confidence,
              SUM(${REAL_SIGNUP_CASE}) AS count,
              SUM(${SYNTHETIC_SIGNUP_CASE}) AS synthetic
       ${SIGNUP_ATTRIBUTION_JOIN}
       WHERE sa.created_at >= datetime('now', ?)
       GROUP BY sa.confidence`,
    )
    .all(since) as { confidence: AttributionConfidence; count: number; synthetic: number }[];

  const source = d
    .prepare(
      `SELECT COALESCE(sa.source, 'unknown') AS source, SUM(${REAL_SIGNUP_CASE}) AS count
       ${SIGNUP_ATTRIBUTION_JOIN}
       WHERE sa.created_at >= datetime('now', ?)
       GROUP BY sa.source`,
    )
    .all(since) as { source: string; count: number }[];

  const byConfidence: Record<AttributionConfidence, number> = { explicit: 0, visitor: 0, network: 0, none: 0 };
  for (const row of confidence) byConfidence[row.confidence] = row.count;

  const signups = confidence.reduce((sum, r) => sum + r.count, 0);

  return {
    pageviews: views.pageviews,
    sessions: views.sessions,
    signups,
    attributedSignups: signups - byConfidence.none,
    byConfidence,
    // A source whose every signup was a probe would otherwise report `0`, which
    // reads as a live channel that converted nobody. Drop the bucket instead.
    bySource: Object.fromEntries(source.filter((r) => r.count > 0).map((r) => [r.source, r.count])),
    syntheticSignupsExcluded: confidence.reduce((sum, r) => sum + r.synthetic, 0),
  };
}

// ─── Plan-gate rejections ────────────────────────────────────

export interface PlanGateRejectionRecord {
  id: string;
  feature: string;
  plan: string;
  method: string;
  endpoint: string;
  created_at: string;
}

export interface RecordPlanGateRejectionInput {
  /** FEATURE_GATES key that refused the request, e.g. `custom_templates`. */
  feature: string;
  /** The caller's plan at the moment of the refusal. */
  plan: string;
  /** HTTP method, e.g. `POST`. */
  method: string;
  /** Registered route path, e.g. `/templates` or `/templates/:id`. Never a raw id. */
  endpoint: string;
}

/**
 * Append one 402 `plan_required` refusal (ATY-252).
 *
 * Every row is a caller who built something the gated tier sells and tried to
 * use it, which is the only leading indicator we have for Scale demand — no
 * Scale checkout exists, so Scale intent is invisible everywhere else in the
 * funnel. Plan, method and route path only: no API key, no email, no user id,
 * no template name or contents. The route path is the *registered* one, so a
 * `DELETE /templates/:id` never stores the id.
 */
export function recordPlanGateRejection(input: RecordPlanGateRejectionInput): void {
  const d = analyticsDb();
  d.prepare(
    `INSERT INTO plan_gate_rejections (id, feature, plan, method, endpoint, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(crypto.randomUUID(), input.feature, input.plan, input.method, input.endpoint, nowIso());
}

export interface PlanGateRejectionRow {
  feature: string;
  plan: string;
  method: string;
  endpoint: string;
  rejections: number;
}

/** Refusals in the window, grouped by feature, plan and endpoint. */
export function getPlanGateRejections(days: number, feature?: string): PlanGateRejectionRow[] {
  const d = analyticsDb();
  const since = `-${days} days`;
  const where = feature
    ? `WHERE created_at >= datetime('now', ?) AND feature = ?`
    : `WHERE created_at >= datetime('now', ?)`;
  const params = feature ? [since, feature] : [since];

  return d
    .prepare(
      `SELECT feature, plan, method, endpoint, COUNT(*) AS rejections
       FROM plan_gate_rejections
       ${where}
       GROUP BY feature, plan, method, endpoint
       ORDER BY rejections DESC, feature, plan`,
    )
    .all(...params) as PlanGateRejectionRow[];
}

// ─── Upgrade clicks ──────────────────────────────────────────

/**
 * What happened to the buyer after they clicked. Stable event-schema values —
 * do not rename, a renamed outcome silently destroys the historical funnel.
 *
 *  - `to_stripe`           — we handed them a real Payment Link. The sale is live.
 *  - `bounced_no_link`     — the plan is sellable in principle but its Payment
 *                            Link is unset, so they were returned to /pricing/.
 *                            A non-zero count here is a revenue outage.
 *  - `bounced_unknown_plan` — the URL named a plan that does not exist, i.e. a
 *                            broken CTA somewhere in published content.
 */
export type UpgradeClickOutcome = 'to_stripe' | 'bounced_no_link' | 'bounced_unknown_plan';

export interface UpgradeClickRecord {
  id: string;
  plan: string;
  outcome: UpgradeClickOutcome;
  user_id: string | null;
  visitor_hash: string;
  source: string;
  referrer_host: string | null;
  referrer_path: string | null;
  created_at: string;
}

export interface RecordUpgradeClickInput {
  /** A known plan slug, or the sanitised segment for `bounced_unknown_plan`. */
  plan: string;
  outcome: UpgradeClickOutcome;
  /** `users.id` when `oge_session` resolved, else null for an anonymous click. */
  userId: string | null;
  visitorHash: string;
  /** Classified source, or null when the referrer is our own site. */
  source: string | null;
  referrerHost: string | null;
  /** Normalised path of the referring page, same-origin only — the CTA surface. */
  referrerPath: string | null;
}

/**
 * Append one upgrade click (ATY-497).
 *
 * This is the only row written anywhere for the highest-intent event in the
 * funnel: `GET /upgrade/:plan` answers a 302, so `pageViewTracking()` cannot see
 * it — it is mounted below the route and records successful HTML GETs only.
 *
 * Nothing identifying is stored. The visitor hash is the daily-salted one from
 * identifyVisitor(), never a raw IP or user agent; `referrer_path` is the same
 * query-stripped path shape that `page_views.path` already holds; and no Stripe
 * `price_`/Payment Link id is stored, so the published-output grep stays at 0.
 */
export function recordUpgradeClick(input: RecordUpgradeClickInput): UpgradeClickRecord {
  const d = analyticsDb();

  // Clicking Upgrade on our own /pricing/ page is internal navigation, so
  // classifySource() returns null. Inherit the source that brought the visitor
  // to the site instead — "which channel buys" is the question being asked.
  const inherited = input.source ? null : findLastPageViewByVisitor(input.visitorHash);

  const row: UpgradeClickRecord = {
    id: crypto.randomUUID(),
    plan: input.plan,
    outcome: input.outcome,
    user_id: input.userId,
    visitor_hash: input.visitorHash,
    source: input.source ?? inherited?.source ?? 'direct',
    referrer_host: input.referrerHost,
    referrer_path: input.referrerPath,
    created_at: nowIso(),
  };

  d.prepare(`
    INSERT INTO upgrade_clicks (id, plan, outcome, user_id, visitor_hash, source, referrer_host, referrer_path, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.plan,
    row.outcome,
    row.user_id,
    row.visitor_hash,
    row.source,
    row.referrer_host,
    row.referrer_path,
    row.created_at,
  );

  return row;
}

export interface UpgradeClickRow {
  plan: string;
  outcome: UpgradeClickOutcome;
  clicks: number;
  visitors: number;
  signedIn: number;
  anonymous: number;
}

export interface UpgradeClickSurfaceRow {
  /** Same-origin referring page, or `unknown` when the browser sent no referrer. */
  surface: string;
  clicks: number;
  toStripe: number;
}

export interface UpgradeClickStats {
  clicks: number;
  toStripe: number;
  bouncedNoLink: number;
  bouncedUnknownPlan: number;
  byPlanAndOutcome: UpgradeClickRow[];
  bySource: Record<string, number>;
  bySurface: UpgradeClickSurfaceRow[];
}

/**
 * Upgrade clicks in the window, split by plan and outcome.
 *
 * The outcome split is the point: `clicks` alone cannot tell a healthy funnel
 * from one where every €99 buyer is being bounced back to the pricing page.
 */
export function getUpgradeClicks(days: number): UpgradeClickStats {
  const d = analyticsDb();
  const since = `-${days} days`;

  const byPlanAndOutcome = d
    .prepare(
      `SELECT plan,
              outcome,
              COUNT(*) AS clicks,
              COUNT(DISTINCT visitor_hash) AS visitors,
              SUM(CASE WHEN user_id IS NULL THEN 0 ELSE 1 END) AS signedIn
       FROM upgrade_clicks
       WHERE created_at >= datetime('now', ?)
       GROUP BY plan, outcome
       ORDER BY clicks DESC, plan, outcome`,
    )
    .all(since) as { plan: string; outcome: UpgradeClickOutcome; clicks: number; visitors: number; signedIn: number }[];

  const bySource = d
    .prepare(
      `SELECT source, COUNT(*) AS clicks
       FROM upgrade_clicks
       WHERE created_at >= datetime('now', ?)
       GROUP BY source
       ORDER BY clicks DESC`,
    )
    .all(since) as { source: string; clicks: number }[];

  const bySurface = d
    .prepare(
      `SELECT COALESCE(referrer_path, 'unknown') AS surface,
              COUNT(*) AS clicks,
              SUM(CASE WHEN outcome = 'to_stripe' THEN 1 ELSE 0 END) AS toStripe
       FROM upgrade_clicks
       WHERE created_at >= datetime('now', ?)
       GROUP BY surface
       ORDER BY clicks DESC, surface`,
    )
    .all(since) as UpgradeClickSurfaceRow[];

  const rows: UpgradeClickRow[] = byPlanAndOutcome.map((r) => ({
    plan: r.plan,
    outcome: r.outcome,
    clicks: r.clicks,
    visitors: r.visitors,
    signedIn: r.signedIn ?? 0,
    anonymous: r.clicks - (r.signedIn ?? 0),
  }));

  const totalFor = (outcome: UpgradeClickOutcome) =>
    rows.filter((r) => r.outcome === outcome).reduce((sum, r) => sum + r.clicks, 0);

  return {
    clicks: rows.reduce((sum, r) => sum + r.clicks, 0),
    toStripe: totalFor('to_stripe'),
    bouncedNoLink: totalFor('bounced_no_link'),
    bouncedUnknownPlan: totalFor('bounced_unknown_plan'),
    byPlanAndOutcome: rows,
    bySource: Object.fromEntries(bySource.map((r) => [r.source, r.clicks])),
    bySurface: bySurface.map((r) => ({ surface: r.surface, clicks: r.clicks, toStripe: r.toStripe ?? 0 })),
  };
}

// ─── Retention ───────────────────────────────────────────────

/**
 * Drop page views and upgrade clicks past the retention window, plus salts we
 * can no longer use.
 *
 * Upgrade clicks follow the same window as page views rather than being kept
 * forever: both carry a visitor hash, so one rule covers both and there is no
 * second retention promise to keep straight. The weekly report reads a 30-day
 * window, so 180 days is far more history than it consumes.
 */
export function purgeOldAnalytics(retentionDays = PAGE_VIEW_RETENTION_DAYS): {
  pageViews: number;
  upgradeClicks: number;
  salts: number;
} {
  const d = analyticsDb();
  const pageViews = d
    .prepare(`DELETE FROM page_views WHERE created_at < datetime('now', ?)`)
    .run(`-${retentionDays} days`).changes;
  const upgradeClicks = d
    .prepare(`DELETE FROM upgrade_clicks WHERE created_at < datetime('now', ?)`)
    .run(`-${retentionDays} days`).changes;
  const salts = d.prepare(`DELETE FROM analytics_salts WHERE day < date('now', '-2 days')`).run().changes;
  return { pageViews, upgradeClicks, salts };
}
