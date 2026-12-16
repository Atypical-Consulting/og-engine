import { describe, expect, it } from 'vitest';
import { billingView } from '../../src/dashboard/views/billing';
import type { Plan, UserRecord } from '../../src/db/index';

function userOn(plan: Plan): UserRecord {
  return {
    id: 'usr_test',
    email: 'buyer@example.com',
    plan,
    stripe_customer_id: null,
    stripe_subscription_id: null,
    calls_limit: 500,
    calls_used: 120,
    period_start: '2026-12-01',
    created_at: '2026-11-01',
    active: 1,
    stripe_subscription_status: null,
    stripe_event_created: null,
    period_event_created: null,
  };
}

describe('billingView upgrade control', () => {
  it('offers all three paid plans to a Free user who cannot reach the portal', () => {
    const html = billingView(userOn('free'), false);

    expect(html).toContain('href="/upgrade/starter"');
    expect(html).toContain('href="/upgrade/pro"');
    expect(html).toContain('href="/upgrade/scale"');
    // The dead end this replaces.
    expect(html).not.toContain('Subscribe to a paid plan to manage billing.');
  });

  it('prices every offer, so nobody is sent to Stripe without seeing the number', () => {
    const html = billingView(userOn('free'), false);

    expect(html).toContain('€10/mo');
    expect(html).toContain('€39/mo');
    expect(html).toContain('€99/mo');
  });

  it('never wraps an /upgrade/ link in hx-get — the route is a 302 to Stripe', () => {
    for (const plan of ['free', 'starter', 'pro', 'scale'] as const) {
      const html = billingView(userOn(plan), false);
      for (const anchor of html.match(/<a\b[^>]*>/g) ?? []) {
        if (anchor.includes('/upgrade/')) expect(anchor).not.toContain('hx-get');
      }
    }
  });

  it('marks the current paid plan instead of selling it again', () => {
    const html = billingView(userOn('pro'), false);

    expect(html).not.toContain('href="/upgrade/pro"');
    expect(html).toContain('Current plan</span>');
    expect(html).toContain('href="/upgrade/starter"');
    expect(html).toContain('href="/upgrade/scale"');
  });

  it('leaves the portal branch untouched for a paying user', () => {
    const paying = { ...userOn('pro'), stripe_customer_id: 'cus_123' };
    const html = billingView(paying, true);

    expect(html).toContain('<a href="/billing/portal" class="btn btn-primary">Manage Subscription</a>');
    expect(html).not.toContain('/upgrade/');
  });

  // ATY-39 ruling: portalAvailable is false for a real subscriber whenever
  // STRIPE_SECRET_KEY is unset. Selling that user a tier is a double-bill.
  it('never sells a tier to a user who already has a Stripe customer', () => {
    const subscriber = { ...userOn('starter'), stripe_customer_id: 'cus_123' };
    const html = billingView(subscriber, false);

    expect(html).not.toContain('/upgrade/');
  });
});
