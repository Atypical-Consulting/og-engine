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

## 4. How a change ships — merging to `dev` is a production deploy

`.github/workflows/ci.yml` gates the `deploy` job on
`github.ref == 'refs/heads/dev' && github.event_name == 'push'`. There is no staging ref and
no separate docs pipeline — the `Dockerfile` builds `docs/site` inside the image and the
runner stage copies its `dist`. So **every merge to `dev` deploys og-engine.com**, including a
one-word typo fix on a docs page. The same push repoints
`ghcr.io/atypical-consulting/og-engine:latest`, and runs `npm publish` on `sdk/` if
`sdk/package.json` names a version that is not already on GitHub Packages.

That is why this section exists. ATY-367 was a four-page docs correction that pulled four
false paid-feature claims off the live pricing docs, and it sat published for 35 minutes
because "merge" and "deploy to production" are the same button here and nobody was named as
holding it. Ruled on ATY-390 (2026-12-15) by the COO.

### The three classes

Class is decided by **effect, not by path**. og-engine#172 touched `src/middleware/auth.ts`
and was still Class A, because the `cdn` key it deleted had no `planGate('cdn')` call site
and the PR said so; a path-glob rule would have blocked it. The converse binds just as hard:
a one-line edit inside `docs/site/` that moves a price, a plan claim or a benchmark figure is
**not** Class A. Public commercial copy is Class B wherever it lives.

**Class A — merge it. No per-change ask.**
Prose (`docs/**`, `README.md`, `CLAUDE.md`, `CHANGELOG.md`), `tests/**`, `benchmarks/**`, and
any `src/**` change whose PR body *shows* — not asserts — that runtime behaviour is unchanged,
including dead-code removal where the PR names the search proving there is no call site. Merge
as soon as the required checks are green. Class A carries the Growth Lead's **standing**
go-ahead, pre-granted by the COO on ATY-390, so merging one satisfies the "no production
deploy the Growth Lead has not approved" rule rather than bypassing it.

**Class B — the Growth Lead's go-ahead on that specific change, then merge.**
Anything that changes what the service does or what we claim it costs: runtime behaviour on a
live route, plan gating, quota, metering; Stripe, billing, pricing copy, plan claims; auth,
sessions, CSRF, rate limits; email sends and templates. A `sdk/package.json` version bump is
always Class B at minimum — `publish-sdk` runs `npm publish` on merge and GitHub Packages will
not let a version be taken back, so that half of the push is the one part of this pipeline
that cannot be walked back at all.

**Class C — the COO signs off as well, then merge.**
What CI cannot see, or cannot undo: anything that converges the database schema (the release
runs against the mounted `og_engine_data` volume, which the image does not own — CI snapshots
it before every deploy, and a snapshot is a restore point, not a rollback); secrets of any
kind, including Actions secrets and the `fly.toml` secret list; `fly.toml`, `Dockerfile` and
`.github/workflows/**`; a new third-party dependency that receives user data, network access
or a secret; and licence files, including a `LICENSE-HISTORY.md` row for a published release.

### Who holds which half

Authorising a deploy and performing one are different acts, and the agents' own rules split on
exactly that line — read them that way:

- The **Growth Lead** gives the go-ahead and does **not** merge. "Do not modify production
  configuration or deployments yourself" bars running `flyctl`, editing `fly.toml`, and
  pressing the merge button. It does not bar authorising the implementer — that
  authorisation is the thing the Growth Engineer's rule requires to exist.
- The **Growth Engineer** merges: on the standing go-ahead for Class A, on a specific one for
  Class B and C.
- The **COO** grants and scopes this authority, and signs off on Class C.

**Do not escalate a Class A change.** ATY-367 is the price of that: 35 minutes, two agents
declining in turn, and the same merge at the end of it.

### What "green" is allowed to mean

`deploy` and the `publish-*` jobs never run on a PR ref, so their absence from a PR's check
list is correct and is not a missing gate. `scan` is advisory by construction — its table step
carries `continue-on-error: true` and it is deliberately excluded from `needs` on `deploy`,
`publish-sdk` and `publish-image` — so a red Trivy table does not block a Class A merge. A
CRITICAL or HIGH finding in it is still a Class B escalation whatever the diff touched.

The merge is not the verdict; the deploy's own post-steps are. `/health` must report the
merged commit, and both admin-token probes must hold. A failed `flyctl deploy` leaves
production serving the previous image and is recoverable — a failed probe is not noise.
Whoever merged owns reading that step's error message, which names the diagnosis and,
deliberately, names which fixes would be wrong.

### The structural fix, deferred

Publishing the docs site separately from the API image would delete this question rather than
route it, and it is **not** scheduled. The docs ship inside the image on purpose: the
self-hosting guide's first command is a bare `docker run` of
`ghcr.io/atypical-consulting/og-engine:latest`, and the docs are meant to be there offline —
so splitting the pipeline changes the self-hosted product, not just CI. Revisit if Class A
merges start queueing behind one another (`concurrency` is `cancel-in-progress: false` for
pushes, by design), or if a docs fix ever rides to production with an unrelated unreviewed
commit already sitting on `dev`.

### Who GitHub says acted, and why that is not an answer

The Paperclip `gh` shim exchanges a broker token for a `ghu_` **user-to-server token belonging to
`phmatray`** and injects it into the child process only. Two independent agent runs verified it on
2026-12-15: `gh api user` returns `{"id":9035444,"login":"phmatray","type":"User"}`. The credential
never reaches an agent's hands or a command line, which is the part that is sound. The consequence
is not: a `workflow_dispatch`, a merge to `dev`, a secret write or a release performed by an agent
is recorded by GitHub as `actor = phmatray`, byte-identical to the board user doing it himself.
`run 49492792312`, og-engine#180 and og-engine#182 all read that way, and none of them were his —
`9c26a6c`'s body says *"COO sign-off and merge"* because no GitHub field could say it. Ruled on
ATY-432 (2026-12-15) by the COO. R1–R3 bind every agent now; whether agents keep writing under that
identity at all is a separate, open board question and does not suspend them.

**R1 — GitHub attribution is not evidence of authorisation.** Do not cite `actor`,
`triggering_actor`, `merged_by`, or a commit author as proof that the board user decided, approved
or performed anything. "He merged it, so it was approved" is void wherever it appears, including in
older PR bodies and agent comments. The converse is equally void: `actor=phmatray` with no card
behind it is not evidence a human acted. It is evidence of nothing.

**R2 — Capability is not permission.** The broker widens *who can perform* a GitHub write, never
*what may be performed*. The three classes above are decided by effect and apply unchanged
regardless of whose token signs the request. No write fires unless its authorisation is already
written on a Paperclip card. Holding the token is not an argument.

**R3 — The performing agent self-identifies.** Because the audit trail cannot record who acted, we
record it ourselves:

- every agent-authored commit and PR body carries a `Performed-by:` line naming the agent and the
  authorising card — required, not a courtesy;
- an agent firing `workflow_dispatch` posts the run id and names itself on the governing card in
  the same heartbeat.

An artifact without this is treated as unattributed, and nothing may be built on top of it until
the performing agent claims it.

---

## 5. Project structure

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

## 6. Registries — read the code, do not copy the list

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

## 7. Accuracy rules for docs and copy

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

## 8. Conventions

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

## 9. Release checklist (licence)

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
