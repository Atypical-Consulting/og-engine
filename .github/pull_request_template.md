## Tier (required — ATY-102 Amendment E)

Tick exactly one. An undeclared PR defaults to the most restrictive tier its
changed-file list touches. A *wrong* declaration is worse than none: declaring a
tier suppresses that default, so a mislabelled PR routes itself (ATY-355 §3,
ATY-470). If you are unsure, tick the higher tier and say so in the reason.

A changed-file set that matches none of the four tiers below is NOT Tier 1 —
Tier 1 is an allowlist, not a default. Route it by property and take Tier 2 as
the floor.

### Tier is assigned by effect, not by path (Amendment M — ATY-470)

Executable files outside `src/` — `scripts/**`, any `*.sh` — are **presumed**
Tier 2. (`benchmarks/**` is not in that presumption: it is settled at Tier 1 in
the table below.) The presumption is rebuttable, and exactly one thing rebuts
it: a PR body that **shows** — not asserts — that the file is inert in the
shipped and build paths, naming the search. The showing must clear all four
call-site surfaces:

1. **`.github/workflows/**`** — no job runs it.
2. **`Dockerfile`** — no `RUN` line invokes it. Note that `COPY scripts/
   ./scripts/` ships *every* file under `scripts/` into the production image:
   shipping is not running, and only running is an effect.
3. **`package.json` and `docs/site/package.json`** — no `scripts` entry reaches
   it.
4. **`src/**`** — nothing imports it.

Clear all four and the change is Tier 1: the deploy it triggers produces a
functionally identical service. Miss one and the presumption stands at the
Tier 2 floor — or higher, if the file touches the money path or deploy
machinery.

"Merging to `dev` deploys an unchanged binary" is the argument **for** Tier 1,
not for Tier 0. It is true of every PR in this queue, so on its own it
classifies nothing.

Pre-classified, as instances of that rule rather than exceptions to it:

| Path | Tier | The effect that fixes it there |
|---|---|---|
| `scripts/download-fonts.ts` | 0 | CI's `check` job runs `bun run fonts:download`, and `Dockerfile:36` is `RUN bun run scripts/download-fonts.ts` |
| `docs/site/scripts/check-benchmark-claims.ts` | 0 | `docs/site/package.json` defines `build` as `astro build && bun run check:claims`, and `docs` is in `needs` for `deploy`, `publish-sdk` and `publish-image` — breaking it blocks every deploy |
| `scripts/merge-duplicate-emails.ts` | 3 | it rewrites account identity |
| `benchmarks/**` | 1 | absent from `ci.yml`, excluded by `.dockerignore`, and `bun run bench` is local-only — **except** a change that moves a figure public copy quotes, which is Tier 2 wherever it lives |

- [ ] **Tier 0 — irreversible, or deploy machinery.** Anything a mistake cannot be
      walked back from, plus the machinery we recover with: `.github/workflows/**`,
      `.github/actions/**`, `CODEOWNERS`, `Dockerfile`, `fly.toml`, any
      `sdk/package.json` `version` bump, and anything that creates a git tag or a
      GitHub Release. **Per-card COO go-ahead required before merge.**
- [ ] **Tier 1 — docs, copy and site.** `docs/**`, `README.md`, `**/*.md`, `**/*.mdx`,
      and non-executable `.github/` files (PR and issue templates). Excludes
      `docs/site/package.json` and `docs/site/bun.lock`. Also reached by an
      executable outside `src/` that clears the four-surface showing above.
      **Growth Engineer merges under the standing authorization; no card.**
- [ ] **Tier 2 — `src/` away from the money path.** Production code touching no
      `src/db/`, no `src/api/webhooks.ts`, `src/middleware/auth.ts` or
      `src/api/admin.ts`, and no plan/price/quota table. Root `package.json` and
      `bun.lock` bumps land here. **Not granted as of 2026-12-15 — merge goes to
      the COO, batched by window.** A Growth Lead go-ahead (CLAUDE.md §4 Class B)
      is necessary here but **not sufficient** while Tier 2 standing authority is
      ungranted.
- [ ] **Tier 3 — money path, breaking change, or schema.** Entitlement, billing,
      quota, auth, webhooks, signup, pricing, or any `!:` breaking change.
      **Per-card COO go-ahead, every time. No batching.**

**Reason (one line):**

<!-- one line, here -->

Bot-authored PRs (Renovate, Dependabot, release-please) are classified by ATY-102
**Amendment G**, not by this checkbox: root `package.json` / `bun.lock` → Tier 2;
`docs/site/` dependency files → Tier 2; an action version bump under
`.github/workflows/**` → Tier 0; release-please release PRs → Tier 0, because
merging one tags `vX.Y.Z` and cuts a public GitHub Release.

### Relation to CLAUDE.md §4

These tiers are the **single** merge-authority taxonomy for this repository
(Amendment M, ATY-470). CLAUDE.md §4's Class A/B/C never grant a merge on their
own — they supply the by-effect test that picks the tier. The mapping:

| CLAUDE.md §4 class | Tier | Who merges |
|---|---|---|
| Class A | Tier 1 | Growth Engineer, standing authorization, no card |
| Class B | Tier 2, or Tier 3 on the money path | Tier 2 → COO, batched by window; Tier 3 → COO per card |
| Class C | Tier 0 | COO per card |

## Workflow triggers (required if this PR touches `.github/workflows/**`)

- `on:` triggers added or changed by this PR:
  <!-- paste the `on:` block of every workflow file in the diff -->
- [ ] No `push:` trigger scoped to this PR's own branch. A workflow runs its own
      triggers the moment the branch is pushed, so a branch-scoped `push:` means
      the workflow executes before any review or Tier 0 card exists. Use
      `workflow_dispatch:` and run it by hand.
- [ ] If this workflow reads a secret, state which, and what it prints. Actions
      logs on this repository are world-readable with no account.

## Go-ahead card (required for Tier 0, Tier 2 and Tier 3)

When this PR needs a per-card go-ahead, create the `request_confirmation` with:

- `addresseeAgentId` set to the Chief Operating Officer
  (`c75b915e-d657-415c-933a-05af3a164568`), never left `null`
- `resolverPolicy` at minimum `not_creator` — never `anyone`, which resolves to
  `board_or_agents` and lets any agent approve its own tier's gate
- `continuationPolicy: wake_assignee`, and then **link the card in a comment
  that @-mentions the COO**: the continuation wakes the assignee, not the decider

## What and why

<!-- What changed, and why. Link the card. -->
