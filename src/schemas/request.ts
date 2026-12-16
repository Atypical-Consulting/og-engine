import { z } from 'zod';
import { FONTS } from '../engine/fonts';
import { FORMAT_KEYS } from '../engine/formats';
import { GRADIENTS } from '../engine/gradients';
import { TEMPLATE_NAMES } from '../engine/templates';

const formatEnum = z.enum(FORMAT_KEYS as [string, ...string[]]);
const layoutEnum = z.enum(['left', 'center', 'bottom']);
const fontNames = FONTS.map((f) => f.name);
const gradientSlugs = GRADIENTS.map((g) => g.slug);

export const renderSchema = z.object({
  format: formatEnum,
  template: z
    .string()
    .refine((v) => TEMPLATE_NAMES.includes(v) || v.startsWith('custom:'), {
      message: `Template must be one of: ${TEMPLATE_NAMES.join(', ')}, or "custom:<name>"`,
    })
    .default('default'),
  title: z.string().min(1, "The 'title' field is required."),
  description: z.string().default(''),
  author: z.string().default(''),
  tag: z.string().default(''),
  variables: z.record(z.string(), z.string()).default({}),
  images: z.record(z.string(), z.string().url('Each image value must be a valid URL.')).default({}),
  style: z
    .object({
      accent: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/, 'Accent must be a 6-digit hex color (e.g. "#38ef7d").')
        .default('#38ef7d'),
      layout: layoutEnum.default('left'),
      font: z
        .string()
        .refine((v) => fontNames.includes(v), {
          message: `Font must be one of: ${fontNames.join(', ')}`,
        })
        .default('Outfit'),
      titleSize: z.number().int().min(28).max(72).default(48),
      descSize: z.number().int().min(14).max(32).default(22),
      gradient: z
        .string()
        .refine((v) => gradientSlugs.includes(v), {
          message: `Gradient must be one of: ${gradientSlugs.join(', ')}`,
        })
        .default('void'),
      overlayOpacity: z.number().min(0.2).max(0.9).default(0.65),
      autoFit: z.boolean().default(false),
    })
    .default({
      accent: '#38ef7d',
      layout: 'left',
      font: 'Outfit',
      titleSize: 48,
      descSize: 22,
      gradient: 'void',
      overlayOpacity: 0.65,
      autoFit: false,
    }),
  output: z
    .object({
      format: z.enum(['png', 'webp', 'pdf']).default('png'),
      quality: z.number().int().min(1).max(100).default(90),
    })
    .default({
      format: 'png',
      quality: 90,
    }),
});

export const validateSchema = z.object({
  // `/validate` is free, unauthenticated and unmetered — the first call a
  // developer (or an SDK generator) makes. Defaulting keeps `{"title":"..."}`
  // working, which is what the published spec has always promised. `/render`
  // deliberately stays strict: it debits quota and returns a real asset, so a
  // silent 1200x630 guess would be a wrong image the caller paid for.
  format: formatEnum.default('og'),
  title: z.string().min(1, "The 'title' field is required."),
  description: z.string().default(''),
  font: z
    .string()
    .refine((v) => fontNames.includes(v), {
      message: `Font must be one of: ${fontNames.join(', ')}`,
    })
    .default('Outfit'),
  titleSize: z.number().int().min(28).max(72).default(48),
  descSize: z.number().int().min(14).max(32).default(22),
  maxTitleLines: z.number().int().min(1).max(10).optional(),
  maxDescLines: z.number().int().min(1).max(10).optional(),
  autoFit: z.boolean().default(false),
});

/**
 * Shape of a fully valid batch request. The route in src/api/batch.ts does not
 * parse with this schema: it validates the envelope, then each item separately,
 * so a single bad item lands in errors.json instead of rejecting the batch.
 */
export const batchSchema = z.object({
  items: z.array(renderSchema).min(1).max(50),
});

export type RenderRequest = z.infer<typeof renderSchema>;
export type ValidateRequest = z.infer<typeof validateSchema>;
export type BatchRequest = z.infer<typeof batchSchema>;
