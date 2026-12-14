import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signupRoute } from '../../src/api/signup';
import { closeDb, findApiKeyByEmail, findUserByEmail, getDb } from '../../src/db';
import { clearRateLimits } from '../../src/middleware/rate-limit';

vi.mock('../../src/email/send', () => ({
  sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  vi.clearAllMocks();
  // The rate-limit store is module state with a one-hour window, so without
  // this a test that fills the bucket would throttle every test after it.
  clearRateLimits();
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

const app = new Hono();
app.route('/', signupRoute);

function submit(email: string, ip?: string) {
  return app.request('/signup', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(ip ? { 'x-forwarded-for': ip } : {}),
    },
    body: new URLSearchParams({ email }).toString(),
  });
}

function countUsers(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
  return row.n;
}

/**
 * Reads the stored spelling straight out of SQLite.
 *
 * `findUserByEmail` normalizes its argument (#70), so it cannot tell us whether
 * the row itself was written normalized — it would find `dev@example.com` for
 * either spelling. Only raw SQL answers the question this asserts.
 */
function storedEmails(): string[] {
  return (getDb().prepare('SELECT email FROM users ORDER BY email').all() as { email: string }[]).map((r) => r.email);
}

describe('GET /signup', () => {
  it('serves a form that accepts an email address', async () => {
    const res = await app.request('/signup');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<form method="POST" action="/signup">');
    expect(html).toContain('name="email"');
  });

  it('redirects the other two paths developers try to the canonical one', async () => {
    for (const path of ['/register', '/sign-up']) {
      const res = await app.request(path);
      expect(res.status).toBe(301);
      expect(res.headers.get('location')).toBe('/signup');
    }
  });
});

describe('POST /signup', () => {
  it('provisions a free-plan user and a usable API key', async () => {
    const res = await submit('new@example.com');
    expect(res.status).toBe(201);

    const user = findUserByEmail('new@example.com');
    expect(user).not.toBeNull();
    expect(user?.plan).toBe('free');
    expect(user?.calls_limit).toBe(500);
    expect(user?.stripe_customer_id).toBeNull();

    const key = findApiKeyByEmail('new@example.com');
    expect(key?.key).toMatch(/^oge_sk_/);
    expect(key?.user_id).toBe(user?.id);

    // The key is shown once on the page so a mail outage cannot strand a new
    // account with no way to make its first call.
    expect(await res.text()).toContain(key?.key as string);
  });

  it('emails the key without letting a mail failure fail the request', async () => {
    const { sendWelcomeEmail } = await import('../../src/email/send');
    vi.mocked(sendWelcomeEmail).mockRejectedValueOnce(new Error('Resend is down'));

    const res = await submit('mailfail@example.com');

    // Account survives the outage, request still succeeds.
    expect(res.status).toBe(201);
    expect(findUserByEmail('mailfail@example.com')).not.toBeNull();
    expect(findApiKeyByEmail('mailfail@example.com')).not.toBeNull();
    expect(sendWelcomeEmail).toHaveBeenCalledWith('mailfail@example.com', expect.stringMatching(/^oge_sk_/), 'free');
  });

  it('does not duplicate the account on a repeat signup, and does not error', async () => {
    const first = await submit('dup@example.com');
    expect(first.status).toBe(201);
    const key = findApiKeyByEmail('dup@example.com')?.key;

    const second = await submit('dup@example.com');
    expect(second.status).toBe(200);
    expect(countUsers()).toBe(1);

    const html = await second.text();
    expect(html).toContain('That address already has a key');
    // A public form must not hand a live credential to whoever typed the address.
    expect(html).not.toContain(key as string);
    expect(html).toContain('/auth/login');

    // Nor mail one: re-sending on every submit turns a public form into a way
    // to put a live key in someone else's inbox. Once, for the first signup.
    const { sendWelcomeEmail } = await import('../../src/email/send');
    expect(sendWelcomeEmail).toHaveBeenCalledTimes(1);
  });

  it('resolves a case-varied repeat to the same single account', async () => {
    await submit('dev@example.com');
    const key = findApiKeyByEmail('dev@example.com')?.key;

    const res = await submit('Dev@Example.com');
    expect(res.status).toBe(200);
    expect(countUsers()).toBe(1);
    expect(await res.text()).toContain('That address already has a key');

    // Same account, same key, and the row is stored normalized — not under the
    // mixed-case spelling the second submit used.
    expect(findApiKeyByEmail('dev@example.com')?.key).toBe(key);
    expect(storedEmails()).toEqual(['dev@example.com']);
  });

  it('normalizes a mixed-case first-time signup before writing it', async () => {
    await submit('  Fresh@Example.COM ');
    expect(findUserByEmail('fresh@example.com')?.email).toBe('fresh@example.com');
    expect(findApiKeyByEmail('fresh@example.com')).not.toBeNull();
  });

  it('re-renders the form with an error for an invalid email', async () => {
    const res = await submit('not-an-email');
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('Please enter a valid email address.');
    expect(html).toContain('<form method="POST" action="/signup">');
    expect(countUsers()).toBe(0);
  });
});

describe('POST /signup rate limit', () => {
  const IP = '203.0.113.7';

  function view(ip: string) {
    return app.request('/signup', { headers: { 'x-forwarded-for': ip } });
  }

  it('does not spend the POST budget on GET page views', async () => {
    // The reason the limit is registered POST-only rather than path-wide. Under
    // a path-wide mount, twenty refreshes of the form would lock a developer
    // out of signing up at all — strictly worse than having no limit.
    for (let i = 0; i < 25; i++) {
      expect((await view(IP)).status).toBe(200);
    }

    const res = await submit('after-refreshes@example.com', IP);
    expect(res.status).toBe(201);
    expect(findUserByEmail('after-refreshes@example.com')).not.toBeNull();
  });

  it('refuses the 21st POST from one IP while GET stays open', async () => {
    // 20/hour is the limit, so the 20th still provisions.
    for (let i = 1; i <= 20; i++) {
      const res = await submit(`flood${i}@example.com`, IP);
      expect([i, res.status]).toEqual([i, 201]);
    }
    expect(countUsers()).toBe(20);

    // A full POST bucket must not cost a developer the page itself.
    const page = await view(IP);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<form method="POST" action="/signup">');

    const refused = await submit('flood21@example.com', IP);
    expect(refused.status).toBe(429);
    expect(countUsers()).toBe(20);
    expect(findUserByEmail('flood21@example.com')).toBeNull();

    // HTML form, HTML answer — and it states the real limit and the real reset
    // rather than a vague "try again later".
    const html = await refused.text();
    expect(html).toContain('Too many signups from this network');
    expect(html).toContain('20 signups an hour per IP address');
    expect(html).toMatch(/limit lifts at <strong>\d{2}:\d{2} UTC/);
    expect(html).not.toContain('rate_limit_exceeded');
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('counts per IP, so one flooder does not lock out everyone else', async () => {
    for (let i = 1; i <= 21; i++) {
      await submit(`noisy${i}@example.com`, IP);
    }

    const other = await submit('quiet@example.com', '198.51.100.4');
    expect(other.status).toBe(201);
  });
});
