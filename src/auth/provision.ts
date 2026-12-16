import { createApiKey, createUser, findApiKeyByEmail, type Plan } from '../db';
import { sendWelcomeEmail } from '../email/send';
import { defer } from '../utils/defer';
import { normalizeEmail } from '../utils/email';

/** Step of the signup path a failure died on. Reported so a 500 is diagnosable from a curl. */
export type ProvisionStage = 'lookup' | 'create_user' | 'create_key';

/**
 * A provisioning failure that still knows which step it died on.
 *
 * Signup is the top of the only funnel there is, so every failure has to name
 * the step it died on. A bare 500 here (ATY-78) was undiagnosable from outside
 * for as long as it took to get production log access. The stage travels with
 * the error so both callers — the JSON API and the HTML page — report the same
 * thing without each re-deriving it.
 */
export class ProvisioningError extends Error {
  constructor(
    readonly stage: ProvisionStage,
    readonly cause: unknown,
  ) {
    super(`free account provisioning failed at stage=${stage}`);
    this.name = 'ProvisioningError';
  }
}

/** The address already had an account. Deliberately carries no credential. */
export interface ExistingAccountResult {
  created: false;
  /** The normalized address the existing account is keyed on. */
  email: string;
}

/** A brand-new account. The key is returned exactly once, to this caller. */
export interface NewAccountResult {
  created: true;
  /** The normalized address the account is keyed on. */
  email: string;
  apiKey: string;
  plan: Plan;
  limit: number;
  /** Ids for funnel attribution; the caller owns that call because it needs the request context. */
  userId: string;
  apiKeyId: string;
}

export type FreeAccountResult = ExistingAccountResult | NewAccountResult;

/**
 * Free-tier provisioning, shared by the JSON API (`POST /auth/register`) and the
 * self-serve signup page (`POST /signup`).
 *
 * The address is normalized through `normalizeEmail` before it is looked up or
 * written, so `Dev@Example.com` and `dev@example.com` resolve to one account.
 *
 * A repeat call writes nothing and returns `created: false` **without the
 * existing key**. Per DECISIONS.md Decision 4 (amended in #69): both entry
 * points are unauthenticated, so echoing a key back to anyone who types an
 * address is credential disclosure. Recovery goes through the rate-limited
 * magic-link flow at `/auth/login`, which proves possession of the mailbox.
 * For the same reason no mail is sent on a repeat call — otherwise a public
 * form becomes a way to put mail in someone else's inbox.
 *
 * The welcome email is deferred: the account row and the key are committed
 * before it is attempted, so a Resend outage costs the email, never the
 * account.
 *
 * @throws {ProvisioningError} carrying the stage the write died on.
 */
export function provisionFreeAccount(rawEmail: string): FreeAccountResult {
  const email = normalizeEmail(rawEmail);

  let stage: ProvisionStage = 'lookup';
  try {
    const existing = findApiKeyByEmail(email);
    if (existing) {
      return { created: false, email };
    }

    stage = 'create_user';
    const user = createUser(email, 'free');

    stage = 'create_key';
    const record = createApiKey(user.id);

    defer(sendWelcomeEmail(email, record.key, user.plan), 'sendWelcomeEmail');

    return {
      created: true,
      email,
      apiKey: record.key,
      plan: user.plan,
      limit: user.calls_limit,
      userId: user.id,
      apiKeyId: record.id,
    };
  } catch (err) {
    throw new ProvisioningError(stage, err);
  }
}
