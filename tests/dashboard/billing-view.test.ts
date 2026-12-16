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

  // ATY-559. The CTA must point at the session-reading dashboard hop, never at
  // the bearer-only API route: a plain anchor is a top-level navigation with no
  // `Authorization` header, and `/billing/*` 401s with JSON before the handler
  // runs. `portalAvailable` is still the gate — only the destination changed.
  it('points Manage Subscription at the browser door, not the JSON one', () => {
    const paying = { ...userOn('pro'), stripe_customer_id: 'cus_123' };
    const html = billingView(paying, true);

    expect(html).toContain('<a href="/dashboard/billing/portal" class="btn btn-primary">Manage Subscription</a>');
    expect(html).not.toContain('href="/billing/portal"');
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

/**
 * ATY-536. ATY-337 defers the quota drop on a mid-period step-down, so the two
 * cards show "Starter" beside "/ 50,000" for a whole billing period. Without a
 * sentence reconciling them a customer reads it as a billing error — the
 * support ticket this caption exists to prevent.
 */
describe('billingView held-quota explanation', () => {
  /** Pro → Starter, 31,402 renders into the month. The issue's own example. */
  const steppedDown = { ...userOn('starter'), calls_limit: 50_000, calls_used: 31_402 };

  it('names the held number and the incoming limit after a step-down', () => {
    const html = billingView(steppedDown, false);

    expect(html).toContain('keep the 50,000 renders you already paid for');
    expect(html).toContain('until your next invoice is paid');
    expect(html).toContain('Starter&rsquo;s 10,000 applies from then.');
    expect(html).toContain('<span class="badge badge-green">Quota held until renewal</span>');
  });

  // The literal trigger is `invoice.paid`, not a calendar date: a failed first
  // charge puts days between the renewal date and the reset, so "at renewal"
  // would be a date the customer watches pass with nothing happening.
  it('gives the precise trigger in the caption, not a renewal date', () => {
    expect(billingView(steppedDown, false)).not.toContain('applies at renewal');
  });

  // `users` has no previous-plan column, and a reverse lookup through
  // PLAN_LIMITS understates a double step-down. Scale → Pro → Starter still
  // holds 200,000; naming "Pro" here would be off by 150,000 renders.
  it('names the real held number on a double step-down, and no previous plan', () => {
    const doubleStepDown = { ...userOn('starter'), calls_limit: 200_000, calls_used: 31_402 };
    const html = billingView(doubleStepDown, false);

    expect(html).toContain('keep the 200,000 renders you already paid for');
    expect(html).not.toContain('keep the 50,000 renders');
    expect(html).not.toContain('Pro&rsquo;s');
    expect(html).not.toContain('Scale&rsquo;s');
  });

  // The regression risk is showing a reassurance to everyone.
  it('renders nothing extra for a Starter customer on Starter’s own limit', () => {
    const onPlan = { ...userOn('starter'), calls_limit: 10_000, calls_used: 3_140 };
    const html = billingView(onPlan, false);

    expect(html).not.toContain('Quota held until renewal');
    expect(html).not.toContain('renders you already paid for');
  });

  // A cancellation applies immediately and has nothing to hold.
  it('renders nothing extra on the Free plan', () => {
    const html = billingView(userOn('free'), false);

    expect(html).not.toContain('Quota held until renewal');
    expect(html).not.toContain('renders you already paid for');
  });
});
