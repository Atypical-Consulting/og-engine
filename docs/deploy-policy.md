# Production-write register

**Rule: a new production-write path is registered in the same PR that adds it.**
An undocumented write channel is how the next person finds out about it the
wrong way.

This file is the register only — the paths, what each one writes, and how to
walk it back. The policy narrative (tiers, amendments, staleness rules) lives on
the deploy-policy page, which is the canonical document:

- Canonical page: `og-engine-deploy-tiers.html`, folder
  `explainer-og-engine-deploy-tiers-20261215-0755`,
  `sha256 fb4c84be7356a86f2a737bdf57578ffd69164ff83f9cd045e519e4f84d50eb88`.
- **On divergence between this file and that page, the page wins.** Do not copy
  the narrative here; a policy amended twelve times in eight hours gets a second
  copy that goes stale.

## What can write to production without a merge

Four paths. All verified against `.github/workflows/` at the commit that added
this file.

| Path | Trigger | What it writes | Credential | Scope limit | Rollback |
| --- | --- | --- | --- | --- | --- |
| `ci.yml` → `deploy` | Push to `dev` — i.e. every merge | A Fly release of the whole app; stages `ERROR_LOG_TOKEN` and `ADMIN_STATS_TOKEN`; snapshots `og_engine_data` first | `secrets.FLY_API_TOKEN` | `needs: [check, docs]` and `github.ref == 'refs/heads/dev'`; the volume snapshot is a hard gate | Revert on `dev` and merge again — a deploy takes ~15 min |
| `reset-free-quotas.yml` | Cron `5 0 1 * *` + dispatch | `POST /admin/reset-free-quotas` — resets free-tier quotas, purges sessions and magic links | `secrets.ADMIN_CRON_SECRET` (through `env:`) | Status code only; the response body is discarded by curl because this repo is public (ATY-256) | **None.** A purge has no inverse |
| `create-scale-payment-link.yml` | Dispatch, **no inputs** | `POST /admin/payment-links/scale` — creates one Stripe Payment Link against the server-chosen `configuredPriceId('scale')` | `secrets.ADMIN_CRON_SECRET` (through `env:`) | Tier hard-coded in the URL; request carries no price, amount, customer or refund; `permissions: {}`; any warning in the response fails the job | Deactivate the link in the Stripe dashboard |
| `set-scale-payment-link.yml` | Dispatch, one input `url` | `flyctl secrets set STRIPE_PAYMENT_LINK_SCALE` on app `og-engine` — restarts the machine | `secrets.FLY_API_TOKEN` | Secret **name** hard-coded, not an input; URL must match `^https://buy\.stripe\.com/[A-Za-z0-9]+$` and return 200 before flyctl is installed; verifies all three `/upgrade/*` tiers after the restart | `flyctl secrets unset STRIPE_PAYMENT_LINK_SCALE` — **pre-authorised, needs no sign-off from anyone** |

Named and excluded, with the reason:

- `release-please.yml` — writes a release PR on GitHub, not production.
- `reset-free-quotas-watchdog.yml` — reads Actions history and opens a
  `cron-failure` GitHub issue. Writes nothing to the app.
- `container-memory-probe.yml`, `container-render-probe.yml`,
  `dependency-submission.yml` — build and measure in the runner; no production
  credential.
- `read-stripe-refusal.yml`, `read-orphaned-events.yml` — dispatch-only reads of
  the two `ERROR_LOG_TOKEN` admin routes. They carry a production credential but
  issue one `GET` each against a hard-coded route and mutate nothing, so there is
  nothing to walk back. What they *can* do is publish to a world-readable log, so
  their limit is what reaches it: `read-stripe-refusal.yml` prints only
  `/admin/payment-links/` rows with Stripe ids masked, and
  `read-orphaned-events.yml` prints counts and a `reason` histogram built from an
  allowlist of the four `OrphanedStripeEventReason` literals, never a row and
  never a string the row supplied (ATY-256, ATY-515, ATY-541). Both run a
  Stripe-id canary over the composed bytes before either the run log or the step
  summary sees them, and both are asserted in `tests/ci/`.

## Before you dispatch

- **Read the Actions queue first.** The two Scale jobs share the concurrency
  group `og-engine-production-config` with each other and with nothing else —
  `ci.yml` uses `CI-refs/heads/dev`. A `secrets set` restart can still land
  while a `dev` deploy is rolling.
- **A job that parameterises a secret name, a price, or a tier is a new
  decision**, not a reuse of the ATY-411 sign-off. It goes to the COO.
