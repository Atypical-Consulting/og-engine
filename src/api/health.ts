import { Hono } from 'hono';
import pkg from '../../package.json' with { type: 'json' };
import { FONTS } from '../engine/fonts';
import { FORMAT_KEYS } from '../engine/formats';
import { TEMPLATE_NAMES } from '../engine/templates';
import { resolveClientIp } from '../middleware/client-ip';

export const healthRoute = new Hono();

/**
 * Identifies the running build, so "did my fix actually ship?" is one curl.
 *
 * `GIT_SHA` is baked in at image build time (see the Dockerfile) and is the
 * precise answer. `FLY_IMAGE_REF` and `FLY_MACHINE_VERSION` are injected by
 * Fly at runtime and change on every deploy, so they still distinguish one
 * release from the next when the sha was not passed. All three are build
 * identifiers, not secrets.
 */
function buildInfo() {
  return {
    commit: process.env.GIT_SHA?.trim() || null,
    image: process.env.FLY_IMAGE_REF?.trim() || null,
    machineVersion: process.env.FLY_MACHINE_VERSION?.trim() || null,
  };
}

/**
 * Reports which admin credentials are *configured*, never their values.
 *
 * `requireAdminBearer()` answers `500` when none of a route's accepted env vars
 * is set, and `401` when one is set but the presented bearer does not match.
 * That split makes presence externally readable for a route gated on a single
 * credential, and unreadable for one gated on two: `/admin/stats` accepts
 * `ADMIN_STATS_TOKEN` *or* `ADMIN_CRON_SECRET`, so a deployment holding only
 * `ADMIN_CRON_SECRET` answers with a `401` byte-identical to the one a fully
 * provisioned deployment answers with. Those two states call for opposite
 * remedies — provision a value and redeploy, versus hand out the value already
 * running — and no external probe separates them. One read here does, which is
 * the same reason `build` and `clientIp` are echoed.
 *
 * Booleans only, and the truthiness test is deliberately the one
 * `requireAdminBearer()` applies to the same variables, so an empty string
 * reads as unset in both places and this block cannot drift from the gate it
 * describes. Presence is not the credential: knowing a bearer is configured
 * brings a caller no closer to guessing it, and every route gated on one
 * credential already discloses exactly this much by construction.
 */
function adminAuthInfo() {
  return {
    statsToken: !!process.env.ADMIN_STATS_TOKEN,
    cronSecret: !!process.env.ADMIN_CRON_SECRET,
    errorLogToken: !!process.env.ERROR_LOG_TOKEN,
  };
}

/**
 * Echoes the rate limiter's own verdict on who the caller is.
 *
 * `resolveClientIp()` computes `{ key, source }` on every limited request and
 * then discards the source. Without echoing it, "is the limiter keyed on a
 * header the caller can set?" is only answerable by inferring from bucket
 * arithmetic across several requests — and two of the three possible answers
 * (proxy overwrote the forgery / proxy attests nothing at all) produce an
 * identical reading while calling for opposite remedies. One read here
 * separates all three.
 *
 * `/health` is not rate limited (see src/index.ts), so reading this cannot
 * contaminate a bucket, and `rateLimitKey()` — not `resolveClientIp()` — owns
 * the one-shot unattested warning, so reading this cannot consume that either.
 *
 * Disclosure is the caller's own address back to them, as any `ifconfig.me`
 * does, plus one enum. That is cheap against the cost of mis-reading an
 * unattested production topology.
 */
healthRoute.get('/health', (c) => {
  return c.json({
    status: 'ok',
    fonts: FONTS.map((f) => f.name),
    formats: FORMAT_KEYS,
    templates: TEMPLATE_NAMES,
    version: pkg.version,
    build: buildInfo(),
    adminAuth: adminAuthInfo(),
    clientIp: resolveClientIp(c),
  });
});
