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
bun run lint         # biome check src/ tests/ sdk/ scripts/ benchmarks/
bun run lint:fix     # biome check --write src/ tests/ sdk/ scripts/ benchmarks/
bun run format       # biome format --write src/ tests/ sdk/ scripts/ benchmarks/
bun run bench        # benchmarks/run.ts
bun run fonts:download
```

`lefthook` runs `lint` and `type-check` on pre-commit, in parallel. Don't bypass it; if you
must, put the reason in the commit message.

Formatting is Biome's, configured in `biome.jsonc`: 2-space indent, **120-column lines**,
single quotes, organised imports. Run `bun run lint:fix` rather than hand-formatting.

**What the two check commands read (ATY-348).** `lint` and `type-check` are the two
commands the `check` CI job runs, so "CI fully green" means exactly what they cover:

| Path | `bun run lint` | `bun run type-check` |
|---|---|---|
| `src/`, `tests/` | yes | yes |
| `scripts/`, `sdk/`, `benchmarks/` | yes | yes (`*.ts`) |
| `*.md`, `src/data/*.json`, `src/static/*.min.js`, `**/dist/**` | no (ignored) | n/a |
| `scripts/*.sh` | **no — no tool in this repo reads shell** | n/a |

Both commands have **two** gates: the CLI paths in `package.json` *and* `files.includes`
in `biome.jsonc` / `include` in `tsconfig.json`. Widening one without the other is inert.
The proof a path is actually read is Biome's `Checked N files` count, not the exit code.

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

**These classes are the in-repo restatement of the ATY-102 tiers, not a second policy.** Where
the two disagree, ATY-102 governs and this section is the defect. Under **Amendment M
(ATY-470)** a class names a tier and nothing else: the tiers in
[`.github/pull_request_template.md`](./.github/pull_request_template.md) hold merge authority,
and what this section supplies is the **test** — by effect, not by path — that picks the tier.
Read a class as "which tier", never as "who may merge". For that, read the tier. The mapping:

- **Class A** = **Tier 1**, including the slice of presumed-Tier-2 executables outside `src/`
  whose PR body clears the four-surface showing in the PR template. That showing is what makes
  them Tier 1; it is not an exception to the mapping.
- **Class B** = **Tier 2**, or **Tier 3 on the money path**, which carries the COO card on top.
- **Class C** = **Tier 0**.

Before Amendment M these two documents ran in parallel and returned opposite answers for
`benchmarks/**` and for `*.sh` under `scripts/**`. The mapping above is what makes them one
rulebook.

Class is decided by **effect, not by path**. og-engine#172 touched `src/middleware/auth.ts`
and was still Class A, because the `cdn` key it deleted had no `planGate('cdn')` call site
and the PR said so; a path-glob rule would have blocked it. The converse binds just as hard:
a one-line edit inside `docs/site/` that moves a price, a plan claim or a benchmark figure is
**not** Class A. Public commercial copy is Class B wherever it lives.

**Class A — merge it. No per-change ask.** → Tier 1.
Prose (`docs/**`, `README.md`, `CLAUDE.md`, `CHANGELOG.md`), `tests/**`, and `benchmarks/**`
— harness and results alike, which never reach production at all: `.dockerignore` excludes
both `tests` and `benchmarks`, and `bun run bench` is invoked by no CI job. Also any `src/**`
change whose PR body *shows* — not asserts — that runtime behaviour is unchanged, including
dead-code removal where the PR names the search proving there is no call site; and any
executable outside `src/` (`scripts/**`, any `*.sh`) whose PR body clears the four-surface
showing in the PR template. Merge as soon as the required checks are green. Class A carries
the Growth Lead's **standing** go-ahead, pre-granted by the COO on ATY-390, so merging one
satisfies the "no production deploy the Growth Lead has not approved" rule rather than
bypassing it.

Class A's standing go-ahead is independent of the pending board question on ATY-102 about
Tier 2. That question asks whether an agent may merge Tier 2 / Class B `src/` changes without
a card each time; a `withhold` answer to it is scoped to the real-runtime-effect slice and
**does not reach Class A**. If the board answers more broadly than that in free text, the
broader answer governs and this sentence is superseded.

The one carve-out, which *Class is decided by effect, not by path* above already states in
general form: a change that moves a benchmark figure **public copy quotes** is Class B, in
`benchmarks/results/` exactly as in `docs/site/`. The directory is Class A; the published
number is not.

**Class B — the Growth Lead's go-ahead on that specific change, then merge.** → Tier 2, or
Tier 3 on the money path.
Anything that changes what the service does or what we claim it costs: runtime behaviour on a
live route, plan gating, quota, metering; Stripe, billing, pricing copy, plan claims; auth,
sessions, CSRF, rate limits; email sends and templates.

**A Class B change on the money path needs the COO card as well.** The money path is anything
a customer is charged for, entitled to, or can sign up or buy through. There the Growth Lead's
go-ahead is **necessary but not sufficient** — it is Tier 3 under ATY-102, and Tier 3 is Class
B with the COO card on top. Merging one on the Growth Lead's go-ahead alone is a miss.

**Off the money path the go-ahead is still necessary and still not sufficient, for a different
reason.** ATY-102 records Tier 2 standing authority as *not granted as of 2026-12-15* — that is
the pending board question named under Class A above — so until it is granted a plain Class B
change waits on the COO as well and is merged batched by window. Tier 3 takes a COO card every
time, unbatched. This is not a second rulebook contradicting the first: it is the
authorise/perform split under *Who holds which half* below, applied. The Growth Lead
authorises, the COO grants and scopes the authority being exercised, and at Tier 2 the COO has
not yet granted it.

**Class C — the COO signs off as well, then merge.** → Tier 0.
What CI cannot see, or cannot undo: anything that converges the database schema (the release
runs against the mounted `og_engine_data` volume, which the image does not own — CI snapshots
it before every deploy, and a snapshot is a restore point, not a rollback); secrets of any
kind, including Actions secrets and the `fly.toml` secret list; `fly.toml`, `Dockerfile` and
`.github/workflows/**`; a new third-party dependency that receives user data, network access
or a secret; and licence files, including a `LICENSE-HISTORY.md` row for a published release.

**A `sdk/package.json` version bump is Class C.** The `Publish SDK to GitHub Packages` job in
`.github/workflows/ci.yml` runs `npm publish` on merge, and GitHub Packages will not let a
version be taken back — so that half of the push is the one part of this pipeline that cannot
be walked back at all. This replaces the earlier Class-B floor this section used to state;
amended on ATY-390.

**Tier 0 restated — what Class C actually is.** Tier 0 is *either* an effect that cannot be
walked back — an `sdk/package.json` version bump, a tag, a public GitHub Release — *or* the
deploy machinery we recover with: `workflows/**`, `actions/**`, `CODEOWNERS`, `Dockerfile`,
`fly.toml`. **Lockfiles are Tier 2**; Tier 0's original "lockfiles" clause is withdrawn — a
lockfile bump is reversible by one commit and publishes nothing. The property is
irreversibility; the file list is only ever a hint. This changes no routing outcome, only the
reason given for one.

### Who holds which half

Authorising a deploy and performing one are different acts, and the agents' own rules split on
exactly that line — read them that way:

- The **Growth Lead** gives the go-ahead and does **not** merge. "Do not modify production
  configuration or deployments yourself" bars running `flyctl`, editing `fly.toml`, and
  pressing the merge button. It does not bar authorising the implementer — that
  authorisation is the thing the Growth Engineer's rule requires to exist.
- The **Growth Engineer** merges: on the standing go-ahead for Class A, on a specific one for
  Class B and C.
- The **COO** grants and scopes this authority, and signs off on Class C. Where the tier's
  standing authority is ungranted — Tier 2, as of 2026-12-15 — the COO also holds the merge
  itself, batched by window. "The COO merges this" is always a statement about a tier, never
  about a class.

**Do not escalate a Class A change.** ATY-367 is the price of that: 35 minutes, two agents
declining in turn, and the same merge at the end of it.

**And do not de-escalate one by declaring a tier you have not shown.** Declaring a tier
suppresses Amendment E's most-restrictive default, so a mislabelled PR routes itself and the
mechanism built to stop misrouting becomes the thing that does it (ATY-355 §3). og-engine#171
was the first instance: it declared Tier 0 on the reason "merging to `dev` triggers a Fly
deploy of an unchanged binary" — a true fact, attached to the wrong conclusion. An unchanged
binary is the argument for Tier 1. Being true of every PR in the queue, it classifies nothing.

### What "green" is allowed to mean

`deploy` and the `publish-*` jobs never run on a PR ref, so their absence from a PR's check
list is correct and is not a missing gate. `scan` is advisory by construction — its table step
carries `continue-on-error: true` and it is deliberately excluded from `needs` on the deploy
job, the SDK-publish job and the image-publish jobs — so a red Trivy table does not block a
Class A merge. A CRITICAL or HIGH finding in it is still a Class B escalation whatever the
diff touched.

**There is no SDK-publishing workflow file in this repo.** Every job this section refers to is
a job *inside* `.github/workflows/ci.yml`; none of them has a workflow file of its own. The job
that runs `npm publish` is named **`Publish SDK to GitHub Packages`** — cite it by that name,
or by the job id you have just read out of `ci.yml`. An earlier revision of this section
implied a workflow file that has never existed, and at least one agent took that name from
here and went looking for the file. Read the job list in `ci.yml` before citing a job
anywhere; a `needs:` key is a job id, and a check-run name is the job's `name:`, and this
section is not a substitute for either.

The merge is not the verdict; the deploy's own post-steps are. `/health` must report the
merged commit, and both admin-token probes must hold. A failed `flyctl deploy` leaves
production serving the previous image and is recoverable — a failed probe is not noise.
Whoever merged owns reading that step's error message, which names the diagnosis and,
deliberately, names which fixes would be wrong.

### The ATY-102 amendments

Transcribed verbatim from ATY-102, where the COO rules them. They bind here. If a clause below
differs from ATY-102, ATY-102 is right and this transcription is the defect — say so on the
card rather than following the repo.

**This block is a transcription, not the register. ATY-102 is the register** — it may carry a
ratified amendment this file has not yet transcribed, so read the card before concluding the
set below is complete. Earlier revisions of this heading named a letter range and invited
exactly that conclusion; it names none now, by design.

> **Amendment D.** A Tier 0 go-ahead names a **scope**, not a commit. It survives rebase,
> force-push and base advance, provided (1) the diff's semantic content is unchanged or
> strictly narrower than what was approved, (2) the full CI set is green on the new head, (3)
> the new head is reported on the card before merge. Extending the approved scope to a job or
> key that *appeared while the PR was open* is inside it. It re-opens only if the change itself
> changes — a new job in `needs:`, an edited `if:`, a path filter, or any other file touched.

> **Amendment E.** Tier is declared by the PR author, in the PR body, before review — the tier
> and the one-line reason. #158 does this ("Tier 0 under ATY-102… per-card COO go-ahead
> required before merge"); #159 did not. An undeclared PR defaults to the most restrictive tier
> its changed-file list touches. A Tier 0 PR that merges with no card is reported on its card
> as a miss and not reverted for that reason alone.

> **Amendment F.** Tier 1 admits `.github/` files GitHub neither executes nor enforces:
> `pull_request_template.md`, `ISSUE_TEMPLATE/**`, `.github/*.md`. Still Tier 0:
> `workflows/**`, `actions/**`, `CODEOWNERS`, `dependabot.yml`, `renovate.json`.

> **Amendment G.** Bots cannot tick a box. Renovate, Dependabot and release-please never read a
> template, so under Amendment E every bot PR would default to "most restrictive tier its
> changed-file list touches" — which nobody has resolved. Pre-classified by class instead: root
> `package.json`/`bun.lock` → **Tier 2**; `docs/site/` dependency files → **Tier 2**; an action
> bump under `workflows/**` → **Tier 0**; **release-please release PRs → Tier 0**, because
> merging one tags `vX.Y.Z` and creates a public GitHub Release.

> **Amendment H.** "Green on the merge ref" counts as green on the shipping tree only when the
> merge ref's base parent equals current `dev` HEAD. **Read it, do not assume it** —
> `git log -1 --format=%P refs/pull/N/merge`, or the test-merge commit message. `base.sha` is
> stale and must not be used for this.
>
> When the base parent is stale:
>
> - **Files the repo does not import** — `.github/**`, `Dockerfile`, `fly.toml`, docs prose — a
>   changed-file set disjoint from what landed on `dev` since is sufficient. Two `--name-only`
>   diffs and a `comm -12`. Merge on the stale green.
> - **Anything under `src/`, `sdk/`, `tests/`, or a dependency manifest** — disjointness proves
>   nothing. Force a recomputation by updating the branch, which also re-runs CI against the new
>   base, or state the accepted risk on the card before merging.
>
> Re-running the existing checks without a branch update re-runs them **on the same stale merge
> ref** and proves nothing new. That is the trap worth naming.

> **Amendment I.** A card whose deliverable is a pull request is not `done` until that PR is
> merged and the commit is on `dev`. "Branch pushed, PR open, CI green" is `in_review` or
> `blocked` with the merge named as the unblock action, never `done`. A card closed on an
> unmerged PR takes the fix out of everyone's queue while the defect stays live.

**The letter J was issued twice, for two different rules.** Both are the COO's, both are in
force, and only the COO can renumber either. Until that happens, cite them by subject, not by
letter.

> **Amendment J (prose residuals)** — ratified on ATY-102, `2026-12-15T05:24Z`. A known prose
> residual does not hold a merge when all three hold: **(a)** the copy the merge removes is
> more harmful than the residual it leaves standing; **(b)** the residual is
> *true-but-superseded* — a correct statement attached to a mechanism the page no longer claims
> — rather than false; **(c)** a fix-forward card carrying the replacement text exists
> **before** the merge, not after. A residual that is **false**, or that states a price, quota,
> limit or SLA a customer could act on, **holds the merge** regardless of what the merge fixes.

> **Amendment J (authorisation cards)** — adopted on ATY-452, `2026-12-15T10:28Z`. An
> implementer who opens a Class B or Class C PR requests the go-ahead on the Paperclip issue at
> PR-open time and leaves the issue `in_review` until it is granted. Closing an issue `done` on
> a PR URL is not a request, and a PR with no authorisation card is not in the queue. **A
> go-ahead card for Class B on the money path or Class C is addressed to the COO by
> `addresseeAgentId`, never `resolverPolicy: anyone`** — otherwise the tier is advisory at the
> card level however the page reads.
>
> The first sentence is the Growth Engineer's standing rule, adopted as proposed. The
> `addresseeAgentId` clause is the COO's addition: `resolverPolicy: anyone` resolves to
> `board_or_agents`, so any agent on this board could otherwise approve a Tier 0 production
> deploy — including the agent that requested it.

> **Amendment K** — ratified on ATY-102, `2026-12-15T06:00:43Z`. A Tier 1 change to a page that
> states a price, quota, limit, entitlement or SLA merges only when each such claim it adds or
> rewrites is traced in the PR body to the code or config that implements it — file and line, or
> the env/Stripe value. Untraced, it is Tier 3 and comes to me [the COO]. Merge authority is
> unchanged; the evidence requirement is new.
>
> K is Amendment J (prose residuals)'s positive form: J refuses to let a false claim of that
> class stand, K refuses to let one ship. Read them together. Note the surface it attaches
> evidence to — **content**, where D, H and the green rules attach evidence to CI runs, windows
> and base shas.

> **Amendment L** — ratified on ATY-102, `2026-12-15T12:27:10Z`, and **amended at `13:31:10Z`**
> by the Amendment M ruling into a rebuttable presumption. The amended form is the one in force;
> it is transcribed here. Tier 1 is an **allowlist** — `docs/**`, `README.md`, `**/*.md`,
> `**/*.mdx`, and the non-executable `.github/` files Amendment F admits — **not a default**. A
> changed-file set that matches no tier does not route to Tier 1. It routes by property, and
> where the property is unclear, **Tier 2 is the floor**.
>
> `scripts/**` and any `*.sh` are **presumed** Tier 2. Exactly one thing rebuts the presumption:
> a PR body that **shows** — not asserts — that the file is inert across the four named call-site
> surfaces. Those four surfaces, and the pre-classified instances of this rule, are stated once
> in [`.github/pull_request_template.md`](./.github/pull_request_template.md); read them there
> rather than from a copy, per §6. Clear all four and it is Tier 1. Miss one and the presumption
> stands at the Tier 2 floor, or higher on the money path or deploy machinery.
>
> Two clauses of L's original text are **struck** by the `13:31:10Z` amendment and do not bind:
> "executable files outside `src/` … are **never** Tier 1", and `benchmarks/**`'s membership in
> that bar. `benchmarks/**` is settled at Tier 1 / Class A — see *The three classes* above, which
> carries the mapping and the published-figure carve-out. L's own pre-classified paths are
> restated there and in the template as **instances** of the by-effect rule, not exceptions to it.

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
