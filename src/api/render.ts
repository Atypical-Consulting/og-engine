import { Hono } from 'hono';
import { type ApiKeyRecord, findCustomTemplate, type UserRecord } from '../db';
import type { CustomTemplateDefinition } from '../engine/custom-template';
import { getCachedImage, hashRequest, setCachedImage } from '../engine/image-cache';
import { loadRemoteImages } from '../engine/image-loader';
import { renderCard } from '../engine/renderer';
import { canAccessFeature, planRequiredResponse } from '../middleware/auth';
import { setRenderAudit } from '../middleware/render-audit';
import { renderSchema } from '../schemas/request';

export const renderRoute = new Hono();

renderRoute.post('/render', async (c) => {
  const contentType = c.req.header('content-type') ?? '';

  let raw: Record<string, unknown> | null = null;
  let bgImageBuffer: Buffer | null = null;

  if (contentType.includes('multipart/form-data')) {
    // Multipart: supports background image upload
    const form = await c.req.formData().catch(() => null);
    if (!form) {
      return c.json(
        {
          error: 'invalid_request',
          message: 'Could not parse multipart form data.',
          docs: 'https://og-engine.com/api-reference/errors#invalid_request',
        },
        400,
      );
    }

    const jsonField = form.get('data') ?? form.get('json');
    if (!jsonField || typeof jsonField !== 'string') {
      return c.json(
        {
          error: 'invalid_request',
          message: 'Multipart request must include a "data" field with JSON.',
          docs: 'https://og-engine.com/api-reference/errors#invalid_request',
        },
        400,
      );
    }

    try {
      raw = JSON.parse(jsonField);
    } catch {
      return c.json(
        {
          error: 'invalid_request',
          message: 'The "data" field must contain valid JSON.',
          docs: 'https://og-engine.com/api-reference/errors#invalid_request',
        },
        400,
      );
    }

    const bgFile = form.get('backgroundImage') ?? form.get('background');
    if (bgFile && bgFile instanceof File) {
      const ab = await bgFile.arrayBuffer();
      bgImageBuffer = Buffer.from(ab);
    }
  } else {
    raw = await c.req.json().catch(() => null);
    if (!raw) {
      return c.json(
        {
          error: 'invalid_request',
          message: 'Request body must be valid JSON.',
          docs: 'https://og-engine.com/api-reference/errors#invalid_request',
        },
        400,
      );
    }
  }

  const parsed = renderSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
    }));
    return c.json(
      {
        error: 'invalid_request',
        message: issues[0]?.message ?? 'Validation failed.',
        details: { fields: issues },
        docs: 'https://og-engine.com/api-reference/errors#invalid_request',
      },
      400,
    );
  }

  const data = parsed.data;

  // Publish what we are about to render so usageTracking() can log it. This has
  // to happen before the first 2xx return below (the cache hit), and it has to
  // come from the handler: the middleware bills after the body is consumed and
  // cannot read it back (ATY-305). `raw` is the body as sent — keeping the
  // pre-default version is what lets the admin output-format split tell an
  // explicit `output.format` apart from the png default. (`raw` is non-null
  // here — renderSchema.safeParse(null) fails and returns 400 above.)
  setRenderAudit(c, {
    requestPayload: raw as Record<string, unknown>,
    format: data.format,
    template: data.template,
  });

  // Merge legacy content fields into variables
  const variables: Record<string, string> = {
    title: data.title,
    description: data.description,
    author: data.author,
    tag: data.tag,
    ...data.variables,
  };

  // Fetch named remote images (in parallel)
  const namedImages = Object.keys(data.images).length > 0 ? await loadRemoteImages(data.images) : {};

  // Resolve custom template if template starts with "custom:".
  //
  // This runs *before* the image-cache lookup on purpose (ATY-252). The cache
  // key is derived from the request body, which carries no identity, so a
  // cached `custom:<name>` render sitting in front of this block would be
  // handed straight back to any caller who sends the same body — on any plan,
  // owning that template or not. Resolving first means the auth check, the
  // Scale gate and the ownership lookup all run on every custom render,
  // whether or not the bytes are already in the cache.
  let customTemplateDefinition: CustomTemplateDefinition | undefined;
  let cacheOwner: string | null = null;
  if (data.template.startsWith('custom:')) {
    const apiKeyRecord = c.get('apiKey' as never) as ApiKeyRecord | undefined;
    if (!apiKeyRecord) {
      return c.json(
        {
          error: 'unauthorized',
          message: 'Custom templates require authentication.',
          docs: 'https://og-engine.com/api-reference/errors#unauthorized',
        },
        401,
      );
    }
    // Scale-only, same gate as the /templates CRUD routes (ATY-252). This has
    // to be checked here rather than by planGate middleware because `custom:`
    // is one value of one field on an otherwise ungated endpoint.
    //
    // Order matters: refuse before the lookup, so a non-Scale caller gets
    // plan_required and cannot use the 404/402 difference to probe which
    // template names exist. Missing-user mirrors planGate's own behaviour
    // (no plan known, no gate) deliberately — the two must not drift.
    const user = c.get('user' as never) as UserRecord | undefined;
    if (user && !canAccessFeature(user.plan, 'custom_templates')) {
      return planRequiredResponse(c, user.plan, 'custom_templates');
    }

    const customName = data.template.slice(7); // strip "custom:"
    const tmpl = findCustomTemplate(apiKeyRecord.id, customName);
    if (!tmpl) {
      return c.json(
        {
          error: 'not_found',
          message: `Custom template "${customName}" not found.`,
          docs: 'https://og-engine.com/api-reference/errors#not_found',
        },
        404,
      );
    }
    customTemplateDefinition = JSON.parse(tmpl.definition);
    cacheOwner = apiKeyRecord.id;
  }

  // Cacheable only for JSON requests without a background image or named
  // images. A `custom:` render keys on the owning API key as well: two tenants
  // can both call a template `hero`, and those are not the same image.
  const cacheable = !bgImageBuffer && Object.keys(data.images).length === 0;
  const cacheKey = cacheable ? hashRequest(cacheOwner ? { ...data, owner: cacheOwner } : data) : '';

  if (cacheable) {
    const cached = getCachedImage(cacheKey);
    if (cached) {
      return new Response(new Uint8Array(cached.buffer), {
        status: 200,
        headers: { ...cached.headers, 'X-Cache': 'hit' },
      });
    }
  }

  const t0 = performance.now();

  const result = await renderCard({
    title: data.title,
    description: data.description,
    author: data.author,
    tag: data.tag,
    variables,
    namedImages,
    format: data.format,
    template: data.template,
    accent: data.style.accent,
    layout: data.style.layout,
    titleSize: data.style.titleSize,
    descSize: data.style.descSize,
    fontName: data.style.font,
    gradient: data.style.gradient,
    bgImageBuffer,
    overlayOpacity: data.style.overlayOpacity,
    autoFit: data.style.autoFit,
    customTemplateDefinition,
    outputFormat: data.output.format,
    outputQuality: data.output.quality,
  });

  const renderTimeMs = (performance.now() - t0).toFixed(2);

  const headers: Record<string, string> = {
    'Content-Type': result.contentType,
    'X-Render-Time-Ms': renderTimeMs,
    'X-Title-Lines': String(result.titleVisibleLines),
    'X-Desc-Lines': String(result.descVisibleLines),
    'X-Layout-Overflow': String(result.overflow),
    'X-Cache': 'miss',
  };

  if (cacheable) {
    setCachedImage(cacheKey, { buffer: result.buffer, contentType: result.contentType, headers });
  }

  return new Response(new Uint8Array(result.buffer), { status: 200, headers });
});
