import { Hono } from 'hono';
import { z } from 'zod';
import { attributeSignup } from '../analytics/attribution';
import { ProvisioningError, provisionFreeAccount } from '../auth/provision';
import { analyticsEnabled } from '../middleware/analytics';
import { emailField } from '../utils/email';

export const registerRoute = new Hono();

// `emailField` normalises before it validates, so a pasted address with stray
// whitespace or mixed case signs up instead of 400-ing, and everything
// downstream only ever sees the canonical form the Stripe checkout has to match.
const registerSchema = z.object({
  email: emailField('A valid email address is required.'),
});

registerRoute.post('/auth/register', async (c) => {
  const raw = await c.req.json().catch(() => null);
  if (!raw) {
    return c.json(
      {
        error: 'invalid_request',
        message: 'Request body must be valid JSON.',
        docs: 'https://og-engine.com/api-reference/errors#invalid_request',
      },
      400,
    );
  }

  const parsed = registerSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
    }));
    return c.json(
      {
        error: 'invalid_request',
        message: issues[0]?.message ?? 'Validation failed.',
        details: { fields: issues },
        docs: 'https://og-engine.com/api-reference/errors#invalid_request',
      },
      400,
    );
  }

  // Normalization, duplicate detection, the stage-tagged failure and the
  // deferred welcome email all live in provisionFreeAccount, shared with the
  // signup page at POST /signup.
  try {
    const result = provisionFreeAccount(parsed.data.email);

    // Per DECISIONS.md Decision 4 (amended in #69): duplicate registration must
    // NOT return the existing key. This endpoint is unauthenticated, so echoing
    // a key back to anyone who guesses an email is credential disclosure. The
    // caller recovers the key themselves via POST /auth/send-link — we do not
    // send mail here, or an anonymous caller could put mail in someone else's
    // inbox.
    if (!result.created) {
      return c.json(
        {
          error: 'account_exists',
          message:
            'An account already exists for this email. Log in at https://og-engine.com/auth/login to retrieve your API key.',
          docs: 'https://og-engine.com/api-reference/errors#account_exists',
        },
        409,
      );
    }

    // Only new users are attributed: a repeat registration returned 409 above,
    // so replaying this request can never double-count the funnel. Never throws.
    if (analyticsEnabled()) {
      attributeSignup(c, result.userId, result.apiKeyId);
    }

    return c.json(
      {
        apiKey: result.apiKey,
        plan: result.plan,
        limit: result.limit,
        message: `API key created. Also sent to ${result.email}.`,
      },
      201,
    );
  } catch (err) {
    // Signup is the top of the only funnel there is, so every failure here has
    // to name the step it died on. A bare 500 (ATY-78) was undiagnosable from
    // outside for as long as it took to get production log access.
    const stage = err instanceof ProvisioningError ? err.stage : 'unknown';
    console.error(`[register] failed at stage=${stage}:`, err);
    return c.json(
      {
        error: 'server_error',
        message: 'An unexpected error occurred.',
        // The stage name carries no PII and no secret, and it is the difference
        // between diagnosing this from a curl and needing production log access.
        details: { stage },
        docs: 'https://og-engine.com/api-reference/errors#server_error',
      },
      500,
    );
  }
});
