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
    clientIp: resolveClientIp(c),
  });
});
