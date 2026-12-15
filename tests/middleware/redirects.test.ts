import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { PERMANENT_REDIRECTS, permanentRedirects } from '../../src/middleware/redirects';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');

/**
 * Mirrors the mount in src/index.ts: the redirect middleware sits above the
 * handler that would otherwise serve the page. `ok` stands in for the static
 * docs handler so a fall-through is observable as a 200.
 */
function appWithRedirects(): Hono {
  const app = new Hono();
  app.use('*', permanentRedirects());
  app.all('*', (c) => c.text('ok'));
  return app;
}

describe('permanentRedirects', () => {
  it('301s the retired deep-dive slug to its new home', async () => {
    const res = await appWithRedirects().request('/blog/how-pretext-measures-text/');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/blog/how-og-engine-measures-text/');
  });

  it('301s the same slug without a trailing slash', async () => {
    const res = await appWithRedirects().request('/blog/how-pretext-measures-text');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/blog/how-og-engine-measures-text/');
  });

  it('carries the query string across so utm attribution survives the hop', async () => {
    const res = await appWithRedirects().request('/blog/how-pretext-measures-text/?utm_source=hn');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/blog/how-og-engine-measures-text/?utm_source=hn');
  });

  it('leaves every other path to the handler below it', async () => {
    const app = appWithRedirects();
    for (const path of [
      '/',
      '/blog/',
      '/blog/how-og-engine-measures-text/',
      '/health',
      '/blog/pretext-vs-puppeteer/',
    ]) {
      const res = await app.request(path);
      expect([path, res.status]).toEqual([path, 200]);
    }
  });

  it('does not bounce non-navigation methods', async () => {
    const res = await appWithRedirects().request('/blog/how-pretext-measures-text/', { method: 'POST' });
    expect(res.status).toBe(200);
  });

  // The redirect is only worth anything if the destination exists. This fails
  // the build if someone renames the target post without updating the map.
  it('points every target at a real docs page', () => {
    for (const [from, to] of Object.entries(PERMANENT_REDIRECTS)) {
      expect([from, to.startsWith('/')]).toEqual([from, true]);
      const slug = to.replace(/^\/+|\/+$/g, '');
      const source = join(REPO_ROOT, 'docs', 'site', 'src', 'content', 'docs', `${slug}.mdx`);
      const sourceIndex = join(REPO_ROOT, 'docs', 'site', 'src', 'content', 'docs', slug, 'index.mdx');
      expect([to, existsSync(source) || existsSync(sourceIndex)]).toEqual([to, true]);
    }
  });

  // A redirect whose source still resolves to a page would be shadowing live
  // content, not retiring a dead URL.
  it('never redirects away from a path that still has its own page', () => {
    for (const from of Object.keys(PERMANENT_REDIRECTS)) {
      const slug = from.replace(/^\/+|\/+$/g, '');
      const source = join(REPO_ROOT, 'docs', 'site', 'src', 'content', 'docs', `${slug}.mdx`);
      expect([from, existsSync(source)]).toEqual([from, false]);
    }
  });
});
