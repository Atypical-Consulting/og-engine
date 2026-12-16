import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { adminRoute } from '../../src/api/admin';
import {
  closeDb,
  countOrphanedStripeEvents,
  getDb,
  listOrphanedStripeEvents,
  recordOrphanedStripeEvent,
} from '../../src/db';
import { openDatabase } from '../../src/db/sqlite';

const TOKEN = 'test_error_log_token';

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.ERROR_LOG_TOKEN = TOKEN;
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.ERROR_LOG_TOKEN;
});

function createApp() {
  const app = new Hono();
  app.route('/', adminRoute);
  return app;
}

function getOrphans(app: Hono, token?: string, query = '') {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/admin/orphaned-events${query}`, { method: 'GET', headers });
}

/** One unprovisioned paid checkout, as the webhook would record it. */
function seedOrphan(eventId: string, reason: Parameters<typeof recordOrphanedStripeEvent>[0]['reason']) {
  return recordOrphanedStripeEvent({
    eventId,
    eventType: 'checkout.session.completed',
    reason,
    customerId: `cus_${eventId}`,
    subscriptionId: `sub_${eventId}`,
    priceId: 'price_archived_and_recreated',
  });
}

describe('orphaned_stripe_events schema', () => {
  it('is created on a fresh database', () => {
    const table = getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orphaned_stripe_events'")
      .get();
    expect(table).toEqual({ name: 'orphaned_stripe_events' });
    expect(countOrphanedStripeEvents()).toBe(0);
  });

  it('is created on an existing production-shaped volume without touching its rows', () => {
    // This ships onto a live Fly volume that already holds paying accounts, so
    // the additive CREATE TABLE has to be provably additive, not argued to be.
    const dir = mkdtempSync(join(tmpdir(), 'og-orphaned-events-'));
    const dbPath = join(dir, 'og-engine.db');
    try {
      const seed = openDatabase(dbPath);
      seed.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT UNIQUE NOT NULL,
          plan TEXT NOT NULL DEFAULT 'free',
          stripe_customer_id TEXT,
          stripe_subscription_id TEXT,
          calls_limit INTEGER NOT NULL DEFAULT 500,
          calls_used INTEGER NOT NULL DEFAULT 0,
          period_start TEXT NOT NULL,
          created_at TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE api_keys (
          id TEXT PRIMARY KEY,
          key TEXT UNIQUE NOT NULL,
          email TEXT NOT NULL,
          user_id TEXT,
          created_at TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1
        );
      `);
      seed
        .prepare(
          'INSERT INTO users (id, email, plan, calls_limit, calls_used, period_start, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run('u1', 'paying@example.com', 'pro', 50_000, 4321, '2026-09-01', '2026-08-01');
      seed.close();

      closeDb();
      process.env.DATABASE_URL = `file:${dbPath}`;

      const d = getDb();
      expect(
        d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orphaned_stripe_events'").get(),
      ).toEqual({ name: 'orphaned_stripe_events' });
      expect(d.prepare('SELECT calls_used FROM users WHERE id = ?').get('u1')).toEqual({ calls_used: 4321 });
      expect(countOrphanedStripeEvents()).toBe(0);
    } finally {
      closeDb();
      process.env.DATABASE_URL = 'file::memory:';
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('recordOrphanedStripeEvent', () => {
  it('writes once per event id and reports which call wrote it', () => {
    expect(seedOrphan('evt_1', 'unknown_price_id')).toBe(true);
    // Stripe re-delivers the events this table records, so the second write is
    // the normal case, not the exception.
    expect(seedOrphan('evt_1', 'unknown_price_id')).toBe(false);
    expect(countOrphanedStripeEvents()).toBe(1);
  });

  it('keeps the first observation rather than the latest', () => {
    seedOrphan('evt_2', 'missing_subscription');
    recordOrphanedStripeEvent({
      eventId: 'evt_2',
      eventType: 'checkout.session.completed',
      reason: 'unknown_price_id',
      customerId: 'cus_rewritten',
    });

    // The first failure is the one the customer experienced; a later retry must
    // not overwrite the reason or the timestamp that explains it.
    const row = listOrphanedStripeEvents()[0];
    expect(row.reason).toBe('missing_subscription');
    expect(row.stripe_customer_id).toBe('cus_evt_2');
  });

  it('ignores an event with no id, because there is nothing to deduplicate on', () => {
    expect(
      recordOrphanedStripeEvent({ eventId: '', eventType: 'checkout.session.completed', reason: 'missing_email' }),
    ).toBe(false);
    expect(countOrphanedStripeEvents()).toBe(0);
  });
});

describe('GET /admin/orphaned-events', () => {
  it('returns the stored orphans newest first', async () => {
    seedOrphan('evt_old', 'missing_email');
    seedOrphan('evt_new', 'unknown_price_id');

    const res = await getOrphans(createApp(), TOKEN);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.stored).toBe(2);
    expect(body.events.map((e: { event_id: string }) => e.event_id)).toEqual(['evt_new', 'evt_old']);
    expect(body.events[0].reason).toBe('unknown_price_id');
    expect(body.events[0].price_id).toBe('price_archived_and_recreated');
  });

  it('carries no customer email', async () => {
    seedOrphan('evt_privacy', 'unknown_price_id');

    const res = await getOrphans(createApp(), TOKEN);
    const raw = await res.text();
    expect(raw).not.toContain('@');
  });

  it('clamps limit to a sane range', async () => {
    for (let i = 0; i < 5; i++) seedOrphan(`evt_${i}`, 'unknown_price_id');
    const app = createApp();

    expect((await (await getOrphans(app, TOKEN, '?limit=2')).json()).events).toHaveLength(2);
    expect((await (await getOrphans(app, TOKEN, '?limit=0')).json()).limit).toBe(1);
    expect((await (await getOrphans(app, TOKEN, '?limit=9999')).json()).limit).toBe(200);
    expect((await (await getOrphans(app, TOKEN, '?limit=nonsense')).json()).limit).toBe(20);
  });

  it('returns 401 without a token and with the wrong token', async () => {
    const app = createApp();
    expect((await getOrphans(app)).status).toBe(401);
    expect((await getOrphans(app, 'wrong_token')).status).toBe(401);
  });

  it('returns 500 when ERROR_LOG_TOKEN is not configured', async () => {
    delete process.env.ERROR_LOG_TOKEN;
    try {
      // An unset token must never fall open on a route that lists billing failures.
      expect((await getOrphans(createApp(), TOKEN)).status).toBe(500);
    } finally {
      process.env.ERROR_LOG_TOKEN = TOKEN;
    }
  });
});
