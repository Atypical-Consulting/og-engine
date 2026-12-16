import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { csrfMiddleware, sessionMiddleware } from '../../src/auth/middleware';
import { closeDb, createSession, createUser, updateStripeInfo } from '../../src/db';

/**
 * ATY-559. *Manage Subscription* on `/dashboard/billing` was a plain anchor to
 * `GET /billing/portal`, which is mounted bearer-only — so the primary CTA on
 * the billing page answered a paying customer `401 {"error":"unauthorized"}`.
 *
 * These tests are the ones that fail if that regresses: the browser door must
 * 302 to Stripe, and must never hand a browser a JSON body.
 */

const portalCreate = vi.fn().mockResolvedValue({
  url: 'https://billing.stripe.com/session/test_portal',
});

vi.mock('stripe', () => {
  return {
    // biome-ignore lint/complexity/useArrowFunction: Vitest mock requires function for new
    default: vi.fn().mockImplementation(function () {
      return { billingPortal: { sessions: { create: portalCreate } } };
    }),
  };
});

function createApp(): Hono {
  const app = new Hono();
  app.use('/dashboard', sessionMiddleware());
  app.use('/dashboard', csrfMiddleware());
  app.use('/dashboard/*', sessionMiddleware());
  app.use('/dashboard/*', csrfMiddleware());
  return app;
}

async function mountDashboard(app: Hono): Promise<Hono> {
  const { dashboardRoutes } = await import('../../src/dashboard/routes');
  app.route('/', dashboardRoutes);
  return app;
}

/** A paying customer with a browser session and no `Authorization` header. */
function payingSession(email: string): string {
  const user = createUser(email, 'pro');
  updateStripeInfo(user.id, 'cus_portal_test', 'sub_portal_test');
  const token = crypto.randomUUID();
  createSession(user.id, token);
  return token;
}

describe('GET /dashboard/billing/portal', () => {
  beforeEach(() => {
    closeDb();
    process.env.DATABASE_URL = 'file::memory:';
    process.env.STRIPE_SECRET_KEY = 'sk_test_123';
    portalCreate.mockClear();
    portalCreate.mockResolvedValue({ url: 'https://billing.stripe.com/session/test_portal' });
  });

  afterAll(() => {
    closeDb();
    delete process.env.DATABASE_URL;
    delete process.env.STRIPE_SECRET_KEY;
  });

  it('302s a cookie-only browser navigation straight to the Stripe portal', async () => {
    const token = payingSession('portal@example.com');
    const app = await mountDashboard(createApp());

    const res = await app.request('/dashboard/billing/portal', {
      headers: { Cookie: `oge_session=${token}` },
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://billing.stripe.com/session/test_portal');
    // The whole point: a browser never sees a JSON body here.
    expect(res.headers.get('Content-Type') ?? '').not.toContain('application/json');
  });

  it('returns the customer to the billing page after Stripe, not to /pricing', async () => {
    const token = payingSession('return-url@example.com');
    const app = await mountDashboard(createApp());

    await app.request('/dashboard/billing/portal', { headers: { Cookie: `oge_session=${token}` } });

    expect(portalCreate).toHaveBeenCalledWith({
      customer: 'cus_portal_test',
      return_url: 'https://og-engine.com/dashboard/billing',
    });
  });

  it('sends a signed-out browser to login with a returnTo, never to JSON', async () => {
    const app = await mountDashboard(createApp());

    const res = await app.request('/dashboard/billing/portal');

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toContain('/auth/login');
    expect(res.headers.get('Location')).toContain('returnTo=%2Fdashboard%2Fbilling%2Fportal');
    expect(portalCreate).not.toHaveBeenCalled();
  });

  it('bounces a user with no Stripe customer back to the billing page', async () => {
    const user = createUser('nocustomer@example.com', 'free');
    const token = crypto.randomUUID();
    createSession(user.id, token);
    const app = await mountDashboard(createApp());

    const res = await app.request('/dashboard/billing/portal', {
      headers: { Cookie: `oge_session=${token}` },
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/dashboard/billing');
    expect(portalCreate).not.toHaveBeenCalled();
  });

  it('bounces instead of 500ing when Stripe rejects the session create', async () => {
    portalCreate.mockRejectedValueOnce(new Error('No such customer: cus_portal_test'));
    const token = payingSession('stripe-down@example.com');
    const app = await mountDashboard(createApp());

    const res = await app.request('/dashboard/billing/portal', {
      headers: { Cookie: `oge_session=${token}` },
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/dashboard/billing');
  });
});
