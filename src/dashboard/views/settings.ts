import type { UserRecord } from '../../db/index';
import { escapeHtml } from '../../utils/html';
import { SUPPORT_EMAIL } from '../account-deletion';

export function settingsView(user: UserRecord): string {
  return `<div class="page-header">
  <h1>Settings</h1>
</div>

<div class="table-card" style="padding:1.5rem">
  <div class="table-header">Account information</div>
  <div style="display:flex;flex-direction:column;gap:1rem;max-width:400px">
    <div>
      <div class="label">Email</div>
      <div style="padding:0.5rem;background:var(--bg-secondary, #1a1a2e);border-radius:4px">${escapeHtml(user.email)}</div>
    </div>
    <div>
      <div class="label">Account ID</div>
      <div style="padding:0.5rem;background:var(--bg-secondary, #1a1a2e);border-radius:4px"><code>${escapeHtml(user.id)}</code></div>
    </div>
    <div>
      <div class="label">Member since</div>
      <div style="padding:0.5rem;background:var(--bg-secondary, #1a1a2e);border-radius:4px">${escapeHtml(user.created_at)}</div>
    </div>
  </div>
</div>

<div class="table-card" style="padding:1.5rem;border-color:var(--danger, #e74c3c)">
  <div class="table-header" style="color:var(--danger, #e74c3c)">Danger zone</div>
  <p style="margin-bottom:1rem;color:var(--text-muted)">Permanently delete your account and all associated data. This action cannot be undone.</p>
  <div id="delete-account-error" role="alert"></div>
  <button type="button" class="btn btn-sm btn-secondary" style="color:var(--danger, #e74c3c);border-color:var(--danger, #e74c3c)"
    hx-delete="/dashboard/account"
    hx-target="#delete-account-error"
    hx-swap="innerHTML"
    hx-confirm="Are you sure you want to delete your account? This will cancel your subscription and permanently delete all data.">Delete account</button>
</div>`;
}

/**
 * Shown in place of a deletion that did not happen (ATY-549).
 *
 * The confirm dialog above promises the subscription will be cancelled. When
 * we cannot keep that promise we keep the account instead — so this text has
 * to say, unambiguously, that nothing was deleted and that billing continues.
 */
export function deleteAccountFailureView(reason: 'stripe_not_configured' | 'stripe_error'): string {
  const cause =
    reason === 'stripe_not_configured'
      ? 'Our billing provider is not reachable from this server right now.'
      : 'Our billing provider rejected the cancellation request.';

  return `<div class="table-card" style="padding:1rem;margin-bottom:1rem;border-color:var(--danger, #e74c3c)">
  <strong style="color:var(--danger, #e74c3c)">Your account was not deleted.</strong>
  <p style="margin:0.5rem 0 0;color:var(--text-muted)">
    ${cause} We did not delete your account, because deleting it would have left your
    subscription active with no way for you to cancel it. Nothing has changed — you are still
    signed in and your API keys still work.
  </p>
  <p style="margin:0.5rem 0 0;color:var(--text-muted)">
    Email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> and we will cancel the
    subscription and delete the account for you.
  </p>
</div>`;
}
