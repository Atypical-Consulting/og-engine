import { Hono } from 'hono';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindCheckoutClaim,
  closeDb,
  createCheckoutClaim,
  createUser,
  findCheckoutClaimById,
  findUserByEmail,
  getDb,
  listApiKeysByUserId,
  redeemCheckoutClaim,
} from '../../src/db';
import { PAYMENT_LINK_ENV_KEYS } from '../../src/utils/checkout-link';

/**
 * ATY-562 — a visitor who paid while logged out must end up holding their API
 * key, with no email anywhere in the path.
 *
 * The whole flow is exercised here rather than per unit, because the defect was
 * never in one function: each piece worked and the chain had no link between the
 * webhook and the browser. The load-bearing test is the first one — it fails if
 * an anonymous buyer cannot reach their key — and the rest pin the guards that
 * make a session-minting credential safe.
 *
 * No live payment: `checkout.session.completed` is replayed into the real
 * webhook route with a mocked Stripe client, which is the proof the ticket asks
 * for.
 */

const stripeMocks = vi.hoisted(() => ({
  constructEventAsync: vi.fn(),
  retrieve: vi.fn(),
  invoiceRetrieve: vi.fn(),
}));

vi.mock('stripe', () => {
  return {
    // biome-ignore lint/complexity/useArrowFunction: function keyword required for `new Stripe()` constructor mock
    default: vi.fn().mockImplementation(function () {
      return {
        webhooks: { constructEventAsync: stripeMocks.constructEventAsync },
        subscriptions: { retrieve: stripeMocks.retrieve },
        invoices: { retrieve: stripeMocks.invoiceRetrieve },
      };
    }),
  };
});

// Mail is mocked because the point of this ticket is that the path must not
// depend on it. A test that let a real send through would be testing the sender.
vi.mock('../../src/email/send', () => ({
  sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
  sendUpgradeEmail: vi.fn().mockResolvedValue(undefined),
  sendDowngradeEmail: vi.fn().mockResolvedValue(undefined),
  sendTierDowngradeEmail: vi.fn().mockResolvedValue(undefined),
  sendMagicLinkEmail: vi.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
  stripeMocks.constructEventAsync.mockReset();
  stripeMocks.constructEventAsync.mockImplementation(async (body: string) => JSON.parse(body));
  stripeMocks.retrieve.mockReset();
  stripeMocks.retrieve.mockImplementation(async () => ({
    status: 'active',
    items: { data: [{ price: { id: 'price_pro_monthly' } }] },
  }));

  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  process.env.STRIPE_SECRET_KEY = 'sk_test_123';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_123';
  process.env.STRIPE_PRICE_PRO = 'price_pro_monthly';
  process.env.STRIPE_PAYMENT_LINK_PRO = 'https://buy.stripe.com/test_pro_link';
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_PRICE_PRO;
  for (const key of Object.values(PAYMENT_LINK_ENV_KEYS)) delete process.env[key];
});

/**
 * The real routes, wired the way src/index.ts wires them.
 *
 * `/checkout-success` carries the redemption middleware *above* a stand-in for
 * the static Astro page, which is exactly the ordering in src/index.ts — the
 * middleware gets first refusal and `next()`s through when it has no claim to
 * spend. The stand-in is the only fake: in production that handler is
 * `serveStatic`.
 */
async function buildApp() {
  const { upgradeRoute } = await import('../../src/api/upgrade');
  const { webhooksRoute } = await import('../../src/api/webhooks');
  const { checkoutClaimRedemption } = await import('../../src/api/checkout-claim');
  const { dashboardRoutes } = await import('../../src/dashboard/routes');
  const { sessionMiddleware } = await import('../../src/auth/middleware');

  const app = new Hono();
  app.route('/', upgradeRoute);
  app.route('/', webhooksRoute);

  app.use('/checkout-success', checkoutClaimRedemption());
  app.use('/checkout-success/', checkoutClaimRedemption());
  const staticPage = '<!doctype html><h1>Payment Successful</h1>';
  app.get('/checkout-success', (c) => c.html(staticPage));
  app.get('/checkout-success/', (c) => c.html(staticPage));

  app.use('/dashboard/*', sessionMiddleware());
  app.route('/', dashboardRoutes);
  return app;
}

function postWebhook(app: Hono, session: Record<string, unknown>) {
  return app.request('/webhooks/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': 'test_sig' },
    body: JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'checkout.session.completed',
      data: { object: session },
    }),
  });
}

function cookieFrom(res: Response, name: string): string | undefined {
  return (res.headers.get('Set-Cookie') ?? '').match(new RegExp(`${name}=([^;]+)`))?.[1];
}

/** A real browser UA. Without one `isAutomatedClient` drops the click row. */
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

/** Presses a priced CTA with no session, as a logged-out visitor's browser would. */
async function clickBuyAnonymously(app: Hono) {
  const res = await app.request('/upgrade/pro', { headers: { 'User-Agent': BROWSER_UA } });
  const claimToken = cookieFrom(res, 'oge_claim');
  const clientReferenceId = new URL(res.headers.get('Location') ?? '').searchParams.get('client_reference_id');
  return { claimToken, clientReferenceId };
}

describe('anonymous checkout → API key, with no email in the path (ATY-562)', () => {
  it('hands a logged-out buyer a session and their key on return from Stripe', async () => {
    const app = await buildApp();

    // 1. CTA, logged out.
    const { claimToken, clientReferenceId } = await clickBuyAnonymously(app);
    expect(claimToken).toBeTruthy();
    expect(clientReferenceId).toMatch(/^claim_/);

    // 2. Payment. Replayed, not real.
    const paid = await postWebhook(app, {
      customer_email: 'anon-buyer@example.com',
      customer: 'cus_anon',
      subscription: 'sub_anon',
      client_reference_id: clientReferenceId,
    });
    expect(paid.status).toBe(200);

    const user = findUserByEmail('anon-buyer@example.com');
    expect(user).not.toBeNull();
    expect(user?.plan).toBe('pro');
    const mintedKey = listApiKeysByUserId(user!.id)[0];
    expect(mintedKey).toBeTruthy();

    // 3. Return to the post-purchase page carrying only the claim cookie.
    const returned = await app.request('/checkout-success/', {
      headers: { Cookie: `oge_claim=${claimToken}` },
    });
    expect(returned.status).toBe(302);
    expect(returned.headers.get('Location')).toBe('/dashboard/api-keys');

    const sessionToken = cookieFrom(returned, 'oge_session');
    expect(sessionToken).toBeTruthy();
    // The spent claim is cleared in the same response.
    expect(returned.headers.get('Set-Cookie')).toContain('oge_claim=;');

    // 4. The session is real and the page shows the key they bought.
    const keysPage = await app.request('/dashboard/api-keys', {
      headers: { Cookie: `oge_session=${sessionToken}` },
    });
    expect(keysPage.status).toBe(200);
    const html = await keysPage.text();
    // apiKeyRow renders the row masked and puts the full value on the Copy
    // button (src/dashboard/views/api-keys.ts), so the key itself is on the page.
    expect(html).toContain(mintedKey.key);
  });

  it('is single use — a replayed claim cookie mints no second session', async () => {
    const app = await buildApp();
    const { claimToken, clientReferenceId } = await clickBuyAnonymously(app);
    await postWebhook(app, {
      customer_email: 'replay@example.com',
      customer: 'cus_replay',
      subscription: 'sub_replay',
      client_reference_id: clientReferenceId,
    });

    const first = await app.request('/checkout-success/', { headers: { Cookie: `oge_claim=${claimToken}` } });
    expect(first.status).toBe(302);

    const second = await app.request('/checkout-success/', { headers: { Cookie: `oge_claim=${claimToken}` } });
    // Falls through to the page itself; no redirect, and critically no session.
    expect(second.status).toBe(200);
    expect(cookieFrom(second, 'oge_session')).toBeUndefined();
    expect(await second.text()).toContain('Payment Successful');
  });

  it('expires — a claim past its TTL is unredeemable even once bound', async () => {
    const token = crypto.randomUUID();
    const claim = createCheckoutClaim(token, -1); // already expired
    const user = createUser('expired@example.com', 'pro');

    // The bind itself is not gated on expiry; redemption is.
    expect(bindCheckoutClaim(claim.id, user.id)).toBe(true);
    expect(redeemCheckoutClaim(token)).toBeNull();
  });

  it('does not spend a claim the webhook has not bound yet, so a reload still works', async () => {
    const app = await buildApp();
    const { claimToken, clientReferenceId } = await clickBuyAnonymously(app);

    // The buyer outran their own webhook.
    const early = await app.request('/checkout-success/', { headers: { Cookie: `oge_claim=${claimToken}` } });
    expect(early.status).toBe(200);
    expect(cookieFrom(early, 'oge_session')).toBeUndefined();

    await postWebhook(app, {
      customer_email: 'racer@example.com',
      customer: 'cus_race',
      subscription: 'sub_race',
      client_reference_id: clientReferenceId,
    });

    // The one shot was not burned by the early visit.
    const reload = await app.request('/checkout-success/', { headers: { Cookie: `oge_claim=${claimToken}` } });
    expect(reload.status).toBe(302);
    expect(reload.headers.get('Location')).toBe('/dashboard/api-keys');
  });

  it('serves the page untouched when there is no claim cookie at all', async () => {
    const app = await buildApp();
    const res = await app.request('/checkout-success/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Payment Successful');
  });
});

describe('the guards that make a session-minting value safe', () => {
  // The vector this removes: a payment directed at someone else's claim would
  // otherwise hand that browser a session on an account it does not own.
  it('refuses to bind a claim to an account that existed before the checkout', async () => {
    const app = await buildApp();
    const existing = createUser('already-a-customer@example.com', 'free');
    const { claimToken, clientReferenceId } = await clickBuyAnonymously(app);

    const paid = await postWebhook(app, {
      customer_email: 'already-a-customer@example.com',
      customer: 'cus_existing',
      subscription: 'sub_existing',
      client_reference_id: clientReferenceId,
    });
    expect(paid.status).toBe(200);

    // The account is still provisioned — the money path is untouched.
    expect(findUserByEmail('already-a-customer@example.com')?.plan).toBe('pro');

    // But the claim never bound, so it cannot mint a session on that account.
    const claimId = clientReferenceId?.replace('claim_', '') ?? '';
    expect(findCheckoutClaimById(claimId)?.user_id).toBeNull();

    const returned = await app.request('/checkout-success/', { headers: { Cookie: `oge_claim=${claimToken}` } });
    expect(returned.status).toBe(200);
    expect(cookieFrom(returned, 'oge_session')).toBeUndefined();
    // And nothing was leaked about the pre-existing account.
    expect(returned.headers.get('Location')).toBeNull();
    expect(existing.id).not.toBe(findCheckoutClaimById(claimId)?.user_id);
  });

  it('never resolves a claim reference as an account id (ATY-59 stays intact)', async () => {
    const app = await buildApp();
    const { clientReferenceId } = await clickBuyAnonymously(app);

    await postWebhook(app, {
      containsNothingUseful: false,
      customer_email: 'join-by-email@example.com',
      customer: 'cus_join',
      subscription: 'sub_join',
      client_reference_id: clientReferenceId,
    });

    // Exactly one account, created by the email join — not two, and not an
    // account whose id happened to be read out of the claim reference.
    const rows = getDb().prepare('SELECT id FROM users').all() as { id: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(clientReferenceId);
    expect(rows[0].id).not.toContain('claim_');
  });

  it('stores only a hash of the claim secret, never the secret', async () => {
    const token = crypto.randomUUID();
    const claim = createCheckoutClaim(token);

    expect(claim.token_hash).not.toBe(token);
    expect(claim.token_hash).toHaveLength(64); // sha256 hex

    const dump = JSON.stringify(getDb().prepare('SELECT * FROM checkout_claims').all());
    expect(dump).not.toContain(token);
  });

  // Criterion: the claim appears in no analytics row. `upgrade_clicks` has no
  // column that could carry one, and this asserts the whole row rather than the
  // column list so adding one later fails here.
  it('writes no part of a claim into the upgrade-click row', async () => {
    process.env.ANALYTICS_ENABLED = 'true';
    const app = await buildApp();
    const { claimToken, clientReferenceId } = await clickBuyAnonymously(app);

    const clicks = JSON.stringify(getDb().prepare('SELECT * FROM upgrade_clicks').all());
    expect(clicks).toContain('to_stripe');
    expect(clicks).not.toContain(claimToken as string);
    expect(clicks).not.toContain(clientReferenceId as string);
    expect(clicks).not.toContain('claim_');
    delete process.env.ANALYTICS_ENABLED;
  });
});
