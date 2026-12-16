![og-engine banner](.github/banner.png)

<p align="center">
  <img src="https://img.shields.io/badge/render_time-~22ms-00d084?style=for-the-badge" alt="Render Time ~22ms" />
  <img src="https://img.shields.io/badge/memory-4.3MB_per_OG_render-blue?style=for-the-badge" alt="Memory 4.3MB per concurrent OG render" />
  <img src="https://img.shields.io/badge/zero-browser_deps-purple?style=for-the-badge" alt="Zero Browser Dependencies" />
</p>

<h1 align="center">OG Engine</h1>

<p align="center">
  <strong>Generate OG images in milliseconds. No browser. No Puppeteer. No BS.</strong>
</p>

<p align="center">
  Server-side image generation API powered by Canvas-based text measurement.<br/>
  Drop-in replacement for Puppeteer/Playwright image pipelines.
</p>

<p align="center">
  <a href="https://og-engine.com/signup"><strong>Get a free API key</strong></a> &bull;
  <a href="#quick-start">Quick Start</a> &bull;
  <a href="#api-reference">API Reference</a> &bull;
  <a href="#self-hosting">Self-Host</a> &bull;
  <a href="#benchmarks">Benchmarks</a> &bull;
  <a href="#templates">Templates</a> &bull;
  <a href="#roadmap">Roadmap</a>
</p>

---

<!-- portfolio-toc:start -->

## Table of Contents

- [Why OG Engine?](#why-og-engine)
- [Quick Start](#quick-start)
- [API Reference](#api-reference)
- [Formats](#formats)
- [Fonts](#fonts)
- [Style Options](#style-options)
- [Templates](#templates)
- [Integration Examples](#integration-examples)
- [Benchmarks](#benchmarks)
- [Self-Hosting](#self-hosting)
- [Tech Stack](#tech-stack)
- [Project Structure](#project-structure)
- [Roadmap](#roadmap)
- [Comparison with Alternatives](#comparison-with-alternatives)
- [Contributing](#contributing)
- [License](#license)

<!-- portfolio-toc:end -->

## Features

- **Millisecond OG images** — generate Open Graph images, social cards and email banners server-side in ~22ms, at ~4.3MB per concurrent OG render on top of a ~90MB idle process
- **No browser** — Canvas-based text measurement instead of Puppeteer/Playwright, so no headless Chromium to ship or scale
- **Drop-in replacement** — swap it in for an existing Puppeteer/Playwright image pipeline
- **Multiple templates & formats** — a template system with several ready formats (incl. a README banner generator)
- **Curated fonts** — a unified, bundled font set registered for consistent rendering
- **Use it your way** — an in-process render API, an HTTP service, and an SDK

## Why OG Engine?

Every time you generate an OG image with Puppeteer, you're spinning up a **full Chromium instance** to render some text on a rectangle. That's 500MB of RAM and ~130ms (warm) to ~660ms (cold) of latency — for a PNG.

OG Engine measures text and renders images using server-side Canvas. No DOM, no browser, no headless anything.

| | Puppeteer | **OG Engine** |
|---|---|---|
| Render time | ~130ms (warm) / ~660ms (cold) | **~22ms** |
| Memory per render | ~200-500MB | **~4.3MB (OG) / ~11.3MB (Story) per concurrent render, on a ~90MB idle floor** |
| Infrastructure | Chrome binary, Xvfb, sandboxing | **Node.js process** |
| Concurrency | ~5-10 per instance | **250 concurrent OG / 150 Story on a 2 GB instance; 100 OG / 35 Story at 512MB** ([measured](https://og-engine.com/self-hosting/docker/)) |
| CJK / Arabic glyphs | Yes (full browser, automatic font fallback) | **Yes**, by naming the family (`style.font`: `Noto Sans JP`, `Noto Sans SC`, `Noto Sans KR`, `Noto Sans Arabic`) — bundled, but not reachable from the Latin-only `Outfit` default |
| Emoji | Yes, from the host's system emoji font | **Yes** — Noto Color Emoji bundled in the image, applied automatically, identical on every host |

## Quick Start

### One-liner

Start a keyless local server first — `AUTH_ENABLED=false bun run dev`, see
[Run locally](#run-locally) — then:

```bash
curl -X POST http://localhost:3000/render \
  -H "Content-Type: application/json" \
  -d '{"title": "Hello, OG Engine", "format": "og"}' \
  --output card.png
```

### Run locally

```bash
# Clone & install
git clone https://github.com/Atypical-Consulting/og-engine.git
cd og-engine
bun install

# Download fonts (required on first run)
bun run fonts:download

# Start the server. API-key auth is ON by default; AUTH_ENABLED=false turns it
# off so the cURL calls on this page work without a key.
AUTH_ENABLED=false bun run dev
# → Server running at http://localhost:3000
```

> **About `AUTH_ENABLED=false`** — it is for local smoke tests, not production.
> Start the server without it (the default) and `POST /render` requires an API
> key: `Authorization: Bearer oge_sk_...`. Get a free key (500 renders/month) at
> [og-engine.com](https://og-engine.com), or mint one against your own instance
> with `curl -X POST http://localhost:3000/auth/register -H "Content-Type: application/json" -d '{"email":"you@example.com"}'`.
> `POST /validate` is never metered and answers with or without a key.

### With Docker

```bash
docker build -t og-engine .
docker run -p 3000:3000 -e AUTH_ENABLED=false og-engine
```

Drop `-e AUTH_ENABLED=false` to run the container in its production shape, with
API-key auth on.

## API Reference

### `POST /render`

Generate an image from text + configuration.

```json
{
  "format": "og",
  "title": "Server-Side Text Layout Without a Browser",
  "description": "Pure JS text measurement replaces Puppeteer.",
  "author": "OG Engine",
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
    "overlayOpacity": 0.65
  },
  "output": {
    "format": "png",
    "quality": 90
  }
}
```

**Response:** Binary PNG with performance headers:

```
Content-Type: image/png
X-Render-Time-Ms: 2.34
X-Title-Lines: 2
X-Desc-Lines: 3
X-Layout-Overflow: false
```

### `POST /validate`

Check if text fits without generating an image. Ultra-fast.

```json
{
  "format": "og",
  "title": "Some headline",
  "description": "Some body text",
  "font": "Outfit",
  "titleSize": 48,
  "maxTitleLines": 3
}
```

```json
{
  "fits": true,
  "format": "og",
  "title": { "lines": 1, "maxLines": 3, "overflow": false },
  "description": { "lines": 1, "maxLines": 4, "overflow": false },
  "computeTimeMs": 0.43
}
```

### `POST /render/from-url`

Zero-config image generation — OG Engine fetches the page at `url`, extracts its Open Graph tags, and renders a card automatically.

```json
{
  "url": "https://myblog.com/posts/my-article",
  "format": "og",
  "style": { "gradient": "deep-sea" }
}
```

Optional `overrides` lets you override specific fields (e.g. `tag`) while keeping the scraped title and description.

### `GET /health`

```json
{
  "status": "ok",
  "fonts": [
    "Inter", "Roboto", "Open Sans", "Lato", "Montserrat", "Poppins", "Outfit", "Sora",
    "Noto Sans JP", "Noto Sans Arabic", "Noto Sans SC", "Noto Sans KR"
  ],
  "formats": ["og", "twitter", "square", "linkedin", "story", "readme"],
  "templates": ["default", "social-card", "blog-hero", "email-banner", "event", "github-repo", "product-card", "readme-banner", "testimonial", "news-article", "pricing", "profile-card", "announcement"],
  "version": "0.3.0",
  "build": {
    "commit": "32b7db1b8d1fbccc8ef1749de5f2575ed2043159",
    "image": "registry.fly.io/og-engine:deployment-01M9V5Y6WR7ME1N33NBMDRZ8MT",
    "machineVersion": "01M9V5Z01RGD8WENY7FECH7FXQ"
  }
}
```

`fonts` is the only truncated field above: it shows the first eight Latin families
and the four Noto families that close the list. The real response returns all **53**
registered families, in registration order. `formats`, `templates` and `build` are
verbatim. `build` identifies the running deployment, so its values differ per
release — call `GET /health` for the authoritative response rather than copying
this snapshot.

## Formats

| Format | Dimensions | Use case |
|--------|-----------|----------|
| `og` | 1200 × 630 | Open Graph / Facebook |
| `twitter` | 1200 × 675 | Twitter/X cards |
| `square` | 1080 × 1080 | Instagram / general social |
| `linkedin` | 1200 × 627 | LinkedIn posts |
| `story` | 1080 × 1920 | Instagram/TikTok stories |
| `readme` | 1280 × 640 | GitHub social preview / README banner |

## Fonts

53 font families are included out of the box. The most commonly used:

| Font | Weights | Script support |
|------|---------|---------------|
| Outfit | 400, 700, 800 | Latin |
| Inter | 400, 700, 800 | Latin |
| Playfair Display | 400, 700, 800 | Latin |
| Sora | 400, 700, 800 | Latin |
| Space Grotesk | 400, 700 | Latin |
| JetBrains Mono | 400, 700 | Latin (monospace) |
| Noto Sans JP | 400, 700 | Japanese / CJK |
| Noto Sans Arabic | 400, 700 | Arabic / RTL |

## Style Options

**6 built-in gradients:** `void` `deep-sea` `ember` `forest` `plum` `slate`

**3 layout modes:** `left` `center` `bottom`

**Full control over:** accent color, font, title/description size, overlay opacity, tag pill, author line.

## Templates

| Template | Description |
|----------|------------|
| `default` | Accent bar, grid background, tag pill — the classic OG card |
| `social-card` | Large centered title, minimal and clean |
| `blog-hero` | Background image focused with text overlay |
| `email-banner` | Horizontal CTA-style for email campaigns |
| `product-card` | Product name, price, and image highlight |
| `event` | Date, venue, and event title prominent |
| `testimonial` | Quote, author, and avatar layout |
| `github-repo` | Repo name, description, and stats |
| `news-article` | Publication, headline, and category badge |
| `pricing` | Plan name, price, and key features |
| `profile-card` | Avatar, name, title, and social handles |
| `announcement` | Large headline with accent, ideal for launches |

## Integration Examples

### Next.js App Router

```typescript
// app/api/og/[slug]/route.ts
export async function GET(req: Request, { params }: { params: { slug: string } }) {
  const post = await getPost(params.slug)

  const res = await fetch('http://localhost:3000/render', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'og',
      title: post.title,
      description: post.excerpt,
      tag: post.category,
      style: { accent: '#38ef7d', font: 'Outfit' }
    })
  })

  return new Response(res.body, {
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }
  })
}
```

### Node.js / Express

```typescript
import express from 'express'

const app = express()

app.get('/og/:slug', async (req, res) => {
  const image = await fetch('http://localhost:3000/render', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'og',
      title: `My Blog — ${req.params.slug}`,
      style: { gradient: 'deep-sea' }
    })
  })

  res.set('Content-Type', 'image/png')
  res.send(Buffer.from(await image.arrayBuffer()))
})
```

### cURL

Against a keyless local server (`AUTH_ENABLED=false bun run dev`). On an
auth-enabled instance, add `-H "Authorization: Bearer oge_sk_..."` to the
`/render` call — see [Run locally](#run-locally).

```bash
# Generate an OG image
curl -X POST http://localhost:3000/render \
  -H "Content-Type: application/json" \
  -d '{
    "title": "How We Killed Puppeteer",
    "description": "And saved 500MB of RAM per render.",
    "format": "og",
    "tag": "Engineering",
    "style": { "accent": "#ff6b6b", "gradient": "ember", "font": "Playfair Display" }
  }' \
  --output og-card.png

# Check if text fits before rendering
curl -X POST http://localhost:3000/validate \
  -H "Content-Type: application/json" \
  -d '{"title": "Will this headline fit?", "format": "og", "titleSize": 48}'
```

### README banners

A CLI that generates a branded 1280×640 banner for every repo on a GitHub
account and (optionally) opens a PR that adds `.github/banner.png` and a
README reference. It uses the `readme` format and `readme-banner` template,
calling `renderCard` in-process — no HTTP round trip.

```bash
bun run fonts:download            # once, before the first run
bun run banners                   # render every repo -> out/banners/ + contact sheet
bun run banners --only FormCraft --dry-run
bun run banners --account Atypical-Consulting --commit --batch 20
```

Flags: `--account <owner>` (defaults to all known accounts), `--only <name>[,<name>...]`
to target specific repos, `--limit <n>` to cap how many of the *selected*
repos (after `--only`/fork/archive filters) get processed, `--include-forks`
/ `--include-archived` to opt back in (both are skipped by default),
`--dry-run` to log what a commit would do without touching anything, `--commit`
to actually clone, add the banner, and open a PR via `gh`, `--no-pr` to instead
commit and push straight to each repo's default branch (no PR — handy for
bulk-applying to your own repos), and `--batch <n>`
to commit in waves of `n` repos, pausing for Enter between waves when run
from a TTY. Without `--dry-run` or `--commit`, the script only renders to
`out/banners/` and leaves repos untouched. `--commit` refuses to run against
every repo unscoped — pass `--only`, `--limit`, or `--batch` to bound the run.

Content is pulled from each repo's metadata (name, description, primary
language, star count) plus the first line of its README as a tagline; any
emoji in the tagline are stripped. Per-repo overrides live in a repo's own
`.og/banner.json`:

```json
{ "tagline": "A punchier one-liner than the README's first line", "accent": "#38ef7d", "wordmark": "Atypical Consulting" }
```

All fields are optional — set only what you want to override.

## Benchmarks

Measured on Apple M2, 8 cores, 24 GB RAM, Bun 1.3.11. 1,000 iterations per scenario with 50 warmup (discarded). Full report: [`benchmarks/results/2026-04-03-report.md`](benchmarks/results/2026-04-03-report.md).

### OG Engine Results

| Scenario | Text Measure (P50) | Canvas Draw (P50) | PNG Encode (P50) | Full Pipeline (P50) | Full Pipeline (P95) |
|---|---|---|---|---|---|
| Baseline (og, 1 line, Outfit) | 114µs | 50µs | 21.39ms | **21.57ms** | 22.79ms |
| Long text (og, overflow, Outfit) | 390µs | 78µs | 24.34ms | **24.83ms** | 26.41ms |
| Story format (1080×1920, Outfit) | 426µs | 98µs | 59.37ms | **59.96ms** | 65.02ms |
| CJK (og, Noto Sans JP) | 126µs | 79µs | 24.12ms | **24.34ms** | 26.92ms |

### vs Puppeteer

| Scenario | OG Engine (P50) | Puppeteer Warm (P50) | Puppeteer Cold (P50) | Speedup (warm) |
|---|---|---|---|---|
| Baseline | **21.57ms** | 128.75ms | 657.55ms | **6x** |
| Long text | **24.83ms** | 132.14ms | 634.03ms | **5x** |

### Run it yourself

```bash
bun run bench          # OG Engine only
bun run bench:full     # Includes Puppeteer comparison
```

## Self-Hosting

OG Engine is designed to self-host. It's a single Bun/Node.js process with no external dependencies.

**Requirements:**
- Bun 1.0+ (recommended) or Node.js 20+
- ~50MB disk (fonts + binary)
- ~90MB RAM for the warm idle process, plus ~4.3MB per concurrent `og` render or ~11.3MB per concurrent `story` render. A 512MB machine held 100 concurrent `og` renders or 35 concurrent `story` renders; a 2 GB machine held 250 `og` or 150 `story` — see the [measured capacity table](https://og-engine.com/self-hosting/docker/). A machine has to be sized for the largest format it serves.

```bash
# Production
bun run start

# Or with Node.js
npx tsx src/index.ts
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port |
| `HOST` | `0.0.0.0` | Bind address |
| `AUTH_ENABLED` | on | API-key auth on `/render`, `/render/batch`, `/render/from-url`, `/usage`, `/triggers`, `/billing`. On unless set to the exact string `false`. Set `AUTH_ENABLED=false` for keyless local smoke tests only. |

## Tech Stack

| Component | Technology | Why |
|-----------|-----------|-----|
| Runtime | [Bun](https://bun.sh) | Native TypeScript, fast startup |
| HTTP | [Hono](https://hono.dev) | Ultra-light, runs everywhere |
| Canvas | [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) | Fastest server-side Canvas for Node/Bun |
| Validation | [Zod](https://zod.dev) | Type-safe request validation |
| Fonts | Google Fonts (TTF) | Downloaded locally, zero runtime fetching |

## Project Structure

```
og-engine/
├── src/
│   ├── index.ts              # Hono server
│   ├── api/
│   │   ├── render.ts         # POST /render — image generation
│   │   ├── validate.ts       # POST /validate — text fit check
│   │   └── health.ts         # GET /health — discovery
│   ├── engine/
│   │   ├── text-measure.ts   # Line breaking & text measurement
│   │   ├── renderer.ts       # Canvas compositing & rendering
│   │   ├── fonts.ts          # Font loading & registration
│   │   ├── formats.ts        # Format definitions (og, twitter, etc.)
│   │   └── gradients.ts      # Gradient presets
│   └── schemas/
│       └── request.ts        # Zod request schemas
├── fonts/                    # TTF files (downloaded at build time)
├── benchmarks/               # Performance benchmark suite
└── tests/                    # Vitest test suite
```

## Roadmap

- [x] **Phase 1 — Core API** *(complete)*
  - Hono server with render, validate, health endpoints
  - Canvas-based text measurement engine
  - 6 formats, 6 gradients, 53 fonts
  - Zod validation, CORS, error handling
  - Benchmark suite with statistical analysis

- [ ] **Phase 2 — Production Features**
  - All 13 templates (default, social-card, blog-hero, email-banner, product-card, readme-banner, event, testimonial, github-repo, news-article, pricing, profile-card, announcement)
  - `variables` and `images` fields for template-level dynamic content
  - `POST /render/from-url` — zero-config rendering from a URL's OG tags
  - Background image upload (multipart)
  - WebP output
  - LRU text cache, batch endpoint, rate limiting

- [ ] **Phase 3 — Scale & Polish**
  - API key authentication & usage tracking
  - Redis cache layer
  - OpenAPI documentation
  - TypeScript SDK (npm)
  - Docker + Fly.io deployment

- [ ] **Phase 4 — Growth**
  - Custom template builder (JSON DSL)
  - AI text fitting (auto font-size adjustment)
  - Edge deployment (Cloudflare Workers)
  - PDF output, webhook triggers

## Comparison with Alternatives

| Feature | OG Engine | @vercel/og | Puppeteer | Cloudinary |
|---------|-----------|-----------|-----------|------------|
| Render speed | ~22ms | Not benchmarked | ~130ms (warm) / ~660ms (cold) | Not benchmarked |
| Self-hostable | Yes | Vercel only | Yes | No |
| No browser needed | Yes | Yes (Satori) | No | N/A |
| CJK / Arabic glyphs | Yes, by naming the family | Partial | Yes | Yes |
| Emoji | Yes | Partial | Yes | Yes |
| Multiple formats | 6 | 1 | Any | Many |
| Custom fonts | 53 built-in | Manual setup | Any | Limited |
| Text validation | Yes | No | No | No |
| Batch rendering | Planned | No | Manual | Yes |
| Open source | Yes | Yes | Yes | No |

## Contributing

Contributions are welcome! Here's how to get started:

```bash
git clone https://github.com/Atypical-Consulting/og-engine.git
cd og-engine
bun install
bun run fonts:download
bun run test
bun run dev
```

**Areas where help is needed:**
- Additional templates and gradient presets
- Font coverage (more scripts/languages)
- Integration examples (Astro, Nuxt, SvelteKit, etc.)
- Performance optimizations in the rendering pipeline
- Visual regression test suite

## License

OG Engine's server (`src/` and everything at the repo root) is licensed under
the [Functional Source License, Version 1.1, Apache 2.0 Future License](./LICENSE)
(FSL-1.1-Apache-2.0). You can read, modify, and self-host it for any purpose
**except** making it available to third parties as a hosted service or
embedding it in a commercial product you distribute. Every release
automatically converts to [Apache-2.0](./LICENSE-APACHE-2.0) two years after
its release date — see [`LICENSE-HISTORY.md`](./LICENSE-HISTORY.md).

The SDK (`sdk/`) is licensed under [Apache-2.0](./sdk/LICENSE) — use it freely
in any project, commercial or not.

**Using OG Engine inside a commercial product or SaaS?**
See [`COMMERCIAL-LICENSE.md`](./COMMERCIAL-LICENSE.md) or email
**philippe@atypical.consulting**.

---

<p align="center">
  <strong>If OG Engine saves you from running Puppeteer, consider giving it a star.</strong><br/>
  It helps others discover the project.
</p>

<p align="center">
  <a href="https://github.com/Atypical-Consulting/og-engine">
    <img src="https://img.shields.io/github/stars/Atypical-Consulting/og-engine?style=social" alt="GitHub Stars" />
  </a>
</p>
