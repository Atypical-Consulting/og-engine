import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { normalizeEmail } from '../utils/email';
import { syntheticEmailSql } from '../utils/synthetic-email';
import { openDatabase, type SqliteDatabase } from './sqlite';

export type Plan = 'free' | 'starter' | 'pro' | 'scale';

export const PLAN_LIMITS: Record<Plan, number> = {
  free: 500,
  starter: 10_000,
  pro: 50_000,
  scale: 200_000,
};

export interface ApiKeyRecord {
  id: string;
  key: string;
  email: string;
  user_id: string | null;
  created_at: string;
  active: number;
}

export interface UserRecord {
  id: string;
  email: string;
  plan: Plan;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  calls_limit: number;
  calls_used: number;
  period_start: string;
  created_at: string;
  active: number;
  /** Lifecycle status of the last subscription event applied to this user. */
  stripe_subscription_status: string | null;
  /** `event.created` (unix seconds) of that event; the ordering watermark. */
  stripe_event_created: number | null;
  /**
   * `event.created` (unix seconds) of the `invoice.paid` that opened the
   * current quota period, or null if no invoice has ever opened one.
   *
   * The renewal-boundary watermark. It is the only thing that tells a
   * mid-period downgrade — which must be deferred (ATY-337) — from one Stripe
   * generated for a period this account has already been billed for.
   */
  period_event_created: number | null;
}

export interface SessionRecord {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token: string;
  expires_at: string;
  created_at: string;
}

export interface MagicLinkRecord {
  id: string;
  email: string;
  token_hash: string;
  expires_at: string;
  used: number;
  created_at: string;
}

/**
 * One anonymous checkout, waiting to be handed back its account (ATY-562).
 *
 * `user_id` is null until the paid webhook binds it, so the presence of a row
 * means "someone started checkout", never "someone paid".
 */
export interface CheckoutClaimRecord {
  id: string;
  token_hash: string;
  user_id: string | null;
  expires_at: string;
  used: number;
  created_at: string;
}

export interface RenderHistoryRecord {
  id: string;
  user_id: string;
  api_key_id: string | null;
  endpoint: string;
  request_payload: string;
  format: string;
  template: string | null;
  render_time_ms: number | null;
  created_at: string;
}

export interface ErrorLogRecord {
  id: string;
  created_at: string;
  method: string;
  path: string;
  status: number;
  message: string;
  stack: string | null;
  request_id: string | null;
}

let db: SqliteDatabase | null = null;

export function getDb(): SqliteDatabase {
  if (!db) {
    const raw = process.env.DATABASE_URL?.replace('file:', '') ?? join(process.cwd(), 'data', 'og-engine.db');
    const opened = openDatabase(raw);
    // Assign only after migrate() succeeds. Caching a half-migrated handle hides
    // the failure behind a generic 500 on the next request instead of retrying
    // (and is exactly how ATY-78 stayed invisible for so long).
    migrate(opened);
    db = opened;
  }
  return db;
}

function migrate(d: SqliteDatabase): void {
  createTables(d);
  // Must run before createIndexes(): an index over a column that a legacy
  // database is missing aborts the whole migration part-way through.
  convergeSchema(d);
  createIndexes(d);
}

function createTables(d: SqliteDatabase): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      plan TEXT NOT NULL DEFAULT 'free',
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      calls_limit INTEGER NOT NULL DEFAULT 500,
      calls_used INTEGER NOT NULL DEFAULT 0,
      period_start TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      key TEXT UNIQUE NOT NULL,
      email TEXT NOT NULL,
      user_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS render_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
      endpoint TEXT NOT NULL,
      request_payload TEXT NOT NULL DEFAULT '{}',
      format TEXT NOT NULL,
      template TEXT,
      render_time_ms REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS custom_templates (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL,
      name TEXT NOT NULL,
      definition TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL,
      url TEXT NOT NULL,
      render_config TEXT NOT NULL,
      secret TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      csrf_token TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS magic_links (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Checkout claims (ATY-562). A visitor who buys while logged out has no
    -- session and no password, so the account the webhook provisions for them
    -- is otherwise reachable only through the magic-link sender. One row is
    -- minted per anonymous /upgrade/:plan hop and redeemed once, on return.
    --
    -- The split between the two columns is the whole security model:
    --   * id is the PUBLIC half. It travels to Stripe as client_reference_id
    --     and comes back in the webhook payload. It is not a credential and
    --     grants nothing on its own.
    --   * token_hash is sha256 of the SECRET half, which exists only in the
    --     buyer's oge_claim cookie. Redemption needs both.
    --
    -- user_id stays NULL until a paid checkout.session.completed binds it, so an
    -- unpaid claim can never mint a session. See src/api/checkout-claim.ts.
    CREATE TABLE IF NOT EXISTS checkout_claims (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS error_log (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER NOT NULL,
      message TEXT NOT NULL,
      stack TEXT,
      request_id TEXT
    );
  `);
}

function createIndexes(d: SqliteDatabase): void {
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
    CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(key);
    CREATE INDEX IF NOT EXISTS idx_api_keys_email ON api_keys(email);
    CREATE INDEX IF NOT EXISTS idx_render_history_user_id ON render_history(user_id);
    CREATE INDEX IF NOT EXISTS idx_render_history_created_at ON render_history(created_at);
    CREATE INDEX IF NOT EXISTS idx_custom_templates_api_key ON custom_templates(api_key_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_templates_name_owner ON custom_templates(api_key_id, name);
    CREATE INDEX IF NOT EXISTS idx_webhooks_api_key ON webhooks(api_key_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_magic_links_token_hash ON magic_links(token_hash);
    CREATE INDEX IF NOT EXISTS idx_magic_links_email ON magic_links(email);
    CREATE INDEX IF NOT EXISTS idx_checkout_claims_token_hash ON checkout_claims(token_hash);
    CREATE INDEX IF NOT EXISTS idx_error_log_created_at ON error_log(created_at DESC);

    -- Processed-event ledger for Stripe webhooks. Stripe retries deliveries, so
    -- every delivery is claimed by its event id before anything is provisioned
    -- and a second delivery of the same id is a no-op. See claimStripeEvent.
    CREATE TABLE IF NOT EXISTS stripe_events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      created INTEGER NOT NULL DEFAULT 0,
      processed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_stripe_events_processed_at ON stripe_events(processed_at);

    -- Paid events we answered without provisioning anybody. The webhook logs
    -- every one of these, but Fly's log retention is shorter than the window in
    -- which a charged customer notices they got nothing, so the log alone is not
    -- a recovery path. event_id is the primary key, so a Stripe retry of the
    -- same delivery converges on one row instead of duplicating it.
    -- Deliberately holds no email: the row is for replaying provisioning, and
    -- the account address is recoverable from Stripe against the customer id.
    CREATE TABLE IF NOT EXISTS orphaned_stripe_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      price_id TEXT,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_orphaned_stripe_events_created_at ON orphaned_stripe_events(created_at DESC);
  `);

  // Ordering watermark for subscription-lifecycle events. Stripe does not
  // guarantee ordering, so a retried `updated` must not undo a `deleted`.
  //
  // `period_event_created` is the same idea one level down: the renewal
  // boundary itself, so a downgrade can tell "mid-period, defer the quota drop"
  // from "the new period is already paid for, apply it" (ATY-337).
  //
  // Rollback path: all three columns are nullable and additive, and no code
  // outside applySubscriptionTransition()/resetUsage() reads them, so reverting
  // the commit is a complete rollback — an older binary ignores the columns and
  // the extra table. To also drop the schema (SQLite >= 3.35, shipped in Bun and
  // better-sqlite3):
  //   DROP TABLE IF EXISTS stripe_events;
  //   DROP TABLE IF EXISTS orphaned_stripe_events;
  //   ALTER TABLE users DROP COLUMN stripe_subscription_status;
  //   ALTER TABLE users DROP COLUMN stripe_event_created;
  //   ALTER TABLE users DROP COLUMN period_event_created;
  addColumnIfMissing(d, 'users', 'stripe_subscription_status', 'TEXT');
  addColumnIfMissing(d, 'users', 'stripe_event_created', 'INTEGER');
  addColumnIfMissing(d, 'users', 'period_event_created', 'INTEGER');
  enforceEmailCaseInsensitivity(d);
}

/**
 * Makes `users.email` case-insensitively unique and indexes the other email
 * lookups for NOCASE comparison.
 *
 * SQLite cannot add `COLLATE NOCASE` to an existing column without rewriting
 * the whole table, so the guarantee is expressed as an index instead: one
 * statement to add, one `DROP INDEX` to roll back, and no table rewrite on a
 * live Fly volume.
 *
 * The unique index is deliberately non-fatal. A database that already contains
 * case-variant duplicate rows would otherwise crash the process on boot, which
 * turns a billing bug into an outage. Normalisation in the helpers below already
 * stops new splits; `bun run scripts/merge-duplicate-emails.ts` merges the
 * historical ones, after which this index is created on the next boot.
 */
function enforceEmailCaseInsensitivity(d: SqliteDatabase): void {
  // api_keys.email is intentionally not unique — one account may hold several keys.
  d.exec('CREATE INDEX IF NOT EXISTS idx_api_keys_email_nocase ON api_keys(email COLLATE NOCASE);');
  d.exec('CREATE INDEX IF NOT EXISTS idx_magic_links_email_nocase ON magic_links(email COLLATE NOCASE);');

  try {
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_nocase ON users(email COLLATE NOCASE);');
  } catch (err) {
    // Message only: this fires on every boot until the merge runs, and a full
    // stack trace here buries the one actionable line in the log.
    console.error(
      '[db] could not create idx_users_email_nocase — users.email holds case-variant duplicates, ' +
        'so a paying customer may be split across two rows. Run ' +
        '`bun run scripts/merge-duplicate-emails.ts` for the count, then `--apply` to merge, then restart. ' +
        `Cause: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function addColumnIfMissing(d: SqliteDatabase, table: string, column: string, definition: string): void {
  const columns = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (columns.some((col) => col.name === column)) return;
  d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// ─── Schema convergence ──────────────────────────────────────
//
// `CREATE TABLE IF NOT EXISTS` is a silent no-op against a table that already
// exists in an older shape, so a long-lived volume never picks up columns added
// after it was created. These migrations bring such a database up to the
// declared schema. They are idempotent and safe to run on every boot.

/**
 * Columns that may be absent from a table created by an older build, keyed by
 * table. Each value is the `ALTER TABLE … ADD COLUMN` type fragment, so every
 * one must be nullable or carry a constant default — SQLite refuses to add a
 * NOT NULL column without a default to a table that already holds rows.
 *
 * Drift that cannot be repaired additively is handled by
 * rebuildLegacyApiKeys() below.
 */
const ADDITIVE_COLUMNS: Record<string, Record<string, string>> = {
  users: {
    stripe_customer_id: 'TEXT',
    stripe_subscription_id: 'TEXT',
    calls_limit: 'INTEGER NOT NULL DEFAULT 500',
    calls_used: 'INTEGER NOT NULL DEFAULT 0',
    active: 'INTEGER NOT NULL DEFAULT 1',
  },
  api_keys: {
    user_id: 'TEXT REFERENCES users(id)',
    active: 'INTEGER NOT NULL DEFAULT 1',
  },
  render_history: {
    request_payload: "TEXT NOT NULL DEFAULT '{}'",
    render_time_ms: 'REAL',
  },
};

function columnNames(d: SqliteDatabase, table: string): string[] {
  // `table` is always a literal from our own schema declarations, never input.
  const rows = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.map((r) => r.name);
}

function convergeSchema(d: SqliteDatabase): void {
  rebuildLegacyApiKeys(d);

  for (const [table, columns] of Object.entries(ADDITIVE_COLUMNS)) {
    const existing = new Set(columnNames(d, table));
    if (existing.size === 0) continue; // table absent entirely — createTables() owns it
    for (const [column, type] of Object.entries(columns)) {
      if (existing.has(column)) continue;
      console.warn(`[db] migrating: ALTER TABLE ${table} ADD COLUMN ${column}`);
      d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
}

/**
 * Repairs an `api_keys` table created before quotas moved to the `users` table
 * (commit d20d486). That shape carries the per-key plan/quota/Stripe columns,
 * has no `user_id`, and declares `period_start TEXT NOT NULL` with no default —
 * so the current INSERT cannot satisfy it and every signup 500s (ATY-78).
 *
 * SQLite cannot drop a NOT NULL constraint in place, so this is the standard
 * rebuild: back the table up, carry each key's quota state over to a `users`
 * row, then recreate `api_keys` in the canonical shape with `user_id` linked.
 * The `api_keys_backup_aty78` table is the rollback path and is left in place.
 */
function rebuildLegacyApiKeys(d: SqliteDatabase): void {
  const columns = columnNames(d, 'api_keys');
  if (columns.length === 0) return; // freshly created by createTables()
  const isLegacy = !columns.includes('user_id') || columns.includes('period_start');
  if (!isLegacy) return;

  console.warn('[db] migrating: rebuilding legacy api_keys table (ATY-78)');

  const has = (c: string) => columns.includes(c);
  const legacyKeys = d.prepare('SELECT * FROM api_keys').all() as Record<string, unknown>[];

  // Foreign keys must be off around a drop/rename, and PRAGMA is a no-op inside
  // a transaction — so toggle it outside the transaction boundary.
  d.exec('PRAGMA foreign_keys=OFF');
  d.exec('BEGIN');
  try {
    d.exec('CREATE TABLE IF NOT EXISTS api_keys_backup_aty78 AS SELECT * FROM api_keys');

    // Carry each distinct email's quota state across to a users row. Earliest
    // key wins when one address has several, so plan/usage come from the
    // account's original record rather than an arbitrary one.
    const byEmail = new Map<string, Record<string, unknown>>();
    for (const row of [...legacyKeys].sort((a, b) =>
      String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
    )) {
      const email = String(row.email ?? '');
      if (email && !byEmail.has(email)) byEmail.set(email, row);
    }

    const insertUser = d.prepare(`
      INSERT OR IGNORE INTO users (id, email, plan, stripe_customer_id, stripe_subscription_id, calls_limit, calls_used, period_start, created_at, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [email, row] of byEmail) {
      const plan = (has('plan') ? (row.plan as Plan) : 'free') ?? 'free';
      insertUser.run(
        crypto.randomUUID(),
        email,
        plan,
        has('stripe_customer_id') ? (row.stripe_customer_id ?? null) : null,
        has('stripe_subscription_id') ? (row.stripe_subscription_id ?? null) : null,
        has('calls_limit') ? (row.calls_limit ?? PLAN_LIMITS[plan]) : PLAN_LIMITS[plan],
        has('calls_used') ? (row.calls_used ?? 0) : 0,
        (has('period_start') ? (row.period_start as string) : null) ?? new Date().toISOString(),
        (row.created_at as string) ?? new Date().toISOString(),
        has('active') ? (row.active ?? 1) : 1,
      );
    }

    d.exec(`
      CREATE TABLE api_keys_aty78_new (
        id TEXT PRIMARY KEY,
        key TEXT UNIQUE NOT NULL,
        email TEXT NOT NULL,
        user_id TEXT REFERENCES users(id),
        created_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );

      INSERT INTO api_keys_aty78_new (id, key, email, user_id, created_at, active)
      SELECT ak.id, ak.key, ak.email, ${has('user_id') ? 'COALESCE(ak.user_id, u.id)' : 'u.id'}, ak.created_at, ${has('active') ? 'ak.active' : '1'}
      FROM api_keys ak
      LEFT JOIN users u ON u.email = ak.email;

      DROP TABLE api_keys;
      ALTER TABLE api_keys_aty78_new RENAME TO api_keys;
    `);

    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  } finally {
    d.exec('PRAGMA foreign_keys=ON');
  }

  console.warn(`[db] migrated ${legacyKeys.length} legacy api_keys row(s); backup kept in api_keys_backup_aty78`);
}

// ─── User CRUD ───────────────────────────────────────────────

export function createUser(email: string, plan: Plan = 'free'): UserRecord {
  const d = getDb();
  const record: UserRecord = {
    id: crypto.randomUUID(),
    email: normalizeEmail(email),
    plan,
    stripe_customer_id: null,
    stripe_subscription_id: null,
    calls_limit: PLAN_LIMITS[plan],
    calls_used: 0,
    period_start: new Date().toISOString(),
    created_at: new Date().toISOString(),
    active: 1,
    stripe_subscription_status: null,
    stripe_event_created: null,
    period_event_created: null,
  };

  d.prepare(`
    INSERT INTO users (id, email, plan, stripe_customer_id, stripe_subscription_id, calls_limit, calls_used, period_start, created_at, active, stripe_subscription_status, stripe_event_created, period_event_created)
    VALUES ($id, $email, $plan, $stripe_customer_id, $stripe_subscription_id, $calls_limit, $calls_used, $period_start, $created_at, $active, $stripe_subscription_status, $stripe_event_created, $period_event_created)
  `).run(record);

  return record;
}

/**
 * Resolves an account from an email, ignoring case and surrounding whitespace.
 *
 * `COLLATE NOCASE` rather than a plain `=` on the normalized value, so a row
 * written before normalisation shipped is still found. `ORDER BY created_at` is
 * what makes the result deterministic on a database that still holds a split
 * pair: the original account the developer logs into wins, not the orphan.
 */
export function findUserByEmail(email: string): UserRecord | null {
  const d = getDb();
  return (
    (d
      .prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE ORDER BY created_at ASC LIMIT 1')
      .get(normalizeEmail(email)) as UserRecord) ?? null
  );
}

export function findUserById(id: string): UserRecord | null {
  const d = getDb();
  return (d.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRecord) ?? null;
}

// ─── API Key CRUD ────────────────────────────────────────────

export function generateApiKey(): string {
  return `oge_sk_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function createApiKey(userId: string): ApiKeyRecord {
  const d = getDb();
  const user = findUserById(userId);
  if (!user) {
    throw new Error(`User not found: ${userId}`);
  }
  const record: ApiKeyRecord = {
    id: crypto.randomUUID(),
    key: generateApiKey(),
    email: user.email,
    user_id: userId,
    created_at: new Date().toISOString(),
    active: 1,
  };

  d.prepare(`
    INSERT INTO api_keys (id, key, email, user_id, created_at, active)
    VALUES ($id, $key, $email, $user_id, $created_at, $active)
  `).run(record);

  return record;
}

export function findApiKeyByKey(key: string): ApiKeyRecord | null {
  const d = getDb();
  return (d.prepare('SELECT * FROM api_keys WHERE key = ?').get(key) as ApiKeyRecord) ?? null;
}

export function findApiKeyByEmail(email: string): ApiKeyRecord | null {
  const d = getDb();
  return (
    (d
      .prepare('SELECT * FROM api_keys WHERE email = ? COLLATE NOCASE AND active = 1 ORDER BY created_at ASC LIMIT 1')
      .get(normalizeEmail(email)) as ApiKeyRecord) ?? null
  );
}

export function linkApiKeysToUser(email: string, userId: string): number {
  const d = getDb();
  const result = d
    .prepare('UPDATE api_keys SET user_id = ? WHERE email = ? COLLATE NOCASE AND user_id IS NULL')
    .run(userId, normalizeEmail(email));
  return result.changes;
}

export function findUserByApiKey(apiKeyId: string): UserRecord | null {
  const d = getDb();
  const key = d.prepare('SELECT * FROM api_keys WHERE id = ?').get(apiKeyId) as ApiKeyRecord | null;
  if (!key?.user_id) return null;
  return findUserById(key.user_id);
}

export function listApiKeysByUserId(userId: string): ApiKeyRecord[] {
  const d = getDb();
  return d
    .prepare('SELECT * FROM api_keys WHERE user_id = ? AND active = 1 ORDER BY created_at DESC')
    .all(userId) as ApiKeyRecord[];
}

export function deactivateApiKey(id: string): void {
  const d = getDb();
  d.prepare('UPDATE api_keys SET active = 0 WHERE id = ?').run(id);
}

export function regenerateApiKey(id: string): ApiKeyRecord {
  const d = getDb();
  const newKey = generateApiKey();
  d.prepare('UPDATE api_keys SET key = ? WHERE id = ?').run(newKey, id);
  return d.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as ApiKeyRecord;
}

export function findUserByStripeSubscription(subscriptionId: string): UserRecord | null {
  const d = getDb();
  return (
    (d
      .prepare('SELECT * FROM users WHERE stripe_subscription_id = ? AND active = 1')
      .get(subscriptionId) as UserRecord) ?? null
  );
}

/**
 * The account a Stripe customer id belongs to.
 *
 * Needed by the refund branch and nothing else: `charge.refunded` carries a
 * customer but, since API v2025-x, no `invoice` — so the subscription id the
 * rest of this module joins on is not reachable from the event at all. The
 * customer id is the only link back to an account that does not cost a second
 * Stripe round-trip.
 *
 * A customer with two active accounts cannot happen through the normal path
 * (`updateStripeInfo` writes the id onto exactly one row), but if it ever did,
 * `LIMIT 1` would silently pick one. Deliberately ordered so the pick is at
 * least stable and the caller's log names the id that was matched.
 */
export function findUserByStripeCustomer(customerId: string): UserRecord | null {
  const d = getDb();
  return (
    (d
      .prepare('SELECT * FROM users WHERE stripe_customer_id = ? AND active = 1 ORDER BY created_at ASC LIMIT 1')
      .get(customerId) as UserRecord) ?? null
  );
}

/**
 * Charges `renders` against the user's monthly quota.
 *
 * The meter is per *render*, not per request — that is what pricing.mdx sells
 * and what PLAN_LIMITS above counts. A single /render/batch request can deliver
 * up to 50 renders, so callers must pass the number of images actually produced
 * (ATY-247). A count of 0 is a no-op rather than an error: a batch in which
 * every item failed returns 400 and owes nothing.
 */
export function incrementUsage(userId: string, renders = 1): void {
  if (!Number.isInteger(renders) || renders < 0) {
    throw new Error(`incrementUsage: renders must be a non-negative integer, got ${renders}`);
  }
  if (renders === 0) return;
  const d = getDb();
  d.prepare('UPDATE users SET calls_used = calls_used + ? WHERE id = ?').run(renders, userId);
}

export function updatePlan(userId: string, plan: Plan): void {
  const d = getDb();
  d.prepare('UPDATE users SET plan = ?, calls_limit = ? WHERE id = ?').run(plan, PLAN_LIMITS[plan], userId);
}

/**
 * Opens a fresh quota period on a paid invoice: clears the meter and re-derives
 * `calls_limit` from the plan the account is actually on.
 *
 * Re-deriving the limit here is what makes a deferred downgrade finally land.
 * `applySubscriptionTransition` keeps the old, higher ceiling on a mid-period
 * step-down so the customer is not 429'd on capacity they already paid for
 * (ATY-337); `invoice.paid` is the boundary at which the lower ceiling is
 * genuinely owed, so this is the one place that lowers it.
 *
 * `eventCreated` is the Stripe timestamp of that invoice. It is recorded so a
 * `customer.subscription.updated` arriving *after* the boundary — Stripe does
 * not order the two — can see that the period it would have deferred into has
 * already been billed, and apply its drop immediately instead. `MAX` so a
 * replayed older invoice cannot walk the watermark backwards.
 */
export function resetUsage(userId: string, eventCreated = 0): void {
  const d = getDb();
  const row = d.prepare('SELECT plan FROM users WHERE id = ?').get(userId) as { plan: Plan } | undefined;
  if (!row) return;
  d.prepare(
    `UPDATE users
        SET calls_used = 0,
            period_start = ?,
            calls_limit = ?,
            period_event_created = MAX(COALESCE(period_event_created, 0), ?)
      WHERE id = ?`,
  ).run(new Date().toISOString(), PLAN_LIMITS[row.plan], eventCreated, userId);
}

export function resetFreeQuotas(): number {
  const d = getDb();
  const result = d
    .prepare('UPDATE users SET calls_used = 0, period_start = ? WHERE plan = ? AND active = 1')
    .run(new Date().toISOString(), 'free');
  return result.changes;
}

export function updateStripeInfo(userId: string, customerId: string, subscriptionId: string): void {
  const d = getDb();
  d.prepare('UPDATE users SET stripe_customer_id = ?, stripe_subscription_id = ? WHERE id = ?').run(
    customerId,
    subscriptionId,
    userId,
  );
}

// ─── Stripe Webhook Idempotency ──────────────────────────────

export interface StripeEventRecord {
  id: string;
  type: string;
  created: number;
  processed_at: string;
}

/**
 * Terminal statuses. Once a subscription reaches one, a non-terminal event that
 * is not strictly newer must not resurrect the paid plan.
 *
 * The test is "does this status entitle the customer to the paid tier", not
 * "is this subscription over": `unpaid` and `paused` both end entitlement while
 * leaving the subscription recoverable, and a same-second `active` event must
 * not win against either. `refunded` is ours, not Stripe's — no subscription
 * status corresponds to a refunded charge, and the one place that writes it
 * says so (ATY-23). Losing a paid plan we should have kept is recoverable by
 * the next event Stripe sends; handing out a paid plan for free is not.
 */
const TERMINAL_SUBSCRIPTION_STATUSES = new Set(['canceled', 'unpaid', 'paused', 'refunded']);

/**
 * Claim a Stripe event id before provisioning anything.
 *
 * Returns `true` when this delivery is the first for that id and the caller
 * should process it, `false` when the id is already in the ledger — i.e. a
 * Stripe retry, which must be a no-op. The `INSERT OR IGNORE` is the atomic
 * gate: SQLite serialises writers, so two concurrent deliveries of the same
 * event cannot both win.
 *
 * The claim is written *before* the state change rather than inside a
 * transaction with it, because provisioning awaits the Stripe API and holding a
 * SQLite write transaction across an await would block every other writer.
 * A caller whose processing fails must call `releaseStripeEvent` so Stripe's
 * retry can try again.
 */
export function claimStripeEvent(id: string, type: string, created: number): boolean {
  const d = getDb();
  const result = d
    .prepare('INSERT OR IGNORE INTO stripe_events (id, type, created, processed_at) VALUES (?, ?, ?, ?)')
    .run(id, type, created, new Date().toISOString());
  return result.changes === 1;
}

/** Release a claim so a Stripe retry of the same event id is processed again. */
export function releaseStripeEvent(id: string): void {
  const d = getDb();
  d.prepare('DELETE FROM stripe_events WHERE id = ?').run(id);
}

export function findStripeEvent(id: string): StripeEventRecord | null {
  const d = getDb();
  return (d.prepare('SELECT * FROM stripe_events WHERE id = ?').get(id) as StripeEventRecord) ?? null;
}

// ─── Orphaned Stripe Events ──────────────────────────────────

/**
 * Why a paid event could not be provisioned. One value per branch in
 * `src/api/webhooks.ts` that answers Stripe without creating an entitlement, so
 * a row says which code path to replay and not merely that something failed.
 */
export type OrphanedStripeEventReason =
  | 'missing_subscription'
  | 'missing_email'
  | 'unknown_price_id'
  | 'unresolved_account';

export interface OrphanedStripeEventRecord {
  event_id: string;
  event_type: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  price_id: string | null;
  reason: OrphanedStripeEventReason;
  created_at: string;
}

export interface OrphanedStripeEventInput {
  eventId: string;
  eventType: string;
  reason: OrphanedStripeEventReason;
  customerId?: string | null;
  subscriptionId?: string | null;
  priceId?: string | null;
}

/**
 * Persist a paid event we could not provision, so it is recoverable after the
 * logs have rolled.
 *
 * `INSERT OR IGNORE` on the `event_id` primary key makes this safe to call from
 * a retried delivery: the unmapped-price branch answers non-2xx on purpose, so
 * Stripe will re-deliver that event and reach this call again. First write wins
 * and the row keeps the timestamp of the first failure, which is the one that
 * matters when reconstructing what the customer experienced.
 *
 * Never store the customer's email. The customer id and subscription id are
 * enough to replay provisioning against Stripe, and this table is read through
 * an ops endpoint rather than by the account's owner.
 *
 * Returns `true` when this call wrote the row (i.e. first observation).
 */
export function recordOrphanedStripeEvent(input: OrphanedStripeEventInput): boolean {
  if (!input.eventId) return false;
  const d = getDb();
  const result = d
    .prepare(
      `INSERT OR IGNORE INTO orphaned_stripe_events
         (event_id, event_type, stripe_customer_id, stripe_subscription_id, price_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.eventId,
      input.eventType,
      input.customerId ?? null,
      input.subscriptionId ?? null,
      input.priceId ?? null,
      input.reason,
      new Date().toISOString(),
    );
  return result.changes === 1;
}

export function findOrphanedStripeEvent(eventId: string): OrphanedStripeEventRecord | null {
  const d = getDb();
  return (
    (d.prepare('SELECT * FROM orphaned_stripe_events WHERE event_id = ?').get(eventId) as OrphanedStripeEventRecord) ??
    null
  );
}

export function listOrphanedStripeEvents(limit = 20): OrphanedStripeEventRecord[] {
  const d = getDb();
  return d
    .prepare('SELECT * FROM orphaned_stripe_events ORDER BY rowid DESC LIMIT ?')
    .all(limit) as OrphanedStripeEventRecord[];
}

export function countOrphanedStripeEvents(): number {
  const d = getDb();
  const row = d.prepare('SELECT COUNT(*) AS count FROM orphaned_stripe_events').get() as { count: number };
  return row.count;
}

/**
 * Apply a subscription-lifecycle transition, ignoring events that are older
 * than the last one already applied to this user.
 *
 * Stripe does not guarantee delivery order, so a retried `customer.subscription.updated`
 * can land after `customer.subscription.deleted` and would otherwise put a
 * cancelled customer back on a paid plan. Entitlement has to converge on the
 * newest event, not the last one to arrive.
 *
 * The plan label always follows the event. The *quota ceiling* does not: see
 * `deferredCallsLimit` below for why a mid-period step-down keeps the old one.
 *
 * Returns `false` when the event was stale and nothing was written.
 */
export function applySubscriptionTransition(
  userId: string,
  opts: { plan: Plan; status: string; eventCreated: number },
): boolean {
  const d = getDb();
  const row = d
    .prepare(
      `SELECT stripe_subscription_status AS status,
              stripe_event_created AS created,
              calls_limit AS callsLimit,
              period_event_created AS periodCreated
         FROM users WHERE id = ?`,
    )
    .get(userId) as
    | { status: string | null; created: number | null; callsLimit: number; periodCreated: number | null }
    | undefined;
  if (!row) return false;

  const lastApplied = row.created ?? 0;
  if (opts.eventCreated < lastApplied) return false;
  // Same timestamp (or both missing, as in a replayed test fixture): a terminal
  // status wins over a non-terminal one. Losing a paid plan we should have kept
  // is recoverable; handing out a paid plan for free is not.
  if (
    opts.eventCreated === lastApplied &&
    row.status !== null &&
    TERMINAL_SUBSCRIPTION_STATUSES.has(row.status) &&
    !TERMINAL_SUBSCRIPTION_STATUSES.has(opts.status)
  ) {
    return false;
  }

  d.prepare(
    'UPDATE users SET plan = ?, calls_limit = ?, stripe_subscription_status = ?, stripe_event_created = ? WHERE id = ?',
  ).run(
    opts.plan,
    deferredCallsLimit(opts, { callsLimit: row.callsLimit, periodCreated: row.periodCreated }),
    opts.status,
    opts.eventCreated,
    userId,
  );
  return true;
}

/**
 * The `calls_limit` a transition should write — the new plan's, except when
 * lowering it now would bill the customer for capacity and then take it away.
 *
 * A Pro subscriber 31,402 renders into the month who moves to Starter used to
 * get `calls_limit = 10_000` on the spot, which the auth middleware reads as
 * `calls_used >= calls_limit` and answers `429 quota_exceeded` — for the rest of
 * a period they had already paid €39 for (ATY-337). So a step-down keeps the
 * ceiling it had; `resetUsage` re-derives it from the live plan at the next
 * `invoice.paid`, which is when the smaller plan is actually what was bought.
 *
 * Two cases deliberately apply the drop immediately:
 *
 * - **A terminal status** (`customer.subscription.deleted`). There is no paid
 *   period left to protect and no future `invoice.paid` to converge at, so
 *   deferring would hand out Pro capacity for free, indefinitely.
 * - **An event older than the current period's invoice.** Stripe emits the
 *   plan switch and the renewal invoice at a boundary without ordering them. If
 *   the invoice that opened this period was generated *at or after* this event,
 *   the period has already been billed at the new price and owes the new
 *   ceiling. A null watermark means no invoice has ever opened a period here,
 *   which is not a boundary — defer.
 *
 * Raising the limit is never deferred: more capacity cannot strand anyone.
 */
function deferredCallsLimit(
  opts: { plan: Plan; status: string; eventCreated: number },
  current: { callsLimit: number; periodCreated: number | null },
): number {
  const newLimit = PLAN_LIMITS[opts.plan];
  if (newLimit >= current.callsLimit) return newLimit;
  if (TERMINAL_SUBSCRIPTION_STATUSES.has(opts.status)) return newLimit;
  if (current.periodCreated !== null && current.periodCreated >= opts.eventCreated) return newLimit;
  return current.callsLimit;
}

// ─── Render History ──────────────────────────────────────────

export function logRender(opts: {
  userId: string;
  apiKeyId: string;
  endpoint: string;
  requestPayload: object;
  format: string;
  template?: string;
  renderTimeMs?: number;
}): void {
  const d = getDb();
  d.prepare(`
    INSERT INTO render_history (id, user_id, api_key_id, endpoint, request_payload, format, template, render_time_ms, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    crypto.randomUUID(),
    opts.userId,
    opts.apiKeyId,
    opts.endpoint,
    JSON.stringify(opts.requestPayload),
    opts.format,
    opts.template ?? null,
    opts.renderTimeMs ?? null,
    toSqliteDateTime(new Date()),
  );
}

/**
 * Bucket key for rows whose `render_history.template` is NULL or blank.
 *
 * It must stay distinguishable from the built-in template literally named
 * `default`: a row with no `template` key renders as `default` but was never
 * *asked* for by name, and collapsing the two would overstate `default`.
 *
 * `(none)` cannot collide with a real stored value. `renderSchema.template`
 * only accepts a name from `TEMPLATE_NAMES` or a `custom:<name>` string, so no
 * accepted request can ever store the bare string `(none)`.
 */
export const NO_TEMPLATE_BUCKET = '(none)';

/** `NULL` and `''` both mean "no template was named" — fold them into one bucket. */
const TEMPLATE_BUCKET_SQL = `COALESCE(NULLIF(TRIM(template), ''), '${NO_TEMPLATE_BUCKET}')`;

export function getUsageStats(userId: string): {
  total: number;
  byEndpoint: Record<string, number>;
  byFormat: Record<string, number>;
  byTemplate: Record<string, number>;
} {
  const d = getDb();

  const total = (
    d.prepare('SELECT COUNT(*) as count FROM render_history WHERE user_id = ?').get(userId) as { count: number }
  ).count;

  const byEndpoint = d
    .prepare('SELECT endpoint, COUNT(*) as count FROM render_history WHERE user_id = ? GROUP BY endpoint')
    .all(userId) as { endpoint: string; count: number }[];

  const byFormat = d
    .prepare('SELECT format, COUNT(*) as count FROM render_history WHERE user_id = ? GROUP BY format')
    .all(userId) as { format: string; count: number }[];

  const byTemplate = d
    .prepare(
      `SELECT ${TEMPLATE_BUCKET_SQL} AS template, COUNT(*) as count
         FROM render_history
        WHERE user_id = ?
        GROUP BY 1`,
    )
    .all(userId) as { template: string; count: number }[];

  return {
    total,
    byEndpoint: Object.fromEntries(byEndpoint.map((r) => [r.endpoint, r.count])),
    byFormat: Object.fromEntries(byFormat.map((r) => [r.format, r.count])),
    byTemplate: Object.fromEntries(byTemplate.map((r) => [r.template, r.count])),
  };
}

export function getRenderHistory(userId: string, opts: { limit: number; offset: number }): RenderHistoryRecord[] {
  const d = getDb();
  return d
    .prepare('SELECT * FROM render_history WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
    .all(userId, opts.limit, opts.offset) as RenderHistoryRecord[];
}

export function getRenderHistoryById(id: string): RenderHistoryRecord | null {
  const d = getDb();
  return (d.prepare('SELECT * FROM render_history WHERE id = ?').get(id) as RenderHistoryRecord) ?? null;
}

export function getDailyUsage(userId: string, days = 30): { date: string; count: number }[] {
  const d = getDb();
  return d
    .prepare(
      `SELECT date(created_at) as date, COUNT(*) as count
       FROM render_history
       WHERE user_id = ? AND created_at >= date('now', ? || ' days')
       GROUP BY date(created_at)
       ORDER BY date ASC`,
    )
    .all(userId, `-${days}`) as { date: string; count: number }[];
}

// ─── Template Usage (admin) ──────────────────────────────────

export interface TemplateUsageRow {
  /** Template name as stored, or `(none)` for rows that named no template. */
  template: string;
  /** `render_history` rows in the window — one per API request, not per delivered image. */
  renders: number;
  /** Distinct users who made those requests. */
  users: number;
  /** `renders` as a percentage of every row in the window, to two decimals. */
  share_pct: number;
}

/**
 * Why the per-template shares below are a floor and not an exact census.
 *
 * `usageTracking` reads the *top-level* `template` key off the request body, so
 * two kinds of row land in the `(none)` bucket for different reasons:
 *   - `no_template_key_renders`: a `/render` body that omitted `template`. The
 *     schema defaults it to `default`, so these really did render `default` —
 *     they just never asked for it by name.
 *   - `batch_payload_renders`: `/render/batch` rows. A batch names its template
 *     per item under `$.items[*].template`, never at the top level, so one row
 *     stands in for up to 50 renders whose templates are not aggregated here.
 *
 * A template's true share is therefore at least its reported share. Read
 * `batch_payload_renders` before treating a small share as a dead template.
 */
export interface TemplateUsageAttribution {
  renders_in_window: number;
  renders_with_explicit_template: number;
  no_template_key_renders: number;
  batch_payload_renders: number;
  /** Rows whose request body was never captured (`{}`) — see `usageTracking`. */
  empty_payload_renders: number;
}

export interface TemplateUsageStats {
  window_days: number;
  /** Inclusive lower bound of the window, as a SQLite datetime string. */
  since: string;
  rows: TemplateUsageRow[];
  attribution: TemplateUsageAttribution;
  generated_at: string;
}

/**
 * Company-wide render counts per template over a trailing window.
 *
 * This is the aggregate that answers "what share of production renders use the
 * `event` template?" across every key, which `getUsageStats` cannot — that one
 * is scoped to a single caller. Counts only: no emails, keys, or payloads.
 */
export function getTemplateUsage(days = 30): TemplateUsageStats {
  const d = getDb();
  const offset = `-${days} days`;

  const rows = d
    .prepare(
      `SELECT ${TEMPLATE_BUCKET_SQL} AS template,
              COUNT(*) AS renders,
              COUNT(DISTINCT user_id) AS users
         FROM render_history
        WHERE datetime(created_at) >= datetime('now', ?)
        GROUP BY 1
        ORDER BY renders DESC, template ASC`,
    )
    .all(offset) as { template: string; renders: number; users: number }[];

  const attribution = d
    .prepare(
      `SELECT
         COUNT(*) AS renders_in_window,
         COALESCE(SUM(CASE WHEN NULLIF(TRIM(template), '') IS NOT NULL THEN 1 ELSE 0 END), 0) AS explicit_renders,
         COALESCE(SUM(CASE WHEN endpoint = '/render/batch' AND NULLIF(TRIM(template), '') IS NULL
                           THEN 1 ELSE 0 END), 0) AS batch_renders,
         COALESCE(SUM(CASE WHEN NOT json_valid(request_payload)
                             OR json_type(request_payload) <> 'object'
                             OR request_payload = '{}'
                           THEN 1 ELSE 0 END), 0) AS empty_renders
       FROM render_history
      WHERE datetime(created_at) >= datetime('now', ?)`,
    )
    .get(offset) as {
    renders_in_window: number;
    explicit_renders: number;
    batch_renders: number;
    empty_renders: number;
  };

  const since = (d.prepare("SELECT datetime('now', ?) AS since").get(offset) as { since: string }).since;
  const total = attribution.renders_in_window;

  return {
    window_days: days,
    since,
    rows: rows.map((r) => ({
      ...r,
      share_pct: total === 0 ? 0 : Math.round((r.renders / total) * 10_000) / 100,
    })),
    attribution: {
      renders_in_window: total,
      renders_with_explicit_template: attribution.explicit_renders,
      no_template_key_renders: total - attribution.explicit_renders - attribution.batch_renders,
      batch_payload_renders: attribution.batch_renders,
      empty_payload_renders: attribution.empty_renders,
    },
    generated_at: new Date().toISOString(),
  };
}

// ─── Funnel Stats (admin) ────────────────────────────────────

export interface OutputFormatRow {
  plan: Plan;
  output_format: string;
  renders: number;
  users: number;
}

/**
 * How much of the 30-day window can actually tell us its output format.
 *
 * `renders_without_explicit_output_format` is the literal count of rows where
 * `$.output.format` is absent. Most of those are honestly PNG: a body like
 * `{"title":"x"}` omits `output` and the schema defaults it to `png`.
 *
 * `unattributed_renders` is the narrower, bias-carrying bucket — rows that
 * genuinely cannot tell us anything:
 *   - `empty_payload_renders`: no request body was captured (`{}`), i.e. a
 *     handler returned 2xx without publishing a `RenderAudit` (see
 *     `src/middleware/render-audit.ts`). That is a bug, not a normal state —
 *     `usageTracking` writes it to stderr when it happens. Rows written before
 *     ATY-305 are all in this bucket.
 *   - `batch_payload_renders`: `/render/batch` rows, where the format lives
 *     per item under `$.items[*].output.format`, not at the top level.
 * Both currently land in the `png` COALESCE bucket of `renders_by_output_format`,
 * so the WebP counts there are a lower bound.
 */
export interface OutputFormatAttribution {
  renders_last_30d: number;
  renders_with_explicit_output_format: number;
  renders_without_explicit_output_format: number;
  empty_payload_renders: number;
  batch_payload_renders: number;
  unattributed_renders: number;
  unattributed_share_pct: number | null;
}

export interface WebpUsageRow {
  plan: Plan;
  users: number;
  renders: number;
}

export interface FunnelStats {
  users_total: number;
  users_by_plan: Record<Plan, number>;
  users_created_last_7d: number;
  users_created_last_30d: number;
  activated_users_total: number;
  activated_last_7d: number;
  activated_last_30d: number;
  active_users_last_7d: number;
  active_users_last_30d: number;
  renders_total: number;
  renders_last_7d: number;
  renders_last_30d: number;
  users_with_stripe_customer_id: number;
  api_keys_total: number;
  api_keys_active: number;
  median_hours_signup_to_first_render: number | null;
  renders_by_output_format: OutputFormatRow[];
  output_format_attribution: OutputFormatAttribution;
  webp_users_by_plan: WebpUsageRow[];
  split_identity_emails: SplitIdentityEmailCount;
  unpriced_api_keys: UnpricedApiKeyCount;
  /**
   * Accounts on reserved domains (probes, smoke tests) excluded from every
   * counter above. Reported so the exclusion is visible rather than silent.
   *
   * Note `split_identity_emails` is the one exception — see its own doc.
   */
  synthetic_users_excluded: number;
  /**
   * `render_history` rows removed from `renders_total` by that exclusion, and
   * how many synthetic accounts among them would otherwise have counted as
   * activated.
   *
   * These exist so that a *single* reading reconstructs the pre-exclusion
   * funnel, with no second reading taken against the old build:
   *
   * - `users_total + synthetic_users_excluded` — pre-exclusion signups
   * - `renders_total + synthetic_renders_excluded` — pre-exclusion renders
   * - `activated_users_total + synthetic_activated_users_excluded` — ditto
   *
   * `median_hours_signup_to_first_render` stays irreducible: a median cannot be
   * un-filtered by addition. But when `synthetic_activated_users_excluded` is
   * 0, no synthetic account reached a first render, so the median is provably
   * identical with or without the exclusion.
   */
  synthetic_renders_excluded: number;
  synthetic_activated_users_excluded: number;
  generated_at: string;
}

/** Users that count as signups: everything except reserved probe domains. */
const REAL_USERS_SQL = `NOT (${syntheticEmailSql('email')})`;

/** `render_history` rows belonging to a real user. */
const REAL_RENDERS_SQL = `user_id IN (SELECT id FROM users WHERE ${REAL_USERS_SQL})`;

export interface SplitIdentityEmailCount {
  /** Groups of `users` rows that collapse to one address once case and whitespace are ignored. */
  groups: number;
  /** Total `users` rows involved in those groups. */
  user_rows: number;
  /** `users` rows whose stored email is not already in canonical form. */
  non_canonical_rows: number;
}

/**
 * How many accounts are split across case variants of the same address.
 *
 * `groups > 0` means at least one developer has two rows and a paid plan may be
 * sitting on the one they do not log into. It is also the precondition the
 * unique NOCASE index needs: while this is non-zero the index cannot be created,
 * and `scripts/merge-duplicate-emails.ts` has to run first.
 *
 * Counts only — no addresses are returned, so this is safe to expose on the
 * admin funnel endpoint.
 *
 * Deliberately *not* filtered through `isSyntheticEmail`, unlike every funnel
 * counter. This is not a rate about customers; it is a precondition check on
 * the `users` table, and the unique NOCASE index it gates covers probe rows
 * too. Hiding them here would report the index as safe to create when it is
 * not.
 */
export function countSplitIdentityEmails(): SplitIdentityEmailCount {
  const d = getDb();

  const dupes = d
    .prepare(
      `SELECT COUNT(*) AS groups, COALESCE(SUM(n), 0) AS user_rows
       FROM (SELECT COUNT(*) AS n FROM users GROUP BY lower(trim(email)) HAVING n > 1)`,
    )
    .get() as { groups: number; user_rows: number };

  const nonCanonical = d.prepare('SELECT COUNT(*) AS n FROM users WHERE email <> lower(trim(email))').get() as {
    n: number;
  };

  return {
    groups: dupes.groups,
    user_rows: dupes.user_rows,
    non_canonical_rows: nonCanonical.n,
  };
}

export interface UnpricedApiKeyCount {
  /** Active keys with `user_id IS NULL` — the row class `src/db/migrate.ts` exists to drain. */
  active_unlinked: number;
  /** Active keys linked to a `users.id` that no longer exists, so `findUserById` returns null. */
  active_orphaned_user: number;
  /** Active keys linked to a soft-deleted (`users.active = 0`) account. */
  active_inactive_user: number;
}

/**
 * How many active API keys authenticate without resolving an account we can price.
 *
 * `authMiddleware()` admits a key on `api_keys.active` alone and only then looks
 * the account up, so `c.get('user')` can be undefined on an authenticated
 * request. Every downstream control — the quota check, `planGate`, the `/render`
 * `custom:` branch and `usageTracking` — is written `if (user && …)`, so each one
 * no-ops rather than refusing. A key in any of these three classes is therefore
 * unlimited, unmetered and fully entitled, and because it is unmetered it leaves
 * no trace in `render_history` either. That is the one thing a funnel read can
 * tell us that the funnel itself cannot: these keys are invisible everywhere
 * else by construction.
 *
 * The three classes are separated because they have different causes and
 * different fixes. `active_unlinked` is pre-ATY-78 residue — `createApiKey` takes
 * a non-optional `userId` and throws when it does not resolve, so no current code
 * path emits one. `active_orphaned_user` needs a `users` row to have been deleted
 * while `PRAGMA foreign_keys` was off; nothing in `src/` issues `DELETE FROM
 * users`. `active_inactive_user` is the soft-delete class, held closed today only
 * because `DELETE /dashboard/account` sets `api_keys.active = 0` in the same
 * handler — one flag, no second line of defence.
 *
 * Counts only — no key material, no email, no id — so this is safe to expose on
 * the admin funnel endpoint, on the same terms as
 * {@link countSplitIdentityEmails}.
 */
export function countUnpricedApiKeys(): UnpricedApiKeyCount {
  const d = getDb();

  // One pass. The LEFT JOIN cannot match a NULL `user_id`, so `active_unlinked`
  // is exactly `active = 1 AND user_id IS NULL` and the three branches are
  // disjoint by construction.
  return d
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN k.user_id IS NULL THEN 1 ELSE 0 END), 0) AS active_unlinked,
         COALESCE(SUM(CASE WHEN k.user_id IS NOT NULL AND u.id IS NULL THEN 1 ELSE 0 END), 0) AS active_orphaned_user,
         COALESCE(SUM(CASE WHEN u.id IS NOT NULL AND u.active = 0 THEN 1 ELSE 0 END), 0) AS active_inactive_user
       FROM api_keys k
       LEFT JOIN users u ON u.id = k.user_id
       WHERE k.active = 1`,
    )
    .get() as UnpricedApiKeyCount;
}

/**
 * Aggregate funnel counters for the whole instance. Read-only.
 *
 * `created_at` is written both as ISO-8601 (`users`) and as SQLite datetime
 * (`render_history`), so every comparison normalises through `datetime()`.
 *
 * `activated_*` counts users whose *first* render landed in the window (the
 * activation event); `active_users_*` counts users with any render in it.
 *
 * `unpriced_api_keys` is the one counter here that is not a growth number: see
 * {@link countUnpricedApiKeys} for why an authenticated request can have no
 * resolvable plan, and why that class is invisible to every other counter.
 *
 * `renders_by_output_format` recovers the output format (png/webp/pdf) from
 * `request_payload`, which is the only place it survives. Read it together with
 * `output_format_attribution` — see {@link OutputFormatAttribution} for why the
 * WebP counts there are a lower bound.
 *
 * Synthetic accounts — reserved domains such as `.invalid`, used by production
 * register probes — are excluded from every counter and reported separately as
 * `synthetic_users_excluded`. See `src/utils/synthetic-email.ts`. The one
 * exception is `split_identity_emails`; see {@link countSplitIdentityEmails}.
 */
export function getFunnelStats(): FunnelStats {
  const d = getDb();

  const users = d
    .prepare(
      `SELECT
         COUNT(*) AS users_total,
         COALESCE(SUM(CASE WHEN plan = 'free' THEN 1 ELSE 0 END), 0) AS plan_free,
         COALESCE(SUM(CASE WHEN plan = 'starter' THEN 1 ELSE 0 END), 0) AS plan_starter,
         COALESCE(SUM(CASE WHEN plan = 'pro' THEN 1 ELSE 0 END), 0) AS plan_pro,
         COALESCE(SUM(CASE WHEN plan = 'scale' THEN 1 ELSE 0 END), 0) AS plan_scale,
         COALESCE(SUM(CASE WHEN datetime(created_at) >= datetime('now', '-7 days') THEN 1 ELSE 0 END), 0) AS created_7d,
         COALESCE(SUM(CASE WHEN datetime(created_at) >= datetime('now', '-30 days') THEN 1 ELSE 0 END), 0) AS created_30d,
         COALESCE(SUM(CASE WHEN stripe_customer_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS with_stripe
       FROM users
       WHERE ${REAL_USERS_SQL}`,
    )
    .get() as {
    users_total: number;
    plan_free: number;
    plan_starter: number;
    plan_pro: number;
    plan_scale: number;
    created_7d: number;
    created_30d: number;
    with_stripe: number;
  };

  const renders = d
    .prepare(
      `SELECT
         COUNT(*) AS renders_total,
         COALESCE(SUM(CASE WHEN datetime(created_at) >= datetime('now', '-7 days') THEN 1 ELSE 0 END), 0) AS renders_7d,
         COALESCE(SUM(CASE WHEN datetime(created_at) >= datetime('now', '-30 days') THEN 1 ELSE 0 END), 0) AS renders_30d,
         COUNT(DISTINCT user_id) AS activated_total,
         COUNT(DISTINCT CASE WHEN datetime(created_at) >= datetime('now', '-7 days') THEN user_id END) AS active_7d,
         COUNT(DISTINCT CASE WHEN datetime(created_at) >= datetime('now', '-30 days') THEN user_id END) AS active_30d
       FROM render_history
       WHERE ${REAL_RENDERS_SQL}`,
    )
    .get() as {
    renders_total: number;
    renders_7d: number;
    renders_30d: number;
    activated_total: number;
    active_7d: number;
    active_30d: number;
  };

  const apiKeys = d
    .prepare(
      `SELECT
         COUNT(*) AS keys_total,
         COALESCE(SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END), 0) AS keys_active
       FROM api_keys
       WHERE NOT (${syntheticEmailSql('email')})`,
    )
    .get() as { keys_total: number; keys_active: number };

  const activations = d
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN first_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END), 0) AS activated_7d,
         COALESCE(SUM(CASE WHEN first_at >= datetime('now', '-30 days') THEN 1 ELSE 0 END), 0) AS activated_30d
       FROM (
         SELECT user_id, MIN(datetime(created_at)) AS first_at
         FROM render_history
         WHERE ${REAL_RENDERS_SQL}
         GROUP BY user_id
       )`,
    )
    .get() as { activated_7d: number; activated_30d: number };

  const median = d
    .prepare(
      `WITH deltas AS (
         SELECT (julianday(fr.first_at) - julianday(datetime(u.created_at))) * 24.0 AS hours
         FROM (SELECT user_id, MIN(datetime(created_at)) AS first_at FROM render_history GROUP BY user_id) fr
         JOIN users u ON u.id = fr.user_id
         WHERE NOT (${syntheticEmailSql('u.email')})
       )
       SELECT AVG(hours) AS median_hours
       FROM (
         SELECT hours FROM deltas
         ORDER BY hours
         LIMIT 2 - ((SELECT COUNT(*) FROM deltas) % 2)
         OFFSET (SELECT (COUNT(*) - 1) / 2 FROM deltas)
       )`,
    )
    .get() as { median_hours: number | null };

  // `render_history.format` is the *card* format (og/twitter/…) written by
  // usageTracking from the top-level `format` key — not the output format. The
  // output format only survives inside request_payload, so read it from there.
  // json_extract() raises on malformed JSON, hence the json_valid() guard.
  const byOutputFormat = d
    .prepare(
      `SELECT u.plan AS plan,
              COALESCE(
                CASE WHEN json_valid(rh.request_payload)
                     THEN json_extract(rh.request_payload, '$.output.format') END,
                'png'
              ) AS output_format,
              COUNT(*) AS renders,
              COUNT(DISTINCT rh.user_id) AS users
         FROM render_history rh
         JOIN users u ON u.id = rh.user_id
        WHERE datetime(rh.created_at) >= datetime('now', '-30 days')
          AND NOT (${syntheticEmailSql('u.email')})
        GROUP BY 1, 2
        ORDER BY 1, 3 DESC`,
    )
    .all() as OutputFormatRow[];

  const attribution = d
    .prepare(
      `SELECT
         COUNT(*) AS renders_30d,
         COALESCE(SUM(CASE WHEN json_valid(request_payload)
                            AND json_extract(request_payload, '$.output.format') IS NOT NULL
                           THEN 1 ELSE 0 END), 0) AS explicit_renders,
         COALESCE(SUM(CASE WHEN NOT json_valid(request_payload)
                             OR json_type(request_payload) <> 'object'
                             OR request_payload = '{}'
                           THEN 1 ELSE 0 END), 0) AS empty_renders,
         COALESCE(SUM(CASE WHEN json_valid(request_payload)
                            AND json_type(request_payload, '$.items') = 'array'
                            AND json_extract(request_payload, '$.output.format') IS NULL
                           THEN 1 ELSE 0 END), 0) AS batch_renders
       FROM render_history
      WHERE datetime(created_at) >= datetime('now', '-30 days')
        AND ${REAL_RENDERS_SQL}`,
    )
    .get() as {
    renders_30d: number;
    explicit_renders: number;
    empty_renders: number;
    batch_renders: number;
  };

  // N for the paywall decision: distinct users with at least one WebP render in
  // the window. Batch rows carry their format per item, so check those too —
  // otherwise a free user who only ever asked for WebP via /render/batch would
  // be invisible here and the flag would land on them unannounced.
  const webpUsers = d
    .prepare(
      `SELECT u.plan AS plan,
              COUNT(DISTINCT rh.user_id) AS users,
              COUNT(*) AS renders
         FROM render_history rh
         JOIN users u ON u.id = rh.user_id
        WHERE datetime(rh.created_at) >= datetime('now', '-30 days')
          AND NOT (${syntheticEmailSql('u.email')})
          AND json_valid(rh.request_payload)
          AND (
            json_extract(rh.request_payload, '$.output.format') = 'webp'
            OR (
              json_type(rh.request_payload, '$.items') = 'array'
              AND EXISTS (
                SELECT 1 FROM json_each(rh.request_payload, '$.items') item
                 WHERE json_extract(item.value, '$.output.format') = 'webp'
              )
            )
          )
        GROUP BY 1
        ORDER BY 2 DESC`,
    )
    .all() as WebpUsageRow[];

  const synthetic = d.prepare(`SELECT COUNT(*) AS count FROM users WHERE ${syntheticEmailSql('email')}`).get() as {
    count: number;
  };

  // The mirror image of REAL_RENDERS_SQL: exactly what the exclusion removed
  // from `renders_total` and `activated_users_total`, so one reading is enough
  // to recover the pre-exclusion figures. The two partition `render_history`
  // cleanly because `user_id` is NOT NULL with ON DELETE CASCADE — no orphan
  // row can fall into the NULL gap of the `IN` test and be lost from both.
  const syntheticRenders = d
    .prepare(
      `SELECT
         COUNT(*) AS renders,
         COUNT(DISTINCT user_id) AS activated
       FROM render_history
       WHERE NOT (${REAL_RENDERS_SQL})`,
    )
    .get() as { renders: number; activated: number };

  const unattributed = attribution.empty_renders + attribution.batch_renders;

  return {
    users_total: users.users_total,
    users_by_plan: {
      free: users.plan_free,
      starter: users.plan_starter,
      pro: users.plan_pro,
      scale: users.plan_scale,
    },
    users_created_last_7d: users.created_7d,
    users_created_last_30d: users.created_30d,
    activated_users_total: renders.activated_total,
    activated_last_7d: activations.activated_7d,
    activated_last_30d: activations.activated_30d,
    active_users_last_7d: renders.active_7d,
    active_users_last_30d: renders.active_30d,
    renders_total: renders.renders_total,
    renders_last_7d: renders.renders_7d,
    renders_last_30d: renders.renders_30d,
    users_with_stripe_customer_id: users.with_stripe,
    api_keys_total: apiKeys.keys_total,
    api_keys_active: apiKeys.keys_active,
    median_hours_signup_to_first_render:
      median.median_hours === null ? null : Math.round(median.median_hours * 100) / 100,
    renders_by_output_format: byOutputFormat,
    output_format_attribution: {
      renders_last_30d: attribution.renders_30d,
      renders_with_explicit_output_format: attribution.explicit_renders,
      renders_without_explicit_output_format: attribution.renders_30d - attribution.explicit_renders,
      empty_payload_renders: attribution.empty_renders,
      batch_payload_renders: attribution.batch_renders,
      unattributed_renders: unattributed,
      unattributed_share_pct:
        attribution.renders_30d === 0 ? null : Math.round((unattributed / attribution.renders_30d) * 10_000) / 100,
    },
    webp_users_by_plan: webpUsers,
    split_identity_emails: countSplitIdentityEmails(),
    unpriced_api_keys: countUnpricedApiKeys(),
    synthetic_users_excluded: synthetic.count,
    synthetic_renders_excluded: syntheticRenders.renders,
    synthetic_activated_users_excluded: syntheticRenders.activated,
    generated_at: new Date().toISOString(),
  };
}

// ─── Custom Templates ────────────────────────────────────────

export interface CustomTemplateRecord {
  id: string;
  api_key_id: string;
  name: string;
  definition: string; // JSON string
  created_at: string;
  updated_at: string;
}

export function createCustomTemplate(apiKeyId: string, name: string, definition: object): CustomTemplateRecord {
  const d = getDb();
  const now = new Date().toISOString();
  const record: CustomTemplateRecord = {
    id: crypto.randomUUID(),
    api_key_id: apiKeyId,
    name,
    definition: JSON.stringify(definition),
    created_at: now,
    updated_at: now,
  };

  d.prepare(`
    INSERT INTO custom_templates (id, api_key_id, name, definition, created_at, updated_at)
    VALUES ($id, $api_key_id, $name, $definition, $created_at, $updated_at)
  `).run(record);

  return record;
}

export function findCustomTemplate(apiKeyId: string, name: string): CustomTemplateRecord | null {
  const d = getDb();
  return (
    (d
      .prepare('SELECT * FROM custom_templates WHERE api_key_id = ? AND name = ?')
      .get(apiKeyId, name) as CustomTemplateRecord) ?? null
  );
}

export function listCustomTemplates(apiKeyId: string): CustomTemplateRecord[] {
  const d = getDb();
  return d
    .prepare('SELECT * FROM custom_templates WHERE api_key_id = ? ORDER BY created_at DESC')
    .all(apiKeyId) as CustomTemplateRecord[];
}

export function updateCustomTemplate(id: string, definition: object): void {
  const d = getDb();
  d.prepare('UPDATE custom_templates SET definition = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(definition),
    new Date().toISOString(),
    id,
  );
}

export function deleteCustomTemplate(id: string): void {
  const d = getDb();
  d.prepare('DELETE FROM custom_templates WHERE id = ?').run(id);
}

export function listCustomTemplatesByUser(userId: string): CustomTemplateRecord[] {
  const d = getDb();
  return d
    .prepare(
      `SELECT ct.* FROM custom_templates ct
       JOIN api_keys ak ON ct.api_key_id = ak.id
       WHERE ak.user_id = ?
       ORDER BY ct.created_at DESC`,
    )
    .all(userId) as CustomTemplateRecord[];
}

// ─── Webhooks ────────────────────────────────────────────────

export interface WebhookRecord {
  id: string;
  api_key_id: string;
  url: string;
  render_config: string; // JSON string
  secret: string;
  active: number;
  created_at: string;
}

export function createWebhook(apiKeyId: string, url: string, renderConfig: object): WebhookRecord {
  const d = getDb();
  const record: WebhookRecord = {
    id: crypto.randomUUID(),
    api_key_id: apiKeyId,
    url,
    render_config: JSON.stringify(renderConfig),
    secret: `whsec_${crypto.randomUUID().replace(/-/g, '')}`,
    active: 1,
    created_at: new Date().toISOString(),
  };

  d.prepare(`
    INSERT INTO webhooks (id, api_key_id, url, render_config, secret, active, created_at)
    VALUES ($id, $api_key_id, $url, $render_config, $secret, $active, $created_at)
  `).run(record);

  return record;
}

export function findWebhookById(id: string): WebhookRecord | null {
  const d = getDb();
  return (d.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as WebhookRecord) ?? null;
}

export function listWebhooks(apiKeyId: string): WebhookRecord[] {
  const d = getDb();
  return d
    .prepare('SELECT * FROM webhooks WHERE api_key_id = ? AND active = 1 ORDER BY created_at DESC')
    .all(apiKeyId) as WebhookRecord[];
}

export function deleteWebhook(id: string): void {
  const d = getDb();
  d.prepare('UPDATE webhooks SET active = 0 WHERE id = ?').run(id);
}

export function listWebhooksByUser(userId: string): WebhookRecord[] {
  const d = getDb();
  return d
    .prepare(
      `SELECT w.* FROM webhooks w
       JOIN api_keys ak ON w.api_key_id = ak.id
       WHERE ak.user_id = ? AND w.active = 1
       ORDER BY w.created_at DESC`,
    )
    .all(userId) as WebhookRecord[];
}

// ─── Token Hashing ───────────────────────────────────────────

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ─── Sessions ────────────────────────────────────────────────

export function toSqliteDateTime(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '');
}

export function createSession(userId: string, token: string): SessionRecord {
  const d = getDb();
  const expiresAt = toSqliteDateTime(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000));
  const record: SessionRecord = {
    id: crypto.randomUUID(),
    user_id: userId,
    token_hash: hashToken(token),
    csrf_token: crypto.randomUUID(),
    expires_at: expiresAt,
    created_at: toSqliteDateTime(new Date()),
  };

  d.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at, created_at)
    VALUES ($id, $user_id, $token_hash, $csrf_token, $expires_at, $created_at)
  `).run(record);

  return record;
}

export function findSessionByToken(token: string): SessionRecord | null {
  const d = getDb();
  return (
    (d
      .prepare(`SELECT * FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')`)
      .get(hashToken(token)) as SessionRecord) ?? null
  );
}

export function refreshSession(sessionId: string): void {
  const d = getDb();
  const expiresAt = toSqliteDateTime(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000));
  d.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(expiresAt, sessionId);
}

export function deleteSession(token: string): void {
  const d = getDb();
  d.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

export function deleteSessionById(sessionId: string): void {
  const d = getDb();
  d.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function purgeExpiredSessions(): number {
  const d = getDb();
  const result = d.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`).run();
  return result.changes;
}

// ─── Magic Links ─────────────────────────────────────────────

export function createMagicLink(email: string, token: string, expiresInMinutes = 15): MagicLinkRecord {
  const d = getDb();
  const expiresAt = toSqliteDateTime(new Date(Date.now() + expiresInMinutes * 60 * 1000));
  const record: MagicLinkRecord = {
    id: crypto.randomUUID(),
    // The account this link resolves to is looked up by this value, so it has
    // to be the same canonical form the users row was written with.
    email: normalizeEmail(email),
    token_hash: hashToken(token),
    expires_at: expiresAt,
    used: 0,
    created_at: toSqliteDateTime(new Date()),
  };

  d.prepare(`
    INSERT INTO magic_links (id, email, token_hash, expires_at, used, created_at)
    VALUES ($id, $email, $token_hash, $expires_at, $used, $created_at)
  `).run(record);

  return record;
}

export function findMagicLinkByToken(token: string): MagicLinkRecord | null {
  const d = getDb();
  return (
    (d
      .prepare(`SELECT * FROM magic_links WHERE token_hash = ? AND expires_at > datetime('now') AND used = 0`)
      .get(hashToken(token)) as MagicLinkRecord) ?? null
  );
}

export function markMagicLinkUsed(token: string): void {
  const d = getDb();
  d.prepare('UPDATE magic_links SET used = 1 WHERE token_hash = ?').run(hashToken(token));
}

export function countRecentMagicLinks(email: string, windowMinutes = 10): number {
  const d = getDb();
  const since = toSqliteDateTime(new Date(Date.now() - windowMinutes * 60 * 1000));
  // NOCASE so the send-link rate limit cannot be bypassed by varying the case.
  const row = d
    .prepare('SELECT COUNT(*) as count FROM magic_links WHERE email = ? COLLATE NOCASE AND created_at >= ?')
    .get(normalizeEmail(email), since) as { count: number };
  return row.count;
}

export function purgeExpiredMagicLinks(): number {
  const d = getDb();
  const result = d.prepare(`DELETE FROM magic_links WHERE expires_at <= datetime('now') OR used = 1`).run();
  return result.changes;
}

// ─── Checkout claims (ATY-562) ───────────────────────────────
//
// The anonymous-buyer half of the money path. See the `checkout_claims` table
// comment in createTables() for why `id` and `token_hash` are two different
// halves, and src/api/checkout-claim.ts for the route that spends one.
//
// Deliberately modelled on magic_links above rather than on sessions: this is a
// single-use, short-lived, hashed-at-rest credential, which is exactly what a
// magic link is. The one structural difference is `user_id`, which a magic link
// does not need because it carries an email it can resolve on its own — a claim
// has no identity until a payment gives it one.

/** Default claim lifetime. Long enough to read a card number, short enough to matter. */
const CHECKOUT_CLAIM_TTL_MINUTES = 120;

/**
 * Mints an unbound claim. `token` is the secret that will live in the buyer's
 * cookie and is stored hashed; the returned `id` is the public half that goes
 * to Stripe.
 */
export function createCheckoutClaim(token: string, expiresInMinutes = CHECKOUT_CLAIM_TTL_MINUTES): CheckoutClaimRecord {
  const d = getDb();
  const record: CheckoutClaimRecord = {
    id: crypto.randomUUID(),
    token_hash: hashToken(token),
    user_id: null,
    expires_at: toSqliteDateTime(new Date(Date.now() + expiresInMinutes * 60 * 1000)),
    used: 0,
    created_at: toSqliteDateTime(new Date()),
  };

  d.prepare(`
    INSERT INTO checkout_claims (id, token_hash, user_id, expires_at, used, created_at)
    VALUES ($id, $token_hash, $user_id, $expires_at, $used, $created_at)
  `).run(record);

  return record;
}

/**
 * The live claim matching this cookie secret, or null.
 *
 * Expired and already-spent rows are filtered in SQL for the same reason
 * findMagicLinkByToken does it: a caller that has to remember to check two
 * columns is a caller that will eventually forget one.
 */
export function findCheckoutClaimByToken(token: string): CheckoutClaimRecord | null {
  const d = getDb();
  return (
    (d
      .prepare(`SELECT * FROM checkout_claims WHERE token_hash = ? AND expires_at > datetime('now') AND used = 0`)
      .get(hashToken(token)) as CheckoutClaimRecord) ?? null
  );
}

/** The claim behind a `client_reference_id`, looked up by its public id. */
export function findCheckoutClaimById(id: string): CheckoutClaimRecord | null {
  const d = getDb();
  return (d.prepare('SELECT * FROM checkout_claims WHERE id = ?').get(id) as CheckoutClaimRecord) ?? null;
}

/**
 * Binds a paid claim to the account the webhook just provisioned.
 *
 * `user_id IS NULL` in the WHERE clause makes this safe under Stripe's retries
 * (idempotency at the boundary): the first delivery binds, a replay changes no
 * rows, and a claim can never be re-pointed at a second account.
 *
 * Returns whether this call was the one that bound it.
 */
export function bindCheckoutClaim(id: string, userId: string): boolean {
  const d = getDb();
  const result = d
    .prepare(`UPDATE checkout_claims SET user_id = ? WHERE id = ? AND user_id IS NULL AND used = 0`)
    .run(userId, id);
  return result.changes > 0;
}

/**
 * Spends a claim, returning the account id it was bound to — or null.
 *
 * The UPDATE is the gate, not a preceding SELECT: `used = 0` in the WHERE
 * clause means two concurrent redemptions of the same cookie produce exactly
 * one session, without a transaction around a read-then-write.
 */
export function redeemCheckoutClaim(token: string): string | null {
  const d = getDb();
  const claim = findCheckoutClaimByToken(token);
  if (!claim?.user_id) return null;

  const result = d
    .prepare(`UPDATE checkout_claims SET used = 1 WHERE id = ? AND used = 0 AND user_id IS NOT NULL`)
    .run(claim.id);
  return result.changes > 0 ? claim.user_id : null;
}

export function purgeExpiredCheckoutClaims(): number {
  const d = getDb();
  const result = d.prepare(`DELETE FROM checkout_claims WHERE expires_at <= datetime('now') OR used = 1`).run();
  return result.changes;
}

// ─── Cleanup (for tests) ────────────────────────────────────

// ─── Error log ───────────────────────────────────────────────
//
// Unhandled exceptions are written here from the global Hono error handler so
// a failure is readable without production log access (ATY-123). The table is
// a bounded ring buffer: an error loop must not be able to fill the 512mb
// /data volume.

/** Most recent rows kept in `error_log`. Older rows are deleted on insert. */
export const ERROR_LOG_MAX_ROWS = 500;

const API_KEY_PATTERN = /oge_sk_[A-Za-z0-9]+/g;
const STRIPE_KEY_PATTERN = /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g;
const STRIPE_SECRET_PATTERN = /\bwhsec_[A-Za-z0-9]+/g;
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const EMAIL_PATTERN = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

/**
 * Strip credentials and customer identifiers out of text before it is stored.
 *
 * `/admin/errors` is readable by anyone holding ERROR_LOG_TOKEN, so the stack
 * trace must not become a second copy of the API keys, Stripe identifiers and
 * customer emails that made production logs untouchable in the first place.
 */
export function redactSensitive(text: string): string {
  return text
    .replace(BEARER_PATTERN, '$1 [redacted]')
    .replace(API_KEY_PATTERN, 'oge_sk_[redacted]')
    .replace(STRIPE_KEY_PATTERN, '[redacted-stripe-key]')
    .replace(STRIPE_SECRET_PATTERN, 'whsec_[redacted]')
    .replace(EMAIL_PATTERN, '$1***@$2');
}

export function logError(entry: {
  method: string;
  path: string;
  status: number;
  message: string;
  stack?: string | null;
  requestId?: string | null;
}): ErrorLogRecord {
  const d = getDb();
  const record: ErrorLogRecord = {
    id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    method: entry.method,
    // Deliberately the path only — a query string can carry an api_key.
    path: redactSensitive(entry.path),
    status: entry.status,
    message: redactSensitive(entry.message),
    stack: entry.stack ? redactSensitive(entry.stack) : null,
    request_id: entry.requestId ?? null,
  };

  d.prepare(`
    INSERT INTO error_log (id, created_at, method, path, status, message, stack, request_id)
    VALUES ($id, $created_at, $method, $path, $status, $message, $stack, $request_id)
  `).run(record);

  // Trim on every insert. rowid (not created_at) orders the ring buffer:
  // two errors inside the same millisecond would otherwise tie.
  d.prepare(
    `DELETE FROM error_log
      WHERE rowid NOT IN (SELECT rowid FROM error_log ORDER BY rowid DESC LIMIT ${ERROR_LOG_MAX_ROWS})`,
  ).run();

  return record;
}

export function listErrors(limit = 20): ErrorLogRecord[] {
  const d = getDb();
  return d.prepare('SELECT * FROM error_log ORDER BY rowid DESC LIMIT ?').all(limit) as ErrorLogRecord[];
}

export function countErrors(): number {
  const d = getDb();
  const row = d.prepare('SELECT COUNT(*) AS count FROM error_log').get() as { count: number };
  return row.count;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
