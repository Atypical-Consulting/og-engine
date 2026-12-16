/**
 * ATY-549 — the delete-account confirm dialog promises "this will cancel your
 * subscription". These tests are the load-bearing ones: they fail when a
 * deletion ships with a live subscription left behind.
 *
 * Both skip paths from the bug report are covered:
 *   1. STRIPE_SECRET_KEY unset on this boot
 *   2. subscriptions.cancel rejecting
 */

import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const stripeMocks = vi.hoisted(() => ({ cancel: vi.fn() }));

vi.mock('stripe', () => ({
  // biome-ignore lint/complexity/useArrowFunction: function keyword required for `new Stripe()` constructor mock
  default: vi.fn().mockImplementation(function () {
    return { subscriptions: { cancel: stripeMocks.cancel } };
  }),
}));

const { csrfMiddleware, sessionMiddleware } = await import('../../src/auth/middleware');
const { dashboardRoutes } = await import('../../src/dashboard/routes');
const { closeDb, createSession, createUser, findUserById, listErrors, updateStripeInfo } = await import('../../src/db');

describe('DELETE /dashboard/account — subscription cancellation', () => {
  let app: Hono;

  beforeEach(() => {
    closeDb();
    process.env.DATABASE_URL = 'file::memory:';
    stripeMocks.cancel.mockReset();
    app = new Hono();
    app.use('/dashboard/*', sessionMiddleware());
    app.use('/dashboard/*', csrfMiddleware());
    app.route('/', dashboardRoutes);
  });

  afterAll(() => {
    closeDb();
    delete process.env.DATABASE_URL;
    delete process.env.STRIPE_SECRET_KEY;
  });

  /** A subscribed user plus the headers needed to pass session + CSRF. */
  function subscribedUser(email: string) {
    const user = createUser(email);
    updateStripeInfo(user.id, 'cus_test_549', 'sub_test_549');
    const token = crypto.randomUUID();
    const session = createSession(user.id, token);
    return {
      user,
      headers: { Cookie: `oge_session=${token}`, 'X-CSRF-Token': session.csrf_token },
    };
  }

  it('deletes the account when Stripe confirms the cancellation', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_549';
    stripeMocks.cancel.mockResolvedValue({ id: 'sub_test_549', status: 'canceled' });
    const { user, headers } = subscribedUser('cancel-ok@example.com');

    const res = await app.request('/dashboard/account', { method: 'DELETE', headers });

    expect(res.status).toBe(200);
    expect(res.headers.get('HX-Redirect')).toBe('/');
    expect(stripeMocks.cancel).toHaveBeenCalledWith('sub_test_549');
    expect(findUserById(user.id)?.active).toBe(0);
  });

  it('refuses to delete when STRIPE_SECRET_KEY is unset, and logs the failure', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const { user, headers } = subscribedUser('no-key@example.com');

    const res = await app.request('/dashboard/account', { method: 'DELETE', headers });

    expect(res.status).toBe(503);
    expect(res.headers.get('HX-Redirect')).toBeNull();
    expect(stripeMocks.cancel).not.toHaveBeenCalled();

    // The account is untouched: still active, still a live subscription.
    const after = findUserById(user.id);
    expect(after?.active).toBe(1);
    expect(after?.stripe_subscription_id).toBe('sub_test_549');

    const html = await res.text();
    expect(html).toContain('Your account was not deleted');
    expect(html).toContain('support@og-engine.com');

    const logged = listErrors(10).find((e) => e.message.includes('subscription cancellation failed'));
    expect(logged).toBeDefined();
    expect(logged?.message).toContain(`user_id=${user.id}`);
    expect(logged?.message).toContain('subscription_id=sub_test_549');
    expect(logged?.message).toContain('STRIPE_SECRET_KEY is not configured');
  });

  it('refuses to delete when subscriptions.cancel rejects, and logs the failure', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_549';
    stripeMocks.cancel.mockRejectedValue(Object.assign(new Error('boom'), { code: 'api_connection_error' }));
    const { user, headers } = subscribedUser('cancel-throws@example.com');

    const res = await app.request('/dashboard/account', { method: 'DELETE', headers });

    expect(res.status).toBe(503);
    expect(stripeMocks.cancel).toHaveBeenCalledWith('sub_test_549');

    const after = findUserById(user.id);
    expect(after?.active).toBe(1);
    expect(after?.stripe_subscription_id).toBe('sub_test_549');

    const logged = listErrors(10).find((e) => e.message.includes('subscription cancellation failed'));
    expect(logged?.message).toContain(`user_id=${user.id}`);
    expect(logged?.message).toContain('subscription_id=sub_test_549');
    expect(logged?.message).toContain('api_connection_error');
    // The error's code only — never Stripe's message, which quotes the key back.
    expect(logged?.message).not.toContain('boom');
  });

  it('deletes a user with no subscription even when Stripe is unconfigured', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const user = createUser('free-tier@example.com');
    const token = crypto.randomUUID();
    const session = createSession(user.id, token);

    const res = await app.request('/dashboard/account', {
      method: 'DELETE',
      headers: { Cookie: `oge_session=${token}`, 'X-CSRF-Token': session.csrf_token },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('HX-Redirect')).toBe('/');
    expect(stripeMocks.cancel).not.toHaveBeenCalled();
    expect(findUserById(user.id)?.active).toBe(0);
  });
});
