import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Pins WHERE the quota gate is mounted, not what it does (that is covered
 * behaviourally in tests/middleware/auth.test.ts and the per-route tests).
 *
 * This reads src/index.ts as source on purpose. Every other test in this repo
 * mirrors the real middleware stack by hand, which means a mirror test can
 * never catch the mount drifting — the mirror drifts with it. src/index.ts
 * cannot be imported in a unit test (it calls start() and binds a port), so a
 * source-level assertion is the only thing that fails when someone reattaches
 * quotaGate() to a read endpoint.
 *
 * Background: ATY-298. The quota check used to live inside authMiddleware(),
 * so every route mounted with it inherited a 429 — including GET /usage, the
 * only endpoint that reports remaining quota, and GET /billing/portal, the
 * upgrade path itself. The gate is now opt-in per route.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(join(__dirname, '..', '..', 'src', 'index.ts'), 'utf8');

/**
 * Every `app.use('<path>', …)` middleware chain registered in src/index.ts,
 * as (path, chain-source) pairs. Non-greedy to the first `);`, which lands
 * after the last `middleware()` call in the chain.
 */
function mountsFor(path: string): string[] {
  const pattern = new RegExp(`app\\.use\\(\\s*'${path.replace(/[/*:]/g, '\\$&')}',([\\s\\S]*?)\\);`, 'g');
  return [...indexSource.matchAll(pattern)].map((m) => m[1]);
}

/** Routes that consume renders. The gate must be on every one of them. */
const METERED_PATHS = ['/render', '/render/batch', '/render/from-url', '/triggers/:id/fire'];

/**
 * Routes that are authenticated but consume nothing. The gate must be on none
 * of them — a user at quota still has to read their usage, reach the billing
 * portal, and manage their triggers.
 *
 * /templates is absent on purpose: ATY-252 moved both authMiddleware() and
 * planGate('custom_templates') into per-route mounts inside src/api/templates.ts,
 * so there is no path-wide mount here to audit. That invariant is pinned
 * separately below, so template CRUD cannot regain a quota gate unnoticed.
 */
const UNMETERED_AUTHED_PATHS = ['/usage', '/triggers', '/triggers/*', '/billing/*'];

/** Template CRUD is authenticated per-route, and renders nothing either way. */
const TEMPLATES_ROUTE_SOURCE = readFileSync(join(__dirname, '..', '..', 'src', 'api', 'templates.ts'), 'utf8');

describe('quotaGate mount placement in src/index.ts', () => {
  it('finds the mounts it claims to audit', () => {
    // Guards the regex itself: if src/index.ts is restructured so these stop
    // matching, this test must fail loudly rather than vacuously pass.
    for (const path of [...METERED_PATHS, ...UNMETERED_AUTHED_PATHS]) {
      expect(mountsFor(path), `no app.use('${path}', …) found in src/index.ts`).not.toHaveLength(0);
    }
  });

  it.each(UNMETERED_AUTHED_PATHS)('does not quota-gate %s', (path) => {
    for (const chain of mountsFor(path)) {
      expect(chain, `quotaGate() must not be mounted on ${path} — see ATY-298`).not.toContain('quotaGate');
    }
  });

  it('does not quota-gate template CRUD, which is mounted per-route', () => {
    // ATY-252 owns the per-route mount; this only pins that whichever way it is
    // mounted, template CRUD never consumes quota. Both halves must hold: no
    // path-wide mount in src/index.ts, and no gate on the per-route chains.
    expect(mountsFor('/templates'), 'ATY-252: /templates must stay per-route, not path-wide').toHaveLength(0);
    expect(mountsFor('/templates/*'), 'ATY-252: /templates/* must stay per-route, not path-wide').toHaveLength(0);
    expect(TEMPLATES_ROUTE_SOURCE, 'quotaGate() must not be mounted on template CRUD — see ATY-298').not.toContain(
      'quotaGate',
    );
  });

  it.each(METERED_PATHS)('quota-gates %s', (path) => {
    const chains = mountsFor(path);
    expect(
      chains.some((chain) => chain.includes('quotaGate')),
      `${path} consumes renders and must keep quotaGate()`,
    ).toBe(true);
  });

  it('keeps authMiddleware() ahead of quotaGate() on every metered chain', () => {
    // quotaGate() reads the `user` that authMiddleware() sets in context, so a
    // chain that ordered them the other way would silently never fire.
    for (const path of METERED_PATHS) {
      for (const chain of mountsFor(path)) {
        if (!chain.includes('quotaGate')) continue;
        const authIndex = indexSource.indexOf('authMiddleware', indexSource.indexOf(chain));
        const gateIndex = indexSource.indexOf('quotaGate', indexSource.indexOf(chain));
        // /triggers/:id/fire gates on its own line, authenticated by the
        // /triggers/* mount above it; the file order still holds.
        if (chain.includes('authMiddleware')) {
          expect(authIndex, `authMiddleware() must precede quotaGate() on ${path}`).toBeLessThan(gateIndex);
        } else {
          expect(
            indexSource.indexOf("app.use('/triggers/*', authMiddleware())"),
            `${path} relies on an earlier authMiddleware() mount that is missing`,
          ).toBeGreaterThan(-1);
        }
      }
    }
  });
});
