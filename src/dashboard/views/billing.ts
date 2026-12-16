import type { Plan, UserRecord } from '../../db/index';
import { escapeHtml } from '../../utils/html';

const PLAN_PRICES: Record<Plan, string> = {
  free: 'Free',
  starter: '\u20AC10/mo',
  pro: '\u20AC39/mo',
  scale: '\u20AC99/mo',
};

const PLAN_NAMES: Record<Plan, string> = {
  free: 'Free',
  starter: 'Starter',
  pro: 'Pro',
  scale: 'Scale',
};

/**
 * The paid tiers, cheapest first. Each one maps to `GET /upgrade/:plan`
 * (src/api/upgrade.ts), which is a server 302 to the tier's Stripe Payment Link
 * with the logged-in user's identity attached.
 */
const PAID_PLANS: Plan[] = ['starter', 'pro', 'scale'];

function usagePercent(user: UserRecord): number {
  if (user.calls_limit === 0) return 0;
  return Math.min(100, Math.round((user.calls_used / user.calls_limit) * 100));
}

function progressClass(pct: number): string {
  if (pct >= 90) return 'progress-fill danger';
  if (pct >= 80) return 'progress-fill warning';
  return 'progress-fill';
}

/**
 * The upgrade control shown to anyone who cannot reach the Stripe portal yet.
 *
 * Deliberately plain `href`s: `/upgrade/:plan` answers with a 302 to Stripe, so
 * it has to be a real navigation. An `hx-get` would swap the redirect target
 * into `#main-content` instead of sending the buyer to checkout.
 *
 * The user's own plan is marked current rather than offered again — a Starter
 * user clicking "Upgrade to Starter" would buy what they already have.
 */
function upgradeOptions(current: Plan): string {
  const cards = PAID_PLANS.map((plan) => {
    const action =
      plan === current
        ? `<span class="badge badge-green">Current plan</span>`
        : `<a href="/upgrade/${plan}" class="btn btn-primary">Upgrade to ${PLAN_NAMES[plan]}</a>`;

    return `    <div class="plan-option">
      <div class="label">${escapeHtml(PLAN_NAMES[plan])}</div>
      <div class="value">${PLAN_PRICES[plan]}</div>
      <div style="margin-top:0.75rem">${action}</div>
    </div>`;
  }).join('\n');

  return `<div class="plan-options">
${cards}
  </div>`;
}

/**
 * What goes under "Subscription management" when the portal is unreachable.
 *
 * `portalAvailable` is `!!stripe_customer_id && !!STRIPE_SECRET_KEY` — two
 * unrelated facts. A real subscriber on a boot where the Fly secret failed to
 * attach has a customer id and no portal, and selling them a tier there is the
 * double-bill the Growth Lead ruled out on ATY-39. So the buy control is gated
 * on the customer id alone; the unreachable-portal state keeps its old text.
 */
function subscriptionActions(user: UserRecord): string {
  if (user.stripe_customer_id) {
    return `<p style="color:var(--text-muted)">Subscribe to a paid plan to manage billing.</p>`;
  }
  return upgradeOptions(user.plan);
}

export function billingView(user: UserRecord, portalAvailable: boolean): string {
  const pct = usagePercent(user);

  const portalLink = portalAvailable
    ? `<a href="/billing/portal" class="btn btn-primary">Manage Subscription</a>`
    : subscriptionActions(user);

  return `<div class="page-header">
  <h1>Billing</h1>
</div>

<div class="stats-grid">
  <div class="stat-card">
    <div class="label">Current plan</div>
    <div class="value">${escapeHtml(PLAN_NAMES[user.plan])}</div>
    <div class="sub">${PLAN_PRICES[user.plan]}</div>
  </div>

  <div class="stat-card">
    <div class="label">Usage this period</div>
    <div class="value">${user.calls_used.toLocaleString()} / ${user.calls_limit.toLocaleString()}</div>
    <div class="progress">
      <div class="${progressClass(pct)}" style="width: ${pct}%"></div>
    </div>
    <div class="sub">${pct}% used</div>
  </div>

  <div class="stat-card">
    <div class="label">Period started</div>
    <div class="value">${escapeHtml(user.period_start)}</div>
  </div>
</div>

<div class="table-card" style="padding:1.5rem">
  <div class="table-header">Subscription management</div>
  ${portalLink}
</div>`;
}
