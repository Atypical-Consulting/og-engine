/**
 * Static OpenAPI 3.1 specification for OG Engine API.
 *
 * We use a hand-written spec rather than auto-generated schemas because
 * @hono/zod-openapi has compatibility issues with Zod v4.
 */
export function createOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'OG Engine API',
      version: '0.1.0',
      description:
        'Headless image generation API powered by server-side text layout. Generate OG images, social cards, email banners, and dynamic visual content without a browser.',
      contact: {
        name: 'OG Engine Support',
        url: 'https://og-engine.com',
      },
      license: {
        name: 'FSL-1.1-MIT',
        url: 'https://fsl.software/',
      },
    },
    servers: [
      {
        // The API is served from the apex host at root paths (see src/index.ts
        // route mounts). `api.og-engine.com` has a DNS record but no TLS
        // certificate, so it cannot terminate HTTPS — do not advertise it.
        url: 'https://og-engine.com',
        description: 'Production',
      },
      {
        url: 'http://localhost:3000',
        description: 'Local development',
      },
    ],
    paths: {
      '/render': {
        post: {
          operationId: 'renderImage',
          summary: 'Generate an image',
          description:
            'Generate a PNG/WebP image from text + style configuration. Returns the binary image with render metadata in response headers.',
          tags: ['Render'],
          security: [{ BearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RenderRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Rendered image',
              headers: {
                'X-Render-Time-Ms': {
                  schema: { type: 'number' },
                  description: 'Total render time in milliseconds',
                },
                'X-Title-Lines': {
                  schema: { type: 'integer' },
                  description: 'Number of lines used by the title',
                },
                'X-Desc-Lines': {
                  schema: { type: 'integer' },
                  description: 'Number of lines used by the description',
                },
                'X-Layout-Overflow': {
                  schema: { type: 'boolean' },
                  description: 'Whether text overflowed its bounding box',
                },
              },
              content: {
                'image/png': { schema: { type: 'string', format: 'binary' } },
                'image/webp': { schema: { type: 'string', format: 'binary' } },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '429': { $ref: '#/components/responses/QuotaOrRateLimited' },
          },
        },
      },
      '/validate': {
        post: {
          operationId: 'validateText',
          summary: 'Check if text fits a layout',
          description:
            'Check whether title and description text fit within a given layout without generating an image. Ultra-fast, sub-millisecond response.',
          tags: ['Validate'],
          security: [{ BearerAuth: [] }, {}],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ValidateRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Validation result',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ValidateResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '429': { $ref: '#/components/responses/RateLimited' },
          },
        },
      },
      '/render/from-url': {
        post: {
          operationId: 'renderFromUrl',
          summary: 'Render from URL',
          description:
            'Zero-config image generation. Fetches OG meta tags from the given URL and renders a card automatically.',
          tags: ['Render'],
          security: [{ BearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RenderFromUrlRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Rendered image',
              content: {
                'image/png': { schema: { type: 'string', format: 'binary' } },
                'image/webp': { schema: { type: 'string', format: 'binary' } },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '429': { $ref: '#/components/responses/QuotaOrRateLimited' },
          },
        },
      },
      '/render/batch': {
        post: {
          operationId: 'renderBatch',
          summary: 'Batch render',
          description:
            'Render multiple images in a single request. Requires Pro plan or above. Returns a ZIP archive of images.',
          tags: ['Render'],
          security: [{ BearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/BatchRenderRequest' },
              },
            },
          },
          responses: {
            '200': {
              description:
                'ZIP archive of rendered images. When at least one item failed, the archive also contains errors.json.',
              headers: {
                'X-Batch-Count': {
                  schema: { type: 'integer' },
                  description: 'Number of images rendered',
                },
                'X-Batch-Errors': {
                  schema: { type: 'integer' },
                  description: 'Number of items that failed; those items are listed in errors.json',
                },
                'X-Render-Time-Ms': {
                  schema: { type: 'number' },
                  description: 'Total server-side render time for the batch, in milliseconds',
                },
              },
              content: {
                'application/zip': { schema: { type: 'string', format: 'binary' } },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            // planGate('batch') returns 402, not 403 — DECISIONS.md Decision 8
            // specifies Payment Required for a plan gate. There is no 403 on
            // this route (ATY-261).
            '402': { $ref: '#/components/responses/PlanRequired' },
            '429': { $ref: '#/components/responses/QuotaOrRateLimited' },
          },
        },
      },
      '/health': {
        get: {
          operationId: 'healthCheck',
          summary: 'Health check',
          description: 'Returns service status, available fonts, formats, templates, and version.',
          tags: ['System'],
          security: [],
          responses: {
            '200': {
              description: 'Service is healthy',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/HealthResponse' },
                },
              },
            },
          },
        },
      },
      '/auth/register': {
        post: {
          operationId: 'register',
          summary: 'Register for an API key',
          description:
            'Register with an email address and receive an API key for authenticating requests. ' +
            'If the email is already registered the request fails with 409 account_exists and no key is returned — ' +
            'recover the existing key with POST /auth/send-link.',
          tags: ['Auth'],
          security: [],
          parameters: [
            {
              name: 'src',
              in: 'query',
              required: false,
              schema: { type: 'string', example: '/quick-start/' },
              description:
                'Optional path of the page you signed up from. Used only to count which docs pages lead to signups; omitting it changes nothing about the response.',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email'],
                  properties: {
                    email: { type: 'string', format: 'email', description: 'Your email address' },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'API key created',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      apiKey: { type: 'string', description: 'Your API key (shown only once)' },
                      plan: { type: 'string', enum: ['free', 'starter', 'pro', 'scale'] },
                      limit: { type: 'integer', description: 'Monthly render quota for the plan' },
                      message: { type: 'string' },
                    },
                  },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '409': {
              description:
                'An account already exists for this email. No API key is returned — the caller recovers it via POST /auth/send-link.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                  example: {
                    error: 'account_exists',
                    message:
                      'An account already exists for this email. Log in at https://og-engine.com/auth/login to retrieve your API key.',
                    docs: 'https://og-engine.com/api-reference/errors#account_exists',
                  },
                },
              },
            },
            '429': { $ref: '#/components/responses/RateLimited' },
          },
        },
      },
      '/usage': {
        get: {
          operationId: 'getUsage',
          summary: 'Get usage stats',
          description: 'Returns current billing period usage, limits, and remaining quota.',
          tags: ['Account'],
          security: [{ BearerAuth: [] }],
          responses: {
            '200': {
              description: 'Usage statistics',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/UsageResponse' },
                },
              },
            },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
      '/billing/portal': {
        get: {
          operationId: 'billingPortal',
          summary: 'Stripe billing portal',
          description: 'Redirects to the Stripe Customer Portal for managing subscription and payment methods.',
          tags: ['Account'],
          security: [{ BearerAuth: [] }],
          responses: {
            '302': {
              description: 'Redirect to Stripe Customer Portal',
              headers: {
                Location: {
                  schema: { type: 'string', format: 'uri' },
                  description: 'Stripe portal URL',
                },
              },
            },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'API key obtained from POST /auth/register. Pass as: Authorization: Bearer <key>',
        },
      },
      schemas: {
        RenderRequest: {
          type: 'object',
          required: ['title'],
          properties: {
            format: {
              type: 'string',
              enum: ['og', 'twitter', 'square', 'linkedin', 'story', 'readme'],
              default: 'og',
              description: 'Output image format/dimensions',
            },
            template: {
              type: 'string',
              default: 'default',
              description: 'Template name (e.g. default, social-card, blog-hero)',
            },
            title: { type: 'string', description: 'Main heading text' },
            description: { type: 'string', description: 'Secondary body text' },
            author: { type: 'string', description: 'Author name' },
            tag: { type: 'string', description: 'Tag / category label' },
            variables: {
              type: 'object',
              additionalProperties: { type: 'string' },
              description: 'Custom template variables (key-value pairs)',
            },
            images: {
              type: 'object',
              additionalProperties: { type: 'string', format: 'uri' },
              description: 'Named image URLs for template slots (e.g. avatar, logo)',
            },
            style: {
              type: 'object',
              properties: {
                accent: { type: 'string', description: 'Accent color (hex)', default: '#38ef7d' },
                layout: {
                  type: 'string',
                  enum: ['left', 'center', 'bottom'],
                  default: 'left',
                },
                font: { type: 'string', default: 'Outfit' },
                titleSize: { type: 'integer', default: 48 },
                descSize: { type: 'integer', default: 22 },
                gradient: { type: 'string', description: 'Background gradient preset name' },
                backgroundImage: {
                  type: 'string',
                  format: 'uri',
                  nullable: true,
                  description: 'Background image URL',
                },
                overlayOpacity: { type: 'number', minimum: 0, maximum: 1, default: 0.65 },
              },
            },
            output: {
              type: 'object',
              properties: {
                format: { type: 'string', enum: ['png', 'webp', 'pdf'], default: 'png' },
                quality: { type: 'integer', minimum: 1, maximum: 100, default: 90 },
              },
            },
          },
        },
        ValidateRequest: {
          type: 'object',
          required: ['title'],
          properties: {
            format: { type: 'string', enum: ['og', 'twitter', 'square', 'linkedin', 'story', 'readme'], default: 'og' },
            title: { type: 'string' },
            description: { type: 'string' },
            font: { type: 'string', default: 'Outfit' },
            titleSize: { type: 'integer', default: 48 },
            descSize: { type: 'integer', default: 22 },
            maxTitleLines: { type: 'integer', default: 3 },
            maxDescLines: { type: 'integer', default: 4 },
          },
        },
        ValidateResponse: {
          type: 'object',
          properties: {
            fits: { type: 'boolean' },
            title: {
              type: 'object',
              properties: {
                lines: { type: 'integer' },
                maxLines: { type: 'integer' },
                overflow: { type: 'boolean' },
              },
            },
            description: {
              type: 'object',
              properties: {
                lines: { type: 'integer' },
                maxLines: { type: 'integer' },
                overflow: { type: 'boolean' },
              },
            },
            computeTimeMs: { type: 'number' },
          },
        },
        RenderFromUrlRequest: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', format: 'uri', description: 'URL to fetch OG tags from' },
            format: { type: 'string', enum: ['og', 'twitter', 'square', 'linkedin', 'story', 'readme'], default: 'og' },
            style: {
              type: 'object',
              properties: {
                gradient: { type: 'string' },
                accent: { type: 'string' },
              },
            },
            overrides: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                description: { type: 'string' },
                tag: { type: 'string' },
              },
            },
          },
        },
        BatchRenderRequest: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              items: { $ref: '#/components/schemas/RenderRequest' },
              maxItems: 50,
              description: 'Array of render requests (max 50)',
            },
          },
        },
        HealthResponse: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['ok'] },
            fonts: { type: 'array', items: { type: 'string' } },
            formats: { type: 'array', items: { type: 'string' } },
            templates: { type: 'array', items: { type: 'string' } },
            version: { type: 'string' },
          },
        },
        UsageResponse: {
          type: 'object',
          properties: {
            email: { type: 'string' },
            plan: { type: 'string', enum: ['free', 'starter', 'pro', 'scale'] },
            callsUsed: { type: 'integer' },
            callsLimit: { type: 'integer' },
            callsRemaining: { type: 'integer' },
            periodStart: { type: 'string', format: 'date-time' },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['error', 'message'],
          properties: {
            error: { type: 'string', description: 'Machine-readable error code' },
            message: { type: 'string', description: 'Human-readable error description' },
            details: {
              type: 'object',
              additionalProperties: true,
              description: 'Error-specific context. Shape depends on the error code.',
            },
            docs: { type: 'string', format: 'uri', description: 'Link to error documentation' },
          },
        },
        PlanRequiredError: {
          type: 'object',
          required: ['error', 'message', 'details'],
          description: 'Returned by planGate() when the account plan does not include the requested feature.',
          properties: {
            error: { type: 'string', enum: ['plan_required'] },
            message: { type: 'string' },
            details: {
              type: 'object',
              required: ['feature', 'currentPlan', 'requiredPlans'],
              properties: {
                feature: { type: 'string', description: 'Gated feature name, e.g. batch' },
                currentPlan: { type: 'string', enum: ['free', 'starter', 'pro', 'scale'] },
                requiredPlans: {
                  type: 'array',
                  items: { type: 'string', enum: ['free', 'starter', 'pro', 'scale'] },
                  description: 'Plans that include the feature',
                },
                upgradeUrl: { type: 'string', format: 'uri' },
              },
            },
            docs: { type: 'string', format: 'uri' },
          },
        },
        RateLimitExceededError: {
          type: 'object',
          required: ['error', 'message'],
          description: 'The per-minute request window is full. Retry after retryAfterMs.',
          properties: {
            error: { type: 'string', enum: ['rate_limit_exceeded'] },
            message: { type: 'string' },
            retryAfterMs: {
              type: 'integer',
              description: 'Milliseconds until the current rate-limit window resets',
            },
            docs: { type: 'string', format: 'uri' },
          },
        },
        QuotaExceededError: {
          type: 'object',
          required: ['error', 'message', 'details'],
          description:
            'The monthly render quota is exhausted, or the request asks for more renders than the quota that is left. Retrying does not help; only an upgrade or the period reset restores capacity.',
          properties: {
            error: { type: 'string', enum: ['quota_exceeded'] },
            message: { type: 'string' },
            details: {
              type: 'object',
              required: ['limit', 'used', 'plan'],
              properties: {
                limit: { type: 'integer', description: 'Renders included in the plan per period' },
                used: { type: 'integer', description: 'Renders consumed in the current period' },
                plan: { type: 'string', enum: ['free', 'starter', 'pro', 'scale'] },
                periodStart: { type: 'string', format: 'date-time' },
                upgradeUrl: { type: 'string', format: 'uri' },
                requested: {
                  type: 'integer',
                  description:
                    'Renders this request asked for. Present only on POST /render/batch, when the batch is larger than the quota that is left.',
                },
                remaining: {
                  type: 'integer',
                  description:
                    'Renders left in the current period. Present only on POST /render/batch, alongside requested — resize the batch to at most this many items.',
                },
              },
            },
            docs: { type: 'string', format: 'uri' },
          },
        },
      },
      responses: {
        ValidationError: {
          description: 'Validation error',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        Unauthorized: {
          description: 'Missing or invalid API key',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        PlanRequired: {
          description: 'The account plan does not include the requested feature. Upgrade to one of `requiredPlans`.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PlanRequiredError' },
            },
          },
        },
        RateLimited: {
          description: 'Per-minute request window exhausted. Retry after `retryAfterMs`.',
          headers: {
            'X-RateLimit-Limit': {
              schema: { type: 'integer' },
              description: 'Requests allowed per window',
            },
            'X-RateLimit-Remaining': {
              schema: { type: 'integer' },
              description: 'Requests left in the current window',
            },
            'X-RateLimit-Reset': {
              schema: { type: 'integer' },
              description: 'Unix timestamp (seconds) at which the window resets',
            },
          },
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RateLimitExceededError' },
            },
          },
        },
        // The metered render routes return 429 for two unrelated reasons, and a
        // client has to tell them apart: `rate_limit_exceeded` is transient and
        // retryable, `quota_exceeded` is not. Switch on `error`, not the status
        // code (ATY-261).
        QuotaOrRateLimited: {
          description:
            'Rate limit or quota exceeded — switch on `error` to tell them apart.\n\n' +
            '- `rate_limit_exceeded`: the per-minute request window is full. Transient; retry after `retryAfterMs`.\n' +
            '- `quota_exceeded`: the monthly render quota is exhausted. Not retryable — upgrade or wait for the period reset.\n' +
            '- `quota_exceeded` on `POST /render/batch` is also returned when the batch is larger than the quota that is left. The body then carries `details.requested` and `details.remaining`; resize the batch to at most `remaining` items. A rejected batch consumes no quota.',
          headers: {
            'X-RateLimit-Limit': {
              schema: { type: 'integer' },
              description: 'Requests allowed per window',
            },
            'X-RateLimit-Remaining': {
              schema: { type: 'integer' },
              description: 'Requests left in the current window',
            },
            'X-RateLimit-Reset': {
              schema: { type: 'integer' },
              description: 'Unix timestamp (seconds) at which the window resets',
            },
          },
          content: {
            'application/json': {
              schema: {
                oneOf: [
                  { $ref: '#/components/schemas/RateLimitExceededError' },
                  { $ref: '#/components/schemas/QuotaExceededError' },
                ],
                discriminator: {
                  propertyName: 'error',
                  mapping: {
                    rate_limit_exceeded: '#/components/schemas/RateLimitExceededError',
                    quota_exceeded: '#/components/schemas/QuotaExceededError',
                  },
                },
              },
            },
          },
        },
      },
    },
    tags: [
      { name: 'Render', description: 'Image generation endpoints' },
      { name: 'Validate', description: 'Text layout validation' },
      { name: 'Auth', description: 'Authentication and API key management' },
      { name: 'Account', description: 'Usage and billing' },
      { name: 'System', description: 'Health and status' },
    ],
  };
}
