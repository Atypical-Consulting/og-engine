import { createCanvas, type Image, loadImage } from '@napi-rs/canvas';
import { autoFitCard } from './autofit';
import { type CustomTemplateDefinition, renderCustomTemplate } from './custom-template';
import { fontFamilyStack } from './font-catalog';
import { getFontByName } from './fonts';
import { FORMATS, type FormatKey } from './formats';
import { buildPdf } from './pdf';
import { getTemplate } from './templates';
import { beginTextMeasureProfile, endTextMeasureProfile } from './text-measure';

export interface RenderOptions {
  title: string;
  description: string;
  author: string;
  tag: string;
  format: FormatKey;
  template: string;
  accent: string;
  layout: 'left' | 'center' | 'bottom';
  titleSize: number;
  descSize: number;
  fontName: string;
  gradient: string;
  bgImageBuffer: Buffer | null;
  overlayOpacity: number;
  autoFit: boolean;
  customTemplateDefinition?: CustomTemplateDefinition;
  outputFormat: 'png' | 'webp' | 'pdf';
  variables?: Record<string, string>;
  namedImages?: Record<string, import('@napi-rs/canvas').Image | null>;
  outputQuality: number;
  timing?: boolean;
}

export interface RenderPhases {
  /** Decoding a caller-supplied background image. 0 when none was supplied. */
  imageLoadMs: number;
  /** Time inside text measurement: word-wrap plus glyph-width lookups. */
  textMeasureMs: number;
  /** Compositing onto the Canvas, excluding the text measurement above. */
  canvasDrawMs: number;
  pngEncodeMs: number;
  totalMs: number;
  /** Text-measurement call counts, so a 0ms reading can be told apart from an unmeasured one. */
  textMeasureCalls: number;
  textMeasureCacheHits: number;
}

export interface RenderResult {
  buffer: Buffer;
  contentType: string;
  width: number;
  height: number;
  titleTotalLines: number;
  titleVisibleLines: number;
  descTotalLines: number;
  descVisibleLines: number;
  overflow: boolean;
  phases?: RenderPhases;
}

export async function renderCard(options: RenderOptions): Promise<RenderResult> {
  const {
    title,
    description,
    author,
    tag,
    format,
    template,
    accent,
    layout,
    fontName,
    gradient: gradientSlug,
    bgImageBuffer,
    overlayOpacity,
    autoFit,
    outputFormat,
    outputQuality,
    timing,
  } = options;

  // Auto-fit font sizes if requested
  let { titleSize, descSize } = options;
  if (autoFit) {
    const fitted = autoFitCard({ title, description, format, fontName });
    titleSize = fitted.titleSize;
    descSize = fitted.descSize;
  }

  const fmt = FORMATS[format];
  if (!fmt) throw new Error(`Unknown format: ${format}`);

  const W = fmt.w;
  const H = fmt.h;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const fontEntry = getFontByName(fontName);
  // Templates build `ctx.font` strings from this and also measure with it, so
  // the fallback chain has to be baked in here — once — or a glyph the chosen
  // family lacks is drawn as `▯` at a width measured from the same missing
  // glyph. See GLYPH_FALLBACK_CHAIN: registering a font does not make the
  // canvas reach for it, naming it does.
  const fontFamily = fontFamilyStack(fontEntry.family);
  // Text measurement happens inside the template, interleaved with drawing, so
  // it is accumulated by the measurement module rather than bracketed here.
  if (timing) beginTextMeasureProfile();
  const t = timing ? { t0: performance.now(), t1: 0, t2: 0, t3: 0 } : null;

  // Load background image if provided
  let bgImage: Image | null = null;
  if (bgImageBuffer) {
    bgImage = await loadImage(bgImageBuffer);
  }

  if (t) t.t1 = performance.now();

  const variables: Record<string, string> = {
    title,
    description,
    author,
    tag,
    ...options.variables,
  };

  // Run template — custom DSL or built-in
  let result: import('./templates').TemplateResult;
  if (options.customTemplateDefinition) {
    result = renderCustomTemplate(
      options.customTemplateDefinition,
      ctx,
      W,
      H,
      variables,
      { accent, fontFamily },
      bgImage,
      options.namedImages ?? {},
    );
  } else {
    const templateFn = getTemplate(template);
    result = templateFn({
      canvas,
      ctx,
      width: W,
      height: H,
      format: fmt,
      content: { title, description, author, tag },
      style: {
        accent,
        layout,
        fontFamily,
        titleSize,
        descSize,
        gradient: gradientSlug,
      },
      bgImage,
      overlayOpacity,
      variables,
      namedImages: options.namedImages ?? {},
    });
  }

  if (t) t.t2 = performance.now();

  // Encode output
  let buffer: Buffer;
  let contentType: string;

  if (outputFormat === 'pdf') {
    const pngBuffer = canvas.toBuffer('image/png');
    buffer = buildPdf(pngBuffer, W, H);
    contentType = 'application/pdf';
  } else if (outputFormat === 'webp') {
    buffer = canvas.toBuffer('image/webp', outputQuality);
    contentType = 'image/webp';
  } else {
    buffer = canvas.toBuffer('image/png');
    contentType = 'image/png';
  }

  let phases: RenderPhases | undefined;
  if (t) {
    t.t3 = performance.now();
    const measure = endTextMeasureProfile();
    // The template interleaves measuring and drawing, so subtract the measured
    // time back out to keep the phases additive: load + measure + draw + encode.
    const drawMs = Math.max(0, t.t2 - t.t1 - measure.ms);
    phases = {
      imageLoadMs: Number((t.t1 - t.t0).toFixed(3)),
      textMeasureMs: Number(measure.ms.toFixed(3)),
      canvasDrawMs: Number(drawMs.toFixed(3)),
      pngEncodeMs: Number((t.t3 - t.t2).toFixed(3)),
      totalMs: Number((t.t3 - t.t0).toFixed(3)),
      textMeasureCalls: measure.calls,
      textMeasureCacheHits: measure.cacheHits,
    };
  }

  return {
    buffer,
    contentType,
    width: W,
    height: H,
    ...result,
    phases,
  };
}
