# CLAUDE.md — OG Engine

Conventions for working in this repository. Written against the shipped tree, not against a plan.
If something here disagrees with the code, the code wins — fix this file in the same PR.

> The original April 2026 greenfield handoff brief is archived at
> [`docs/analysis/2026-04-handoff-brief.md`](./docs/analysis/2026-04-handoff-brief.md).
> It is historical and must not be followed — among other things it installs a
> text-layout library that was evaluated and rejected and is not in `package.json`.
> Its own banner names what is wrong with it.

---

## 1. What this is

A server-side image generation API. Send JSON, get back a PNG/WebP/PDF with correctly
laid-out text. It replaces Puppeteer/headless Chrome for OG images, social cards, email
banners and README banners — no browser, no Chrome binary.

It is a **shipped, billed product**, not a prototype: API keys, plan gating, metering,
Stripe checkout, a session-protected dashboard and transactional email are all live.

- **Canvas-based text measurement** — exact line breaks, heights and overflow computed from
  `measureText()`, with no DOM
- **Multi-format output** (OG 1200×630, Twitter, Square, LinkedIn, Story, README 1280×640)
- **Google Fonts** downloaded to `fonts/` and registered with the canvas at boot
- **Background image compositing** with overlay controls
- **PNG / WebP / PDF output**

> **Canonical product decisions** (pricing, auth model, feature gating) live in
> [`docs/analysis/DECISIONS.md`](./docs/analysis/DECISIONS.md). That file is the source of
> truth; code and docs must align with it.

---

## 2. Stack

Exactly the runtime dependencies in `package.json` — nothing else is installed, and
**nothing here authorises adding a dependency.** If you believe you need a new one, say so
in the PR description first.

| Concern | What we use |
|---|---|
| Runtime | **Bun** (`bun run dev` / `bun run start`) |
| HTTP | **hono** |
| Canvas / rasterisation | **@napi-rs/canvas** |
| Persistence | **better-sqlite3** |
| Billing | **stripe** |
| Transactional email | **resend** |
| Validation | **zod** |
| HTML parsing (OG tag scraping) | **cheerio** |

Dev-only: **typescript**, **vitest**, **@biomejs/biome**, **lefthook**, **puppeteer**
(benchmark baseline only — it is not in the render path), `@types/bun`,
`@types/better-sqlite3`.

Deployment: Docker (`Dockerfile`) → Fly.io (`fly.toml`). Runtime secrets are documented at
the top of `fly.toml` and set with `fly secrets set`. **Never commit a secret.**

---

## 3. Commands

```bash
bun install
bun run dev          # hot-reloading server on :3000
bun run start        # plain server
bun run test         # vitest run
bun run test:watch
bun run type-check   # tsc --noEmit
bun run lint         # biome check src/ tests/
bun run lint:fix     # biome check --write src/ tests/
bun run format       # biome format --write src/ tests/
bun run bench        # benchmarks/run.ts
bun run fonts:download
```

`lefthook` runs `lint` and `type-check` on pre-commit, in parallel. Don't bypass it; if you
must, put the reason in the commit message.

Formatting is Biome's, configured in `biome.json`: 2-space indent, **120-column lines**,
single quotes, organised imports. Run `bun run lint:fix` rather than hand-formatting.

Run the **smallest** set of tests that proves your change. The suite is large; do not run it
all by default.

---

## 4. Project structure

Every path below exists. Keep this section honest when you add a directory.

```
src/
├── index.ts              # Hono app: middleware order, route mounting, boot
├── types.ts
├── api/                  # HTTP endpoints
│   ├── render.ts         # POST /render
│   ├── render-from-url.ts# POST /render/from-url  (scrapes OG tags via cheerio)
│   ├── batch.ts          # POST /render/batch
│   ├── validate.ts       # POST /validate  (fits-check, no image)
│   ├── health.ts         # GET  /health
│   ├── templates.ts      # custom templates (plan-gated)
│   ├── triggers.ts       # webhook triggers
│   ├── usage.ts          # GET  /usage
│   ├── register.ts       # signup
│   ├── billing.ts        # Stripe portal
│   ├── upgrade.ts        # GET /upgrade/:plan — identity-carrying purchase hop
│   ├── webhooks.ts       # inbound Stripe webhooks (signature-verified)
│   ├── analytics.ts
│   └── admin.ts          # token-gated ops endpoints
├── engine/               # rendering core
│   ├── text-measure.ts   # measureText() line measurement + LRU cache
│   ├── line-break.ts     # script-aware breaking (CJK, Korean, space-free scripts)
│   ├── renderer.ts       # composites background, text, decorations
│   ├── formats.ts        # FORMATS — the format registry
│   ├── templates/        # one file per template, re-exported by templates/index.ts
│   ├── templates.ts      # template dispatch
│   ├── custom-template.ts
│   ├── fonts.ts          # registration at boot
│   ├── font-catalog.ts   # CURATED_FONTS — the font registry
│   ├── autofit.ts        # shrink-to-fit sizing
│   ├── gradients.ts
│   ├── language-colors.ts
│   ├── image-loader.ts
│   ├── image-cache.ts    # rendered-image cache
│   ├── cache.ts          # LRUCache
│   ├── meta-extract.ts   # OG tag extraction
│   └── pdf.ts
├── auth/                 # magic-link auth, sessions, CSRF
├── middleware/           # auth, rate-limit, analytics, error-handler
├── billing/prices.ts     # Stripe price id wiring
├── db/                   # better-sqlite3 handle, migrations, analytics tables
├── email/send.ts         # Resend
├── dashboard/            # server-rendered dashboard (htmx), routes + views
├── analytics/            # attribution + identity
├── openapi/              # OpenAPI spec + Swagger UI
├── schemas/request.ts    # Zod request schemas
├── data/google-fonts.json
├── static/               # htmx, dashboard CSS
└── utils/

tests/        # vitest, mirrors src/ (tests/api, tests/engine, tests/db, ...)
benchmarks/   # performance harness + dated results
sdk/          # TypeScript client library
scripts/      # font download, Google Fonts refresh, README banner generation
docs/
├── site/      # Astro docs site (docs.* / og-engine.com), built to docs-dist/
├── adr/       # architecture decision records
├── analysis/  # dated planning + decision artifacts (incl. DECISIONS.md)
└── superpowers/
fonts/        # downloaded .ttf/.woff2, registered at boot
```

---

## 5. Registries — read the code, do not copy the list

Three things in this repo are enumerations that grow. **Do not restate their contents in
prose or docs.** Point at the source instead; a copied list is stale on the next addition,
and silently so, because a list of twelve reads as correct next to a sentence saying twelve.

| Registry | Source of truth |
|---|---|
| Output formats | `FORMATS` / `FORMAT_KEYS` in `src/engine/formats.ts` |
| Templates | `TEMPLATES` / `TEMPLATE_NAMES` in `src/engine/templates/index.ts` |
| Fonts | `CURATED_FONTS` in `src/engine/font-catalog.ts` |

The live answer is always one request away:

```bash
curl -s localhost:3000/health | jq '{formats, templates: (.templates|length), fonts: (.fonts|length)}'
```

### `GET /health`

Response shape (`src/api/health.ts`). The `fonts` and `templates` arrays are **abridged
here** — they are long and they grow; `formats` is shown in full because it is short and
load-bearing:

```json
{
  "status": "ok",
  "fonts": ["Inter", "Roboto", "Open Sans", "…"],
  "formats": ["og", "twitter", "square", "linkedin", "story", "readme"],
  "templates": ["default", "social-card", "…"],
  "version": "0.3.0",
  "build": { "commit": null, "image": null, "machineVersion": null }
}
```

`version` is read from `package.json`. `build.commit` is `GIT_SHA`, baked in at image build
time, so "did my fix ship?" is one curl against production. `image`/`machineVersion` come
from Fly at runtime. All three are build identifiers, not secrets.

---

## 6. Accuracy rules for docs and copy

This file, `README.md` and `docs/site/**` are read by customers and by every agent that
touches the repo. A wrong number in them is a defect, not a typo.

- **Derive counts from source, never from another document.** Copying a figure out of
  `README.md` or a docs page is how a stale count spreads; both have been wrong before.
- **Never quote a latency, throughput or memory figure that is not in `benchmarks/results/`.**
  If you need a number, measure it and cite the results file.
- **Never credit a dependency the repo does not have.** This file credited a text-layout
  library the repo has never imported, for eight months, in its first sentence. Check
  `package.json` before attributing anything to anything.
- **Keep fenced API examples literally true.** A response example either matches what the
  endpoint returns, is explicitly marked abridged, or is deleted.
- Dated artifacts under `docs/analysis/` and `docs/superpowers/` are history. They may be
  wrong about the present and that is fine — do not "fix" them into sounding current, and do
  not cite them as conventions.

---

## 7. Conventions

- **TypeScript throughout.** No new JS files.
- **Validate at the boundary** with Zod schemas in `src/schemas/request.ts`.
- **Webhooks verify signatures** before doing anything. `src/api/webhooks.ts` is the pattern;
  an unverified webhook handler does not merge.
- **Provisioning is idempotent.** Stripe retries webhooks. Anything on the money path must be
  safe to run twice and must converge.
- **Route order matters** in `src/index.ts` — anything that must beat the `serveStatic('*')`
  docs mount has to be registered above it. There are comments there explaining why; keep
  them accurate if you move a route.
- **Auth can be switched off** with `AUTH_ENABLED=false` for local work without a database.
  `ANALYTICS_ENABLED=false` turns off page-view tracking.
- **Secrets come from the environment**, documented in `fly.toml`. Never hard-code one, never
  put one in a test fixture, never paste one into a PR.
- Commit messages follow Conventional Commits (`fix(engine):`, `docs(site):`, `chore(fly):`) —
  release-please consumes them to cut releases and build the changelog.

---

## 8. Release checklist (licence)

Every release ships under [FSL-1.1-Apache-2.0](./LICENSE) and converts to
[Apache-2.0](./LICENSE-APACHE-2.0) two years later. When a release tag is pushed, append a
row to [`LICENSE-HISTORY.md`](./LICENSE-HISTORY.md):

```
| <version> | <release date YYYY-MM-DD> | <release date + 2 years> |
```

Without that row the FSL Change Date is not discoverable and the conversion clause is
legally vague.

**Never modify an already-published release's row.** The Change Date is a legal commitment
tied to the original release date and must not move.
