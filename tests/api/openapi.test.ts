import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { batchRoute } from '../../src/api/batch';
import { closeDb, createApiKey, createUser, getDb, updatePlan } from '../../src/db';
import { FORMAT_KEYS } from '../../src/engine/formats';
import { authMiddleware, planGate, usageTracking } from '../../src/middleware/auth';
import { rateLimit } from '../../src/middleware/rate-limit';
import { createOpenApiSpec } from '../../src/openapi/spec';
import { openapiRoutes } from '../../src/openapi/swagger';
import { renderSchema } from '../../src/schemas/request';

describe('OpenAPI spec and Swagger UI', () => {
  const app = new Hono();
  app.route('/', openapiRoutes);

  it('GET /openapi.json returns a valid OpenAPI spec', async () => {
    const res = await app.request('/openapi.json');
    expect(res.status).toBe(200);
    const spec = await res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info.title).toBe('OG Engine API');
    expect(spec.info.version).toBe('0.1.0');
  });

  it('GET /openapi.json includes all core paths', async () => {
    const res = await app.request('/openapi.json');
    const spec = await res.json();
    const paths = Object.keys(spec.paths);
    expect(paths).toContain('/render');
    expect(paths).toContain('/validate');
    expect(paths).toContain('/health');
    expect(paths).toContain('/render/from-url');
    expect(paths).toContain('/render/batch');
    expect(paths).toContain('/auth/register');
    expect(paths).toContain('/usage');
    expect(paths).toContain('/billing/portal');
  });

  it('GET /openapi.json includes Bearer auth security scheme', async () => {
    const res = await app.request('/openapi.json');
    const spec = await res.json();
    expect(spec.components.securitySchemes.BearerAuth).toBeDefined();
    expect(spec.components.securitySchemes.BearerAuth.type).toBe('http');
    expect(spec.components.securitySchemes.BearerAuth.scheme).toBe('bearer');
  });

  it('GET /openapi.json includes component schemas', async () => {
    const res = await app.request('/openapi.json');
    const spec = await res.json();
    expect(spec.components.schemas.RenderRequest).toBeDefined();
    expect(spec.components.schemas.ValidateRequest).toBeDefined();
    expect(spec.components.schemas.HealthResponse).toBeDefined();
    expect(spec.components.schemas.ErrorResponse).toBeDefined();
  });

  it('GET /docs returns HTML containing swagger', async () => {
    const res = await app.request('/docs');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain('swagger');
    expect(html).toContain('swagger-ui');
    expect(html).toContain('/openapi.json');
  });
});

/**
 * The spec is hand-written (see src/openapi/spec.ts), so nothing stops it
 * drifting from the Zod schema that actually guards the endpoint. It had
 * drifted in four places at once: `readme` was missing from three `format`
 * enums, `pdf` was missing from `output.format`, and `layout` advertised
 * `right`, which the schema rejects. A client generated from the spec could
 * not request PDF, and could request a layout that 400s.
 *
 * These assert the contract rather than the current values: every value the
 * spec advertises must be accepted, and every format the engine ships must be
 * advertised.
 */
describe('OpenAPI spec matches the request schema it documents', () => {
  const spec = createOpenApiSpec();
  const renderRequest = spec.components.schemas.RenderRequest.properties;

  const accepts = (body: Record<string, unknown>) => renderSchema.safeParse({ title: 'T', ...body }).success;

  it('advertises every format the engine ships, and no others', () => {
    expect([...renderRequest.format.enum].sort()).toEqual([...FORMAT_KEYS].sort());
  });

  it('only advertises format values the schema accepts', () => {
    for (const format of renderRequest.format.enum) {
      expect(accepts({ format }), `spec advertises format "${format}"`).toBe(true);
    }
  });

  it('only advertises style.layout values the schema accepts', () => {
    for (const layout of renderRequest.style.properties.layout.enum) {
      expect(accepts({ format: 'og', style: { layout } }), `spec advertises layout "${layout}"`).toBe(true);
    }
  });

  it('only advertises output.format values the schema accepts', () => {
    for (const format of renderRequest.output.properties.format.enum) {
      expect(accepts({ format: 'og', output: { format } }), `spec advertises output.format "${format}"`).toBe(true);
    }
  });

  it('advertises pdf output, which pricing promises on every plan', () => {
    expect(renderRequest.output.properties.format.enum).toContain('pdf');
  });
});

/**
 * The same hand-written spec also drifted on *status codes*. It declared a 403
 * for the batch plan gate, which the route never returns — `planGate()` answers
 * 402 `plan_required` per DECISIONS.md Decision 8 — and it collapsed 429 onto a
 * rate-limit body, hiding the unrelated `quota_exceeded` case whose
 * `details.remaining` is the one field that tells a client how to resize the
 * batch (ATY-261).
 *
 * So these drive the real middleware stack and compare what came back against
 * what the spec documents. A status or an error slug that moves in the code
 * fails here instead of silently shipping a wrong client.
 */
/** The spec is walked as plain JSON — a `$ref` resolves to nothing statically typed. */
type SpecNode = Record<string, any>;

describe('OpenAPI spec matches the status codes /render/batch returns', () => {
  // Through JSON, exactly as GET /openapi.json serves it.
  const spec: SpecNode = JSON.parse(JSON.stringify(createOpenApiSpec()));
  const batchResponses: SpecNode = spec.paths['/render/batch'].post.responses;

  /** Follow a local `$ref` chain inside this document. */
  function deref(node: SpecNode): SpecNode {
    let current = node;
    while (typeof current.$ref === 'string') {
      current = current.$ref
        .replace(/^#\//, '')
        .split('/')
        .reduce((acc: SpecNode, key: string) => acc[key], spec);
    }
    return current;
  }

  /** Every `error` slug the spec says this status can carry on this route. */
  function documentedErrorSlugs(status: string): string[] {
    if (!batchResponses[status]) {
      throw new Error(`POST /render/batch returned ${status}, but the spec documents no ${status} for it`);
    }
    const response = deref(batchResponses[status]);
    const schema = deref(response.content['application/json'].schema);
    const variants: SpecNode[] = schema.oneOf ? schema.oneOf.map(deref) : [schema];
    return variants.flatMap((variant) => variant.properties?.error?.enum ?? []);
  }

  /** Mirrors the /render/batch stack in src/index.ts (rateLimit, then auth). */
  function batchApp() {
    const app = new Hono();
    app.use('/render/batch', rateLimit());
    app.use('/render/batch', authMiddleware(), planGate('batch'), usageTracking('/render/batch'));
    app.route('/', batchRoute);
    return app;
  }

  /** `ip` keys the rate-limit store — give every case its own so they don't collide. */
  function postBatch(app: Hono, key: string, itemCount: number, ip: string) {
    return app.request('/render/batch', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'x-forwarded-for': ip,
      },
      body: JSON.stringify({ items: Array.from({ length: itemCount }, (_, i) => ({ title: `Item ${i}` })) }),
    });
  }

  function keyFor(email: string, plan?: 'pro', callsUsed?: number) {
    const user = createUser(email);
    if (plan) updatePlan(user.id, plan);
    if (callsUsed === undefined) {
      getDb().prepare('UPDATE users SET calls_used = calls_limit WHERE id = ?').run(user.id);
    } else {
      getDb().prepare('UPDATE users SET calls_used = ? WHERE id = ?').run(callsUsed, user.id);
    }
    return createApiKey(user.id).key;
  }

  beforeEach(() => {
    closeDb();
    process.env.DATABASE_URL = 'file::memory:';
  });

  afterAll(() => {
    closeDb();
    delete process.env.DATABASE_URL;
    delete process.env.RATE_LIMIT_MAX;
  });

  it('documents 402 plan_required for a plan that does not include batch, and no 403', async () => {
    const key = keyFor('spec-free@example.com', undefined, 0); // free plan
    const res = await postBatch(batchApp(), key, 1, '10.0.0.1');
    const body = await res.json();

    expect(res.status).toBe(402);
    expect(body.error).toBe('plan_required');

    expect(documentedErrorSlugs('402')).toContain('plan_required');
    expect(batchResponses['403']).toBeUndefined();
  });

  it('documents 429 quota_exceeded for a quota that is already exhausted', async () => {
    const key = keyFor('spec-exhausted@example.com', 'pro');
    const res = await postBatch(batchApp(), key, 1, '10.0.0.2');
    const body = await res.json();

    expect(res.status).toBe(429);
    expect(body.error).toBe('quota_exceeded');

    expect(documentedErrorSlugs('429')).toContain('quota_exceeded');
  });

  it('documents the requested/remaining fields a too-large batch returns', async () => {
    const key = keyFor('spec-partial@example.com', 'pro', 49_999); // 1 render left
    const res = await postBatch(batchApp(), key, 2, '10.0.0.3');
    const body = await res.json();

    expect(res.status).toBe(429);
    expect(body.error).toBe('quota_exceeded');
    expect(body.details.requested).toBe(2);
    expect(body.details.remaining).toBe(1);

    const quota = deref({ $ref: '#/components/schemas/QuotaExceededError' });
    expect(Object.keys(quota.properties.details.properties)).toEqual(
      expect.arrayContaining(['requested', 'remaining']),
    );
  });

  it('documents 429 rate_limit_exceeded for an exhausted per-minute window', async () => {
    process.env.RATE_LIMIT_MAX = '1';
    const key = keyFor('spec-ratelimit@example.com', undefined, 0);
    const app = batchApp(); // built after the env var, exactly as src/index.ts calls rateLimit()

    const first = await postBatch(app, key, 1, '10.0.0.4');
    expect(first.status).toBe(402); // window not full yet — the plan gate answers

    const res = await postBatch(app, key, 1, '10.0.0.4');
    const body = await res.json();

    expect(res.status).toBe(429);
    expect(body.error).toBe('rate_limit_exceeded');

    expect(documentedErrorSlugs('429')).toContain('rate_limit_exceeded');
    for (const header of Object.keys(deref(batchResponses['429']).headers)) {
      expect(res.headers.get(header), `spec documents the ${header} header on 429`).not.toBeNull();
    }
  });
});
