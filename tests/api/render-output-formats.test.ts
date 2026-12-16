import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderRoute } from '../../src/api/render';
import { type ApiKeyRecord, closeDb, createApiKey, createUser } from '../../src/db';
import { registerFonts } from '../../src/engine/fonts';
import { authMiddleware, quotaGate, usageTracking } from '../../src/middleware/auth';

/**
 * Regression guard for ATY-188: every output format is free on every plan.
 *
 * WebP was declared in FEATURE_GATES as Starter+ while the ruling — and the
 * pricing page — say the Starter trigger is the quota, not the format. If
 * someone re-gates an output format without a new ruling, the Free-plan cases
 * below start returning 402 plan_required and this file fails.
 *
 * The stack mirrors src/index.ts: authMiddleware + quotaGate + usageTracking on /render,
 * no planGate, so a gate re-added to FEATURE_GATES only trips the test if it
 * is also wired to a route.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));

let freeKey: ApiKeyRecord;
const app = new Hono();
app.use('/render', authMiddleware(), quotaGate(), usageTracking('/render'));
app.route('/', renderRoute);

beforeAll(async () => {
  closeDb();
  process.env.DATABASE_URL = 'file::memory:';
  const user = createUser('free-formats@example.com');
  expect(user.plan).toBe('free');
  freeKey = createApiKey(user.id);
  await registerFonts(join(__dirname, '..', '..', 'fonts'));
});

afterAll(() => {
  closeDb();
  delete process.env.DATABASE_URL;
});

function render(format: 'png' | 'webp' | 'pdf') {
  return app.request('/render', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${freeKey.key}`,
    },
    body: JSON.stringify({
      format: 'og',
      title: 'Every output format is free',
      output: { format },
    }),
  });
}

describe('POST /render output formats on the Free plan', () => {
  const cases: Array<['png' | 'webp' | 'pdf', string]> = [
    ['png', 'image/png'],
    ['webp', 'image/webp'],
    ['pdf', 'application/pdf'],
  ];

  for (const [format, contentType] of cases) {
    it(`renders output.format "${format}" for a free-plan key`, async () => {
      const res = await render(format);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe(contentType);
      expect(Buffer.from(await res.arrayBuffer()).length).toBeGreaterThan(0);
    });
  }
});
