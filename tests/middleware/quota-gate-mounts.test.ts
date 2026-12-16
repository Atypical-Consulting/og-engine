import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Pins WHERE the quota gate and the usage meter are mounted, not what they do
 * (that is covered behaviourally in tests/middleware/auth.test.ts,
 * tests/api/batch-metering.test.ts, tests/api/trigger-metering.test.ts and the
 * per-route tests).
 *
 * This reads src/index.ts as source on purpose. Every other test in this repo
 * mirrors the real middleware stack by hand, which means a mirror test can
 * never catch the mount drifting — the mirror drifts with it. src/index.ts
 * cannot be imported in a unit test (it calls start() and binds a port), so a
 * source-level assertion is the only thing that fails when someone reattaches
 * quotaGate() to a read endpoint or drops usageTracking() from a render one.
 *
 * Background: ATY-298. The quota check used to live inside authMiddleware(),
 * so every route mounted with it inherited a 429 — including GET /usage, the
 * only endpoint that reports remaining quota, and GET /billing/portal, the
 * upgrade path itself. The gate is now opt-in per route.
 *
 * Background: ATY-302. Opt-in cuts both ways. /triggers/:id/fire had the gate
 * but no meter, so it rendered for free and never appeared in GET /usage. Both
 * halves are now asserted off the same METERED_PATHS list.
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

/**
 * Routes that consume renders. The gate must be on every one of them, and so
 * must the meter — a gated-but-unmetered route renders for free up to the limit.
 */
const METERED_PATHS = ['/render', '/render/batch', '/render/from-url', '/triggers/:id/fire'];

/**
 * The `render_history.endpoint` value each metered path logs under. These are
 * stable analytics keys and the split in `GET /usage` -> `usage.byEndpoint` is
 * built from them, so a rename destroys the historical series. Changing one has
 * to be a deliberate edit here, not a side effect of editing src/index.ts.
 *
 * '/triggers/:id/fire' deliberately logs as '/triggers/fire': the split is per
 * endpoint, not per trigger id (ATY-302).
 */
const METERED_ENDPOINT_KEYS: Record<string, string> = {
  '/render': '/render',
  '/render/batch': '/render/batch',
  '/render/from-url': '/render/from-url',
  '/triggers/:id/fire': '/triggers/fire',
};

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

describe('usageTracking mount placement in src/index.ts', () => {
  it('covers every metered path with a declared endpoint key', () => {
    // Keeps the two lists in step: a new render endpoint added to
    // METERED_PATHS must also declare the analytics key it bills under.
    expect(Object.keys(METERED_ENDPOINT_KEYS).sort()).toEqual([...METERED_PATHS].sort());
  });

  it.each(METERED_PATHS)('meters %s', (path) => {
    const chains = mountsFor(path);
    expect(
      chains.some((chain) => chain.includes('usageTracking')),
      `${path} consumes renders and must keep usageTracking() — see ATY-302`,
    ).toBe(true);
  });

  it.each(METERED_PATHS)('bills %s under its stable endpoint key', (path) => {
    const key = METERED_ENDPOINT_KEYS[path];
    const chains = mountsFor(path).filter((chain) => chain.includes('usageTracking'));
    expect(
      chains.some((chain) => chain.includes(`usageTracking('${key}')`)),
      `${path} must bill as usageTracking('${key}') — renaming it breaks the historical split`,
    ).toBe(true);
  });

  it.each(UNMETERED_AUTHED_PATHS)('does not meter %s', (path) => {
    for (const chain of mountsFor(path)) {
      expect(chain, `usageTracking() must not be mounted on ${path} — it renders nothing`).not.toContain(
        'usageTracking',
      );
    }
  });

  it('keeps the gate ahead of the meter on every metered chain', () => {
    // usageTracking() bills after next() returns. If it ran before the gate, a
    // 429 would still be a 4xx and go unbilled — but the ordering is what makes
    // that true, so pin it rather than rely on the status check alone.
    for (const path of METERED_PATHS) {
      for (const chain of mountsFor(path)) {
        if (!chain.includes('quotaGate') || !chain.includes('usageTracking')) continue;
        expect(chain.indexOf('quotaGate'), `quotaGate() must precede usageTracking() on ${path}`).toBeLessThan(
          chain.indexOf('usageTracking'),
        );
      }
    }
  });
});
