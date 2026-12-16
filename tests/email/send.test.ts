import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock resend before importing send module
vi.mock('resend', () => {
  const mockSend = vi.fn().mockResolvedValue({ id: 'mock-email-id' });
  return {
    // biome-ignore lint/complexity/useArrowFunction: function keyword required for new Resend() constructor mock
    Resend: vi.fn().mockImplementation(function () {
      return { emails: { send: mockSend } };
    }),
  };
});

describe('email/send', () => {
  beforeEach(() => {
    process.env.RESEND_API_KEY = 're_test_123';
  });

  afterEach(() => {
    delete process.env.RESEND_API_KEY;
    vi.resetModules();
  });

  it('sendWelcomeEmail sends with correct fields', async () => {
    const { sendWelcomeEmail } = await import('../../src/email/send');
    await sendWelcomeEmail('user@example.com', 'oge_sk_abc123', 'free');
    const { Resend } = await import('resend');
    const instance = new Resend('test');
    expect(instance.emails.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'user@example.com',
        from: expect.stringContaining('OG Engine'),
        subject: expect.stringContaining('API Key'),
      }),
    );
  });

  it('sendUpgradeEmail sends with plan info', async () => {
    const { sendUpgradeEmail } = await import('../../src/email/send');
    await sendUpgradeEmail('user@example.com', 'pro');
    const { Resend } = await import('resend');
    const instance = new Resend('test');
    expect(instance.emails.send).toHaveBeenCalled();
  });

  it('sendDowngradeEmail sends downgrade notice', async () => {
    const { sendDowngradeEmail } = await import('../../src/email/send');
    await sendDowngradeEmail('user@example.com');
    const { Resend } = await import('resend');
    const instance = new Resend('test');
    expect(instance.emails.send).toHaveBeenCalled();
  });

  // ATY-332 / ATY-337. These assertions exist because this email makes promises
  // about money the customer has already spent. The copy is owned by ATY-332's
  // `downgrade-email` document, revision 4; each check below is one of the seven
  // things its §10 asks a reviewer to confirm.
  describe('sendTierDowngradeEmail', () => {
    async function sent(
      ...args: [string, 'starter' | 'pro' | 'scale', 'starter' | 'pro' | 'scale', number, number]
    ): Promise<{ subject: string; html: string }> {
      const { sendTierDowngradeEmail } = await import('../../src/email/send');
      await sendTierDowngradeEmail(...args);
      const { Resend } = await import('resend');
      const instance = new Resend('test');
      const call = vi.mocked(instance.emails.send).mock.calls.at(-1)?.[0] as { subject: string; html: string };
      return call;
    }

    it('promises the held ceiling, not the new plan limit, on Pro → Starter', async () => {
      const { subject, html } = await sent('down@example.com', 'starter', 'pro', 31_402, 50_000);

      // Not sendUpgradeEmail's subject — reusing it would thread a downgrade
      // into the same conversation as a congratulation.
      expect(subject).toBe('OG Engine plan changed to Starter');
      expect(subject).not.toContain("You're now on");
      expect(html).not.toContain('Plan upgraded!');

      expect(html).toContain('Your current quota is not cut today.');
      expect(html).toContain('You keep the <strong>50,000</strong> renders you already paid for');
      expect(html).toContain('you are at 31,402 of them');
      expect(html).toContain('the Starter limit of 10,000 takes over');
      expect(html).toContain('€10/month');
      expect(html).toContain('down from 50,000 on Pro');
    });

    // The held ceiling is the stored column, which after a Scale → Pro step-down
    // is 200,000 while the plan label says `pro`. A PLAN_LIMITS[previousPlan]
    // lookup would print 50,000 and understate the customer's quota by 150,000.
    it('prints the real held ceiling, not the previous plan catalogue limit', async () => {
      const { html } = await sent('double@example.com', 'starter', 'pro', 1_204, 200_000);
      expect(html).toContain('You keep the <strong>200,000</strong> renders you already paid for');
      expect(html).not.toContain('You keep the <strong>50,000</strong>');
      // Revision 3: the opening clause must not name 50,000 either — two figures
      // for the same ceiling, one sentence apart, and the first one false.
      expect(html).not.toContain('down from 50,000 on Pro');
      expect(html).toContain('down from Pro.');
    });

    it('invents no renewal date — there is none in the schema to print', async () => {
      const { html } = await sent('nodate@example.com', 'starter', 'pro', 31_402, 50_000);
      expect(html).toContain('until your next invoice is paid');
      expect(html).not.toMatch(
        /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/,
      );
    });

    // Quota is deferred; feature gates are not. Without "from now" a reader
    // would carry the deferral promise down onto the feature sentence.
    it('names only enforced features as lost, and says they go now', async () => {
      const { html } = await sent('batch@example.com', 'starter', 'pro', 10, 50_000);
      expect(html).toContain('No longer included, from now: Batch rendering.');
      // No planGate('cdn') call site exists, so nothing is lost there.
      expect(html).not.toMatch(/CDN/i);
      // Output formats are ungated on every plan, including Free (ATY-188).
      expect(html).not.toMatch(/WebP|\bPDF\b/i);
    });

    it('omits the feature sentence entirely when the step-down costs no gate', async () => {
      const { html } = await sent('scale@example.com', 'pro', 'scale', 10, 200_000);
      expect(html).toContain('Custom JSON templates');
      const { html: starterToFreeOfGates } = await sent('nogate@example.com', 'starter', 'starter', 10, 10_000);
      expect(starterToFreeOfGates).not.toContain('No longer included');
    });

    // Fires on the already-spent ceiling, never on the new plan's limit. The
    // revision-1 bug compared against `limit` and would tell a customer with
    // 18,598 renders of head-room that they were out of quota.
    it('explains a 429 only when the kept ceiling was already spent', async () => {
      const { html: headroom } = await sent('ok@example.com', 'starter', 'pro', 31_402, 50_000);
      expect(headroom).not.toContain('429 quota_exceeded');

      const { html: spent } = await sent('spent@example.com', 'starter', 'pro', 50_000, 50_000);
      expect(spent).toContain('You had already used all 50,000 renders in this period before this change');
      expect(spent).toContain('429 quota_exceeded');
      expect(spent).toContain('Changing plan neither caused this nor shortens it.');
    });

    // Revision 4's four changes. Each assertion below fails if one of them is
    // reverted, and none restates something an earlier test already covers. The
    // mail-client render checklist (ATY-332) could not settle any of these from a
    // string assertion, which is exactly why they are pinned here instead.
    it('wraps the body in the container, so the text cannot run the inbox width', async () => {
      const { html } = await sent('box@example.com', 'starter', 'pro', 31_402, 50_000);
      expect(html).toContain('<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;">');
      expect(html.trimEnd().endsWith('</div>')).toBe(true);
    });

    it('carries a chosen preheader instead of letting the inbox quote the first sentence', async () => {
      const { html } = await sent('pre@example.com', 'starter', 'pro', 31_402, 50_000);
      expect(html).toContain(
        'Your quota is not cut today: you keep the renders you already paid for until your next invoice.',
      );
      // mso-hide:all is what keeps it out of the Word engine's rendered body.
      expect(html).toContain('mso-hide:all');
      // It must precede the heading, or the inbox preview quotes the heading.
      expect(html.indexOf('mso-hide:all')).toBeLessThan(html.indexOf('<h2>'));
    });

    // The old block told a customer to curl an endpoint that answers with
    // {"url":"…"} (src/api/billing.ts:32) and then stopped. Someone reading a
    // step-down confirmation is worried about money, not reaching for a terminal.
    it('leads with the clickable billing page and never tells the customer to curl', async () => {
      const { html } = await sent('portal@example.com', 'starter', 'pro', 31_402, 50_000);
      expect(html).not.toContain('curl ');
      expect(html).not.toContain('<pre');
      expect(html).toContain('<a href="https://og-engine.com/dashboard/billing">your billing page</a>');
      // The API path survives as a trailing clause, and now says what comes back.
      expect(html).toContain('returns the portal URL as JSON');
      expect(html.indexOf('your billing page')).toBeLessThan(html.indexOf('GET /billing/portal'));
    });

    it('styles every inline code span, and keeps the bold to two runs', async () => {
      const { html: spent } = await sent('code@example.com', 'starter', 'pro', 50_000, 50_000);
      // A bare <code> is unstyled in the clients that supply no default for it,
      // and these strings exist to be matched against a developer's own logs.
      expect(spent).not.toMatch(/<code>/);
      expect(spent.match(/<code style="/g)?.length).toBe(4);

      // Four <strong> runs across two sentences emphasised nothing. Only the two
      // carrying the reassurance survive: the promise, and the ceiling it protects.
      const { html } = await sent('bold@example.com', 'starter', 'pro', 31_402, 50_000);
      expect(html.match(/<strong>/g)?.length).toBe(2);
      expect(html).toContain('<strong>Your current quota is not cut today.</strong>');
      expect(html).toContain('<strong>50,000</strong>');
      expect(html).not.toContain('<strong>Starter</strong>');
    });

    // The figures have to match what the pricing page published to the customer
    // who bought from it, character for character, on whatever locale the
    // production image resolves to. ATY-546 owns the default itself.
    it('prints comma thousands separators regardless of the runtime default locale', async () => {
      const { html } = await sent('locale@example.com', 'starter', 'pro', 31_402, 50_000);
      expect(html).toContain('50,000');
      expect(html).toContain('31,402');
      expect(html).toContain('10,000');
      // de-DE renders 50.000, fr-FR a narrow no-break space. Neither may appear.
      expect(html).not.toMatch(/\d{2}[.  ]\d{3}/);
    });

    it('skips silently when RESEND_API_KEY is not set', async () => {
      delete process.env.RESEND_API_KEY;
      const { sendTierDowngradeEmail } = await import('../../src/email/send');
      await expect(
        sendTierDowngradeEmail('down@example.com', 'starter', 'pro', 31_402, 50_000),
      ).resolves.toBeUndefined();
    });
  });

  it('skips silently when RESEND_API_KEY is not set', async () => {
    delete process.env.RESEND_API_KEY;
    const { sendWelcomeEmail } = await import('../../src/email/send');
    // Should not throw
    await expect(sendWelcomeEmail('user@example.com', 'oge_sk_abc', 'free')).resolves.toBeUndefined();
  });
});
