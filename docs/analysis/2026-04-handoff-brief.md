# OG Engine — Headless Chrome Killer

> ## ⚠️ HISTORICAL DOCUMENT — DO NOT FOLLOW
>
> This is the **April 2026 greenfield handoff brief**, archived verbatim on 2026-12-14.
> It was the plan *before* the product was built. It is kept for provenance only.
> It is **not** a description of the shipped system and **not** a source of conventions.
>
> **Do not run any command in this file.** Section 10 installs `@chenglou/pretext`,
> which was evaluated and rejected — it is not a dependency, and nothing in the
> repository imports it. The text-measurement path that actually shipped is
> `@napi-rs/canvas` `measureText()` in `src/engine/text-measure.ts`, with script-aware
> line breaking in `src/engine/line-break.ts`.
>
> Other claims below that the shipped tree contradicts: the `src/` layout in section 3
> (no `src/auth`, `src/billing`, `src/db`, `src/email`, `src/analytics`, `src/dashboard`,
> `src/middleware`, `src/openapi`, or the SDK, all of which shipped), the five-format
> lists in sections 1 and 4 (six formats ship), the twelve-template list in section 6
> (thirteen ship), and every unchecked box in section 7 (most of it shipped).
>
> **For current conventions, read [`CLAUDE.md`](../../CLAUDE.md) at the repository root.**

## Handoff Brief for Claude Code

> **TL;DR:** Build a server-side image generation API powered by Pretext's text measurement engine. It replaces Puppeteer/headless Chrome for generating OG images, social cards, email banners, and dynamic visual content. ~22ms renders (text layout <1ms, [benchmarked](/benchmarks/)), zero browser dependencies.

---

## 1. What the POC Proved

We built a working browser-based prototype that demonstrates:

- **Canvas-based text measurement** (Pretext's core principle) computes exact line breaks, heights, and overflow for any text — including CJK, Arabic, emoji — without DOM
- **~22ms renders** vs Puppeteer (~130ms warm browser, ~660ms relaunched per render) = **6-30x speedup depending on browser reuse** ([benchmarked](/benchmarks/))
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
| Render time | ~130ms (warm browser) / ~660ms (relaunched per render) | ~22ms ([benchmarked](/benchmarks/)) |
| Memory per render | ~200-500MB | ~10MB |
| Infrastructure | Chrome binary, Xvfb, sandboxing | Node.js process |
| Concurrency | ~5-10 per instance | ~500+ per instance |
| Languages | All (full browser) | All (Pretext handles bidi, CJK, emoji, grapheme clusters) |

> ### What this table got wrong
>
> The four rows above are preserved as written in April 2026. Three of them are now known to be
> false. They are left in place because a silently corrected archive stops being evidence of what
> was believed — but do not quote any figure from this table. The corrections:
>
> **Concurrency — `~500+ per instance` was never sourced.** The measured capacity is **250
> concurrent `og` renders on a 2 GB machine, 150 `story`**; 1 GB holds 200/75 and 512 MB holds
> 100/35. The figures are per machine size *and* per output format, and **250 was the ladder's
> highest rung, not the machine's ceiling** — the probe stopped there, it did not fail there.
> Source: the ATY-241 concurrency ladder, run in CI against the production image under a real
> cgroup cap with `--cpus 1`. The probe harness itself is not in the tree on `dev`, so the
> method is named here rather than cited by path. The canonical table is on the
> [self-hosting page](/self-hosting/docker/); read it there rather than restating it.
>
> **Memory per render — `~10MB` is wrong in both directions.** Measured: **~4.3 MB for `og`,
> ~11.3 MB for `story`**, on top of a **~90 MB idle floor** the single number omits entirely.
>
> **The Puppeteer column is not our measurement.** `~5-10 per instance` and `~200-500MB` were
> never measured by us on comparable hardware. Do not re-introduce them, and do not derive a
> speed or capacity multiple from them — no such multiplier is available in either direction.
>
> **Pretext handles nothing; it was never adopted.** `@chenglou/pretext` is absent from
> `package.json` and imported nowhere. Text measurement is `@napi-rs/canvas`'s `measureText()` in
> `src/engine/text-measure.ts`, with script-aware line breaking in `src/engine/line-break.ts`.
> Bidi, CJK, emoji and grapheme-cluster handling are properties of that path and of the font
> registry, not of a dependency we do not have. Relatedly, the Arabic family is named
> **`Noto Sans Arabic`** — `Noto Sans AR` is not a valid value and is rejected with a 400 (ATY-91).
>
> One further error outside this table: §12 lists the `@napi-rs/canvas` repository as
> `github.com/nicknisi/canvas`. The correct URL is `github.com/Brooooooklyn/canvas`.
>
> Render time (`~22ms`) is the one row that still holds; see [benchmarks](/benchmarks/).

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
- **@napi-rs/canvas:** https://github.com/nicknisi/canvas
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

> Moved. The release/licence checklist is a live convention, not a 2026-04 plan,
> so it now lives in [`CLAUDE.md`](../../CLAUDE.md) at the repository root. The
> version of it that sat here still told the reader to fill in the `0.1.0` row's
> `TBD` cells and that the table "should have exactly one row"; `0.1.0` shipped on
> 2026-04-16 and `LICENSE-HISTORY.md` has had more rows than that since 0.2.0.
