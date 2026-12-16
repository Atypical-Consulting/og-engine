import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { usageRoute } from '../../src/api/usage';
import { closeDb, createApiKey, createUser } from '../../src/db';
import { FORMAT_KEYS } from '../../src/engine/formats';
import { authMiddleware } from '../../src/middleware/auth';
import { createOpenApiSpec } from '../../src/openapi/spec';
import { openapiRoutes } from '../../src/openapi/swagger';
import { renderSchema, validateSchema } from '../../src/schemas/request';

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
 * The same hand-written spec also drifted on which fields are *required*.
 * Both `ValidateRequest` and `RenderRequest` listed only `title` and gave
 * `format` a `default: "og"` that neither schema honoured, so both endpoints
 * 400d on `{"title":"..."}`. An SDK generator, Postman import or MCP tool
 * definition built from the spec emits the no-format body and fails on its
 * very first call.
 *
 * The two halves were then reconciled in opposite directions, on purpose:
 * `/validate` is free, unauthenticated and unmetered, so the *server* widened
 * to honour the promise (`validateSchema.format` defaults to `og`), while
 * `/render` debits quota and returns a real asset, so the *spec* moved and
 * `format` is genuinely required there.
 *
 * A field is required exactly when its schema rejects `undefined` — a
 * `.default()` or `.optional()` accepts it. Asserting that against the spec's
 * `required` array catches drift in both directions, for either reconciliation.
 */
describe('OpenAPI spec agrees with the schema about required fields', () => {
  const app = new Hono();
  app.route('/', openapiRoutes);

  /** The published JSON, which is what an SDK generator or Postman import reads. */
  const published = async () => {
    const res = await app.request('/openapi.json');
    return (await res.json()).components.schemas;
  };

  const requiredBySchema = (shape: Record<string, { safeParse: (value: unknown) => { success: boolean } }>) =>
    Object.keys(shape)
      .filter((field) => !shape[field].safeParse(undefined).success)
      .sort();

  it.each([
    ['RenderRequest', renderSchema],
    ['ValidateRequest', validateSchema],
  ])('%s requires exactly the fields the schema requires', async (name, schema) => {
    const schemas = await published();
    expect([...schemas[name].required].sort()).toEqual(requiredBySchema(schema.shape));
  });

  it('RenderRequest advertises no default for its required format', async () => {
    const schemas = await published();
    expect(schemas.RenderRequest.required).toContain('format');
    expect(schemas.RenderRequest.properties.format.default).toBeUndefined();
  });

  it('ValidateRequest advertises the default the schema actually applies', async () => {
    const schemas = await published();
    expect(schemas.ValidateRequest.required).not.toContain('format');
    expect(schemas.ValidateRequest.properties.format.default).toBe(validateSchema.shape.format.parse(undefined));
  });
});

/**
 * ATY-536. `UsageResponse` is served live at GET /docs, and it had drifted
 * further than any request schema: it published a flat `email` / `callsUsed` /
 * `callsLimit` / `callsRemaining` / `periodStart` shape that the route stopped
 * returning, and omitted the `usage` object it does return. Five of six
 * property names did not exist.
 *
 * `usage.byTemplate` went undocumented for the whole life of the endpoint
 * precisely because nothing asserted that object's keys, so this compares the
 * schema against a real /usage body rather than against a hand-written list.
 */
describe('UsageResponse describes the body GET /usage actually returns', () => {
  async function realUsageBody(): Promise<Record<string, unknown>> {
    closeDb();
    process.env.DATABASE_URL = 'file::memory:';
    const user = createUser('openapi-drift@example.com');
    const record = createApiKey(user.id);

    const app = new Hono();
    app.use('/usage', authMiddleware());
    app.route('/', usageRoute);

    const res = await app.request('/usage', { headers: { Authorization: `Bearer ${record.key}` } });
    const body = (await res.json()) as Record<string, unknown>;
    closeDb();
    delete process.env.DATABASE_URL;
    return body;
  }

  const schema = createOpenApiSpec().components.schemas.UsageResponse;

  it('documents exactly the top-level keys the route returns', async () => {
    const body = await realUsageBody();
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(body).sort());
  });

  it('documents exactly the quota keys the route returns, and the two held-ceiling extras', async () => {
    const body = await realUsageBody();
    const returned = Object.keys(body.quota as Record<string, unknown>);
    // The hold keys are absent unless a ceiling is held (ATY-337), so they are
    // documented but not returned here. Everything else must match both ways.
    const documented = Object.keys(schema.properties.quota.properties);
    expect(documented.filter((k) => !['planLimit', 'heldUntilInvoicePaid'].includes(k)).sort()).toEqual(
      returned.sort(),
    );
    expect(documented).toContain('planLimit');
    expect(documented).toContain('heldUntilInvoicePaid');
  });

  it('documents exactly the usage keys the route returns', async () => {
    const body = await realUsageBody();
    expect(Object.keys(schema.properties.usage.properties).sort()).toEqual(
      Object.keys(body.usage as Record<string, unknown>).sort(),
    );
  });
});
