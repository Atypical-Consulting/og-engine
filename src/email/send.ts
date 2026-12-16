import { Resend } from 'resend';
import { PAID_PLAN_SPECS, type PaidPlan } from '../billing/prices';
import { PLAN_LIMITS, type Plan } from '../db';
import { canAccessFeature } from '../middleware/auth';

function getResend(): Resend | null {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new Resend(apiKey);
}

const FROM = process.env.EMAIL_FROM ?? 'OG Engine <delivered@resend.dev>';

export async function sendWelcomeEmail(email: string, apiKey: string, plan: Plan): Promise<void> {
  const resend = getResend();
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set — skipping welcome email');
    return;
  }

  const limit = PLAN_LIMITS[plan];

  await resend.emails.send({
    from: FROM,
    to: email,
    subject: 'Your OG Engine API Key',
    html: `
      <h2>Welcome to OG Engine!</h2>
      <p>Your API key (plan: <strong>${plan}</strong>, ${limit.toLocaleString()} renders/month):</p>
      <code style="background:#f0f0f0;padding:8px 16px;border-radius:4px;font-size:16px;display:inline-block;margin:8px 0;">
        ${apiKey}
      </code>
      <p>Quick start:</p>
      <pre style="background:#f0f0f0;padding:12px;border-radius:4px;overflow-x:auto;">curl -X POST https://og-engine.com/render \\
  -H "Authorization: Bearer ${apiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"format":"og","title":"Hello World"}'</pre>
      <p><a href="https://og-engine.com/quick-start/">Read the docs →</a></p>
    `,
  });
}

export async function sendUpgradeEmail(email: string, plan: Plan): Promise<void> {
  const resend = getResend();
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set — skipping upgrade email');
    return;
  }

  const limit = PLAN_LIMITS[plan];

  await resend.emails.send({
    from: FROM,
    to: email,
    subject: `You're now on OG Engine ${plan.charAt(0).toUpperCase() + plan.slice(1)}`,
    html: `
      <h2>Plan upgraded!</h2>
      <p>Your plan is now <strong>${plan}</strong> with <strong>${limit.toLocaleString()}</strong> renders/month.</p>
      <p>Manage your subscription — change plan, update your card, or cancel — from your dashboard:</p>
      <p><a href="https://og-engine.com/dashboard/billing"
           style="display:inline-block;background:#38ef7d;color:#111;font-weight:bold;text-decoration:none;padding:12px 24px;border-radius:6px;margin:8px 0;">
          Manage subscription
        </a></p>
      <p style="color:#888;font-size:13px;">Or copy this link: https://og-engine.com/dashboard/billing</p>
      <p><a href="https://og-engine.com/pricing">View all plans →</a></p>
    `,
  });
}

/**
 * Paid features that are actually enforced, and what to call them.
 *
 * Derived against `canAccessFeature` below rather than hand-listed per plan, so
 * a change to `FEATURE_GATES` cannot leave this email claiming a customer lost
 * something they still have.
 *
 * `cdn` is deliberately absent even though `FEATURE_GATES` lists it: there is no
 * `planGate('cdn')` call site and no caching behaviour in the codebase, so a
 * step-down costs nothing there. Announcing its removal would be announcing the
 * loss of something the customer never had (ATY-367 owns the published claim).
 * Output formats are never gated at all — png, webp and pdf work on every plan
 * including Free (ATY-188) — so a downgrade never costs a format.
 */
const ENFORCED_FEATURE_LABELS: Record<string, string> = {
  batch: 'Batch rendering',
  custom_templates: 'Custom JSON templates',
};

/**
 * Inline `<code>` styling for the step-down email.
 *
 * Deliberately not a copy of `sendWelcomeEmail`'s `<code>` style above: that one
 * carries `display:inline-block;font-size:16px;margin:8px 0;` because it wraps a
 * standalone API key on its own line. Applied to `429 quota_exceeded` mid-sentence
 * those block-level parts break the line box. Same background, padding and radius
 * — the family resemblance that matters — without the parts that do not transfer.
 *
 * Needed because a bare `<code>` is unstyled in the clients that do not supply a
 * default for it, and the API strings in this email are printed precisely so a
 * developer can match them against their own logs (ATY-332 revision 4, item 3).
 */
const INLINE_CODE = 'background:#f0f0f0;padding:2px 6px;border-radius:3px;font-family:monospace;';

/**
 * Confirms a mid-period step-down from one paid tier to a cheaper one
 * (Pro → Starter, Scale → Pro, Scale → Starter).
 *
 * Not `sendDowngradeEmail`: that one fires on `customer.subscription.deleted`,
 * where the customer leaves for Free and nothing is held open. This one is for a
 * subscriber who is still paying us, and its whole job is to answer the fear
 * that made them hesitate — that stepping down breaks the integration they have
 * in production today. It does not, since ATY-337: `deferredCallsLimit` keeps
 * the ceiling they already paid for until the next `invoice.paid`.
 *
 * `heldLimit` is the `calls_limit` column read *before* the transition, not
 * `PLAN_LIMITS[previousPlan]`. A Scale subscriber who stepped down to Pro
 * mid-period is labelled `pro` while still holding 200,000; stepping down again
 * in the same period, the lookup would say 50,000 and understate their own quota
 * by 150,000 renders. Read the column.
 *
 * Copy owned by ATY-332 (`downgrade-email` document, revision 4) — every
 * sentence below is theirs. Do not reword it here.
 */
export async function sendTierDowngradeEmail(
  email: string,
  plan: PaidPlan,
  previousPlan: PaidPlan,
  callsUsed: number,
  heldLimit: number,
): Promise<void> {
  const resend = getResend();
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set — skipping tier downgrade email');
    return;
  }

  const limit = PLAN_LIMITS[plan];
  const previousLimit = PLAN_LIMITS[previousPlan];
  const planName = plan.charAt(0).toUpperCase() + plan.slice(1);
  const previousPlanName = previousPlan.charAt(0).toUpperCase() + previousPlan.slice(1);
  const price = PAID_PLAN_SPECS[plan].unitAmount / 100;

  // Fires only when the ceiling they are *keeping* was already spent, which the
  // plan change neither caused nor shortens. Comparing against the new plan's
  // `limit` instead would tell a customer with tens of thousands of renders left
  // that they are out of quota.
  const overQuotaHtml =
    callsUsed >= heldLimit
      ? `<p>You had already used all ${heldLimit.toLocaleString('en-US')} renders in this period before this change, so <code style="${INLINE_CODE}">/render</code> keeps returning <code style="${INLINE_CODE}">429 quota_exceeded</code> until the counter resets. <code style="${INLINE_CODE}">/validate</code> keeps working and never costs quota. Changing plan neither caused this nor shortens it.</p>`
      : '';

  const lost = Object.keys(ENFORCED_FEATURE_LABELS)
    .filter((feature) => canAccessFeature(previousPlan, feature) && !canAccessFeature(plan, feature))
    .map((feature) => ENFORCED_FEATURE_LABELS[feature]);

  // "from now" is load-bearing: the paragraph above promises the old ceiling
  // until renewal, and without those two words a reader would reasonably assume
  // the feature loss is deferred too. It is not, by design — a held ceiling
  // honours money already spent, a held gate hands a Pro feature to a Starter
  // subscriber.
  const lostFeaturesHtml = lost.length > 0 ? `<p>No longer included, from now: ${lost.join(', ')}.</p>` : '';

  // On a second step-down inside one period the catalogue limit of the plan they
  // are leaving is not the ceiling they actually held: a Scale subscriber stepped
  // down to Pro is labelled `pro` while holding 200,000. Naming 50,000 here would
  // contradict the held ceiling named in the next sentence, so when the two
  // disagree the clause names the plan and drops the number.
  const previousAllowance =
    heldLimit === previousLimit ? `${previousLimit.toLocaleString('en-US')} on ${previousPlanName}` : previousPlanName;

  await resend.emails.send({
    from: FROM,
    to: email,
    subject: `OG Engine plan changed to ${planName}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;">
        <span style="display:none;max-height:0;overflow:hidden;mso-hide:all;">Your quota is not cut today: you keep the renders you already paid for until your next invoice.</span>
        <h2>Plan changed</h2>
        <p>Your plan is now ${planName} (€${price}/month) with ${limit.toLocaleString('en-US')} renders/month — down from ${previousAllowance}.</p>
        <p><strong>Your current quota is not cut today.</strong> You keep the <strong>${heldLimit.toLocaleString('en-US')}</strong> renders you already paid for until your next invoice is paid — you are at ${callsUsed.toLocaleString('en-US')} of them. When that invoice is paid, the counter resets to zero and the ${planName} limit of ${limit.toLocaleString('en-US')} takes over.</p>
        ${overQuotaHtml}
        ${lostFeaturesHtml}
        <p>Your invoices, payment method and plan changes are in the billing portal. Open it from <a href="https://og-engine.com/dashboard/billing">your billing page</a> — the "Manage Subscription" button goes straight to Stripe. If you would rather stay in the terminal, <code style="${INLINE_CODE}">GET /billing/portal</code> with your API key returns the portal URL as JSON.</p>
        <p>Need the bigger quota again? <a href="https://og-engine.com/pricing">Switch back anytime →</a></p>
      </div>
    `,
  });
}

export async function sendMagicLinkEmail(email: string, verifyUrl: string): Promise<void> {
  const resend = getResend();
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set — skipping magic link email');
    console.info(`[email] Magic link verify URL: ${verifyUrl}`);
    return;
  }

  await resend.emails.send({
    from: FROM,
    to: email,
    subject: 'Log in to OG Engine',
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;">
        <h2 style="color:#111;">Log in to OG Engine</h2>
        <p style="color:#555;">Click the button below to log in to your dashboard. This link expires in 15 minutes.</p>
        <a href="${verifyUrl}"
           style="display:inline-block;background:#38ef7d;color:#111;font-weight:bold;text-decoration:none;padding:12px 24px;border-radius:6px;margin:16px 0;">
          Log in to Dashboard
        </a>
        <p style="color:#888;font-size:13px;">If you didn't request this email, you can safely ignore it.</p>
        <p style="color:#888;font-size:13px;">Or copy this link: ${verifyUrl}</p>
      </div>
    `,
  });
}

export async function sendDowngradeEmail(email: string): Promise<void> {
  const resend = getResend();
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set — skipping downgrade email');
    return;
  }

  await resend.emails.send({
    from: FROM,
    to: email,
    subject: 'OG Engine subscription cancelled',
    html: `
      <h2>Subscription cancelled</h2>
      <p>Your plan has been downgraded to <strong>Free</strong> (500 renders/month).</p>
      <p>Your API key is still active — you can keep using OG Engine on the free tier.</p>
      <p>Changed your mind? <a href="https://og-engine.com/pricing">Resubscribe anytime →</a></p>
    `,
  });
}
