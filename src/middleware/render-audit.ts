import type { Context } from 'hono';

/**
 * What a metered request actually rendered.
 *
 * `usageTracking()` bills *after* the handler has run, by which point the
 * handler has already consumed the request body (`c.req.json()` sets
 * `c.req.raw.bodyUsed`, so a later `clone()` throws). The middleware therefore
 * cannot recover the request on its own — the handler has to publish it.
 *
 * Every metered handler calls {@link setRenderAudit} once, on every path that
 * can return 2xx, before it returns. A successful metered response with no
 * audit is a bug, and `usageTracking()` logs it loudly rather than inventing a
 * plausible-looking row (see `UNATTRIBUTED_FORMAT`).
 */
export interface RenderAudit {
  /**
   * The body the caller sent, as JSON, **before** schema defaults are applied.
   *
   * This is deliberately the raw body and not the normalised config: the admin
   * output-format attribution in `src/db/index.ts` distinguishes "asked for
   * webp" from "said nothing and got the png default" by checking whether
   * `$.output.format` is present. Storing the Zod-defaulted object would make
   * every render look explicit and silently destroy that signal.
   *
   * For a multipart `/render` this is the JSON from the `data` form field; the
   * uploaded background image is not included.
   */
  requestPayload: object;

  /**
   * The *effective* card format (og/twitter/square/...) after schema defaults.
   *
   * Effective, not raw, because `render_history.format` answers "what did we
   * render", and a body that omits `format` really did render an OG card.
   */
  format: string;

  /** The effective template after schema defaults, when the endpoint resolves one. */
  template?: string;
}

/**
 * `render_history.format` for a successful metered response whose handler
 * published no audit. Never `'og'`: a wrong-but-plausible value is the failure
 * mode this whole mechanism exists to remove.
 */
export const UNATTRIBUTED_FORMAT = 'unknown';

const RENDER_AUDIT_KEY = 'renderAudit';

/** Publish what this request rendered, for `usageTracking()` to log. */
export function setRenderAudit(c: Context, audit: RenderAudit): void {
  c.set(RENDER_AUDIT_KEY as never, audit as never);
}

/** Read the audit published by the handler, if any. */
export function getRenderAudit(c: Context): RenderAudit | undefined {
  return c.get(RENDER_AUDIT_KEY as never) as RenderAudit | undefined;
}
