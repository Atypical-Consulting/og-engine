# OG Engine — Headless Chrome Killer

> **Status: this is the original pre-build handoff brief, kept for history. It describes what we set out to
> build in April 2026, not what shipped. Do not follow its install or layout instructions.**
>
> The one difference that matters: **`@chenglou/pretext` was never adopted.** It is not in `package.json` and
> is imported nowhere. Text measurement is `src/engine/text-measure.ts` — `@napi-rs/canvas`'s `measureText()`
> with a hand-rolled wrap — not the `src/engine/layout.ts` Pretext wrapper this brief plans. Every "Pretext"
> below is aspirational; §10's `bun add @chenglou/pretext` would add a dependency we do not use.
> The attribution was removed from the public site under the ATY-98 ruling and is not coming back.
>
> For current architecture read `src/` and the repo's docs site, not this file.

## Handoff Brief for Claude Code

> **TL;DR:** Build a server-side image generation API powered by Pretext's text measurement engine. It replaces Puppeteer/headless Chrome for generating OG images, social cards, email banners, and dynamic visual content. ~22ms renders (text layout <1ms, [benchmarked](/benchmarks/)), zero browser dependencies.

---

## 1. What the POC Proved

We built a working browser-based prototype that demonstrates:

- **Canvas-based text measurement** (Pretext's core principle) computes exact line breaks, heights, and overflow for any text — including CJK, Arabic, emoji — without DOM
- **~22ms renders** vs Puppeteer (~130ms warm, ~660ms cold) = **6-30x speedup** ([benchmarked](/benchmarks/))
- **Multi-format output** (OG 1200×630, Twitter, Square, LinkedIn, Story)
- **Google Fonts integration** with dynamic loading
- **Background image compositing** with overlay controls
- **PNG export** directly from Canvas

The POC runs entirely client-side. The production version should run **server-side as an HTTP API**.

> **Canonical decisions:** Product decisions (pricing, auth model, feature gating) are defined in `docs/analysis/DECISIONS.md`. That file is the source of truth — all documentation and implementation must align with it.

---

## 2. Product Vision

### What it is
An API service that generates images with perfectly laid-out text. Send JSON, get back a PNG/SVG/WebP.

### Who it's for
- **SaaS platforms** generating OG/social cards per page (blogs, docs, e-commerce)
- **Email marketing tools** generating personalized banners at scale
- **Ad tech** validating creative copy fits ad unit dimensions
- **Any product** currently running Puppeteer/Playwright to render text into images

### Why it wins
| | Puppeteer | OG Engine |
|---|---|---|
| Render time | ~130ms (warm) / ~660ms (cold) | ~22ms ([benchmarked](/benchmarks/)) |
| Memory per render | ~200-500MB | ~4.3MB (OG) / ~11.3MB (Story), on a ~90MB idle floor |
| Infrastructure | Chrome binary, Xvfb, sandboxing | Node.js process |
| Concurrency | One Chrome process per parallel render | 250 concurrent OG renders on a 2 GB machine, 150 Story ([measured](/self-hosting/docker/)) |
| Languages | All (full browser) | All (Pretext handles bidi, CJK, emoji, grapheme clusters) |

> **Do not copy the capacity row without its qualifiers.** The memory and concurrency figures
> come from the ATY-241 concurrency ladder (`scripts/probe-concurrency.sh` via
> `.github/workflows/container-concurrency-probe.yml`), run on the production image under a real
> cgroup cap with `--cpus 1`, confirmed on `ubuntu-latest` linux/amd64. They are **per machine size
> and per output format**: 512 MB holds 100 concurrent `og` or 35 concurrent `story`, 1 GB holds
> 200/75, 2 GB holds 250/150. 250 was the ladder's highest rung for `og`, not the machine's ceiling.
> A figure published without its machine size and format is a defect — that is what ATY-262 and
> ATY-263 were opened to fix. The canonical table lives on the self-hosting page.
>
> The Puppeteer column is **not** our measurement. We have measured neither its concurrency
> ceiling nor its per-render memory on comparable hardware, so that column states the mechanism
> rather than a number we cannot cite, and no concurrency multiplier is available in either
> direction. Do not re-introduce `~5-10 per instance`; it was never sourced.

---

## 3. Technical Architecture

### Stack

```
Runtime:        Bun (preferred) or Node.js 20+
Text layout:    @chenglou/pretext (npm)
Canvas:         @napi-rs/canvas (for server-side Canvas API)
HTTP:           Hono (lightweight, works on Bun/Node/CF Workers)
Fonts:          Google Fonts downloaded + cached locally
Image output:   PNG (default), WebP, SVG
Deployment:     Docker → Fly.io / Railway / any container platform
```

### Why these choices

- **@chenglou/pretext** — the core engine. Use `prepare()` + `layout()` for height-only checks, `prepareWithSegments()` + `layoutWithLines()` when we need actual line content for rendering
- **@napi-rs/canvas** — Node-compatible Canvas API (same as browser Canvas). Fastest server-side canvas for Node/Bun. Alternative: `skia-canvas`
- **Hono** — ultra-lightweight HTTP framework, runs everywhere (Bun, Node, Cloudflare Workers, Deno)
- **Local font files** — download Google Fonts as .ttf/.woff2 and register them with the canvas. No runtime font fetching

### Project Structure

```
og-engine/
├── CLAUDE.md              # This file
├── package.json
├── tsconfig.json
├── Dockerfile
├── src/
│   ├── index.ts           # HTTP server (Hono)
│   ├── api/
│   │   ├── render.ts      # POST /render endpoint
│   │   ├── validate.ts    # POST /validate endpoint (text-fits-check)
│   │   └── health.ts      # GET /health
│   ├── engine/
│   │   ├── layout.ts      # Pretext wrapper — text measurement & line breaking
│   │   ├── renderer.ts    # Canvas rendering — composites bg, text, decorations
│   │   ├── fonts.ts       # Font loading & registration
│   │   └── templates.ts   # Built-in card templates
│   ├── templates/
│   │   ├── og-default.ts  # Default OG card template
│   │   ├── social-card.ts # Social media card
│   │   ├── blog-hero.ts   # Blog post hero image
│   │   └── email-banner.ts
│   ├── fonts/             # Downloaded .ttf files
│   │   ├── inter/
│   │   ├── outfit/
│   │   ├── playfair-display/
│   │   └── ...
│   └── utils/
│       ├── color.ts       # Color manipulation
│       ├── image.ts       # Image loading/resizing
│       └── cache.ts       # LRU cache for prepared text
├── tests/
│   ├── layout.test.ts     # Text measurement accuracy tests
│   ├── render.test.ts     # Snapshot/visual regression tests
│   ├── api.test.ts        # API endpoint tests
│   └── benchmark.ts       # Performance benchmarks
└── scripts/
    └── download-fonts.ts  # Script to fetch Google Fonts
```

---

## 4. API Design

### `POST /render`

Generate an image from text + configuration.

**Request:**
```json
{
  "format": "og",
  "template": "default",
  "title": "Server-Side Text Layout Without a Browser",
  "description": "Pure JS text measurement replaces Puppeteer.",
  "author": "Pretext Engine",
  "tag": "Open Source",
  "variables": {
    "read_time": "4 min read",
    "category": "Engineering"
  },
  "images": {
    "avatar": "https://example.com/author.png"
  },
  "style": {
    "accent": "#38ef7d",
    "layout": "left",
    "font": "Outfit",
    "titleSize": 48,
    "descSize": 22,
    "gradient": "void",
    "backgroundImage": null,
    "overlayOpacity": 0.65
  },
  "output": {
    "format": "png",
    "quality": 90
  }
}
```

**Response:** Binary image (PNG/WebP) with headers:
```
Content-Type: image/png
X-Render-Time-Ms: 2.34
X-Title-Lines: 2
X-Desc-Lines: 3
X-Layout-Overflow: false
```

### `POST /validate`

Check if text fits a given layout WITHOUT generating an image. Ultra-fast.

**Request:**
```json
{
  "format": "og",
  "title": "Some headline",
  "description": "Some body text",
  "font": "Outfit",
  "titleSize": 48,
  "descSize": 22,
  "maxTitleLines": 3,
  "maxDescLines": 4
}
```

**Response:**
```json
{
  "fits": true,
  "title": { "lines": 2, "maxLines": 3, "overflow": false },
  "description": { "lines": 3, "maxLines": 4, "overflow": false },
  "computeTimeMs": 0.12
}
```

### `POST /render/from-url`

Zero-config image generation — fetches OG tags from a URL and renders a card automatically.

**Request:**
```json
{
  "url": "https://myblog.com/posts/my-article",
  "format": "og",
  "style": { "gradient": "deep-sea" },
  "overrides": { "tag": "New Post" }
}
```

**Response:** Binary image (PNG/WebP), same headers as `POST /render`.

### `POST /render/batch`

Render multiple images in one request (for bulk generation).

**Request:**
```json
{
  "items": [
    { "format": "og", "title": "Post 1", ... },
    { "format": "twitter", "title": "Post 2", ... }
  ]
}
```

**Response:** Multipart or ZIP archive of images.

### `GET /health`

```json
{
  "status": "ok",
  "fonts": ["Outfit", "Playfair Display", "Sora", ...],
  "formats": ["og", "twitter", "square", "linkedin", "story"],
  "templates": ["default", "social-card", "blog-hero", "email-banner", "product-card", "event", "testimonial", "github-repo", "news-article", "pricing", "profile-card", "announcement"],
  "version": "0.1.0"
}
```

---

## 5. Engine Implementation Notes

### Text Layout (layout.ts)

```typescript
import { prepareWithSegments, layoutWithLines } from '@chenglou/pretext'

// Wrapper that returns lines + overflow info for a text block
export function layoutText(text: string, font: string, maxWidth: number, lineHeight: number, maxLines: number) {
  const prepared = prepareWithSegments(text, font)
  const { lines, height, lineCount } = layoutWithLines(prepared, maxWidth, lineHeight)
  
  const visibleLines = lines.slice(0, maxLines)
  const overflow = lineCount > maxLines
  
  // Add ellipsis to last visible line if overflow
  if (overflow && visibleLines.length > 0) {
    const last = visibleLines[visibleLines.length - 1]
    visibleLines[visibleLines.length - 1] = {
      ...last,
      text: last.text + '…'
    }
  }
  
  return { visibleLines, totalLines: lineCount, overflow, height }
}
```

### Font Registration (fonts.ts)

```typescript
import { GlobalFonts } from '@napi-rs/canvas'
import { readdir } from 'fs/promises'

export async function registerFonts(fontsDir: string) {
  // Register all .ttf files in the fonts directory
  // GlobalFonts.registerFromPath(path, familyName)
  // Build a map of available fonts for validation
}
```

### Caching Strategy

- **Font preparation cache:** Pretext's `prepare()` results can be cached per (text, font) pair using an LRU cache. This avoids re-segmenting identical strings.
- **Image cache:** Optional Redis/memory cache keyed on request hash. Most OG images are requested repeatedly (every social share hits the same URL).

---

## 6. Templates System

Templates are functions that take structured content + style and return Canvas drawing instructions:

```typescript
interface TemplateInput {
  canvas: Canvas
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  content: { title: string; description?: string; author?: string; tag?: string }
  style: { accent: string; font: string; layout: string; titleSize: number; descSize: number }
  backgroundImage?: Image | null
  overlayOpacity?: number
}

type Template = (input: TemplateInput) => RenderResult
```

12 templates are available:
1. **default** — accent bar, grid background, tag pill (from POC)
2. **social-card** — large centered title, minimal
3. **blog-hero** — background image focused, text overlay at bottom
4. **email-banner** — horizontal, CTA-style
5. **product-card** — product name, price, and image highlight
6. **event** — date, venue, and event title prominent
7. **testimonial** — quote, author, and avatar layout
8. **github-repo** — repo name, description, and stats
9. **news-article** — publication, headline, and category badge
10. **pricing** — plan name, price, and key features
11. **profile-card** — avatar, name, title, and social handles
12. **announcement** — large headline with accent, ideal for launches

---

## 7. Build Priorities

### Phase 1 — Core API (week 1)
- [ ] Project setup (Bun + Hono + TypeScript)
- [ ] Font downloading script + registration with @napi-rs/canvas
- [ ] Pretext integration for text measurement
- [ ] Canvas renderer for the default template
- [ ] `POST /render` endpoint returning PNG
- [ ] `POST /validate` endpoint
- [ ] `GET /health` endpoint
- [ ] Basic tests + benchmark script
- [ ] Dockerfile

### Phase 2 — Production Features (week 2)
- [ ] All 12 templates
- [ ] `variables` and `images` fields for template-level dynamic content
- [ ] `POST /render/from-url` endpoint
- [ ] Background image upload support (multipart form)
- [ ] WebP output option
- [ ] LRU cache for prepared text
- [ ] Request validation with Zod
- [ ] Error handling + structured error responses
- [ ] Rate limiting
- [ ] CORS configuration
- [ ] Batch endpoint

### Phase 3 — Scale & Polish (week 3)
- [ ] Redis cache layer for rendered images
- [ ] API key authentication
- [ ] Usage tracking / metering
- [ ] OpenAPI/Swagger documentation
- [ ] SDK (TypeScript client library)
- [ ] Deploy to Fly.io with auto-scaling
- [ ] Landing page

### Phase 4 — Growth (future)
- [ ] Custom template builder (JSON DSL)
- [ ] Webhook triggers (auto-regenerate on content update)
- [ ] Edge deployment (Cloudflare Workers — may need alternative to @napi-rs/canvas)
- [ ] AI text fitting: auto-adjust font size to fit constraints
- [ ] PDF output

---

## 8. Key Decisions to Make

1. **@napi-rs/canvas vs skia-canvas vs node-canvas?**
   → Recommend @napi-rs/canvas for performance. Benchmark all three.

2. **Bun vs Node?**
   → Bun preferred for speed + native TypeScript. Ensure @napi-rs/canvas works in Bun (has native addon support since 1.0).

3. **Pricing model?**
   → Free tier: 500 renders/month. Starter: €10/mo for 10k. Pro: €39/mo for 50k. Scale: €99/mo for 200k. See docs/analysis/DECISIONS.md for canonical pricing.

4. **Monorepo or separate repos?**
   → Start monorepo: API + landing page + SDK in one repo.

---

## 9. Reference

- **Pretext repo:** https://github.com/chenglou/pretext
- **Pretext npm:** `@chenglou/pretext`
- **@napi-rs/canvas:** https://github.com/Brooooooklyn/canvas
- **Hono:** https://hono.dev
- **POC code:** See the og-engine.jsx artifact from this conversation for the rendering logic — it's directly portable to server-side Canvas

---

## 10. First Command for Claude Code

```bash
mkdir og-engine && cd og-engine
bun init -y
bun add @chenglou/pretext @napi-rs/canvas hono zod
bun add -d typescript @types/node vitest
```

Then: implement `src/index.ts` with the Hono server, `src/engine/layout.ts` with Pretext integration, and `src/engine/renderer.ts` with the Canvas rendering logic ported from the POC.

---

## 11. Release Checklist (License)

Every time a release tag is pushed, append a row to
[`LICENSE-HISTORY.md`](./LICENSE-HISTORY.md):

```
| <version> | <YYYY-MM-DD today> | <YYYY-MM-DD today + 2 years> |
```

This is required so that the FSL Change Date for each release is
discoverable. Without it, the license conversion clause is legally vague.

### When cutting v0.1.0 (the first release)

Update the existing `0.1.0` row **in place** — do not add a new row. Replace
both `TBD` cells with the real release date and `release date + 2 years`.
After this update, the table should have exactly one row.

### When cutting any subsequent release (v0.2.0, v0.3.0, ...)

Append a new row below the existing ones. Example for a release cut on
2026-06-01:

```
| 0.2.0   | 2026-06-01   | 2028-06-01                |
```

Never modify an already-published release's row — the Change Date is a
legal commitment tied to the release date and must not move.
