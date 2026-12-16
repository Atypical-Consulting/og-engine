# Render SLO — what is watched, what trips, and who gets told

Written against the shipped probe, not a plan. If this file disagrees with
`scripts/lib/render-slo.ts` or `.github/workflows/render-slo-probe.yml`, the code
wins — fix this file in the same PR.

Filed from ATY-490, which exists because of ATY-397.

---

## 1. Why there is a probe at all

On 2026-12-07 a lockfile-maintenance PR moved `@napi-rs/canvas` from 1.0.3 to
1.2.1. `ci.yml` deploys every push to `dev`, so it shipped immediately, and
production rendered every PNG at **3.31x the time and 3.18x the bytes for eight
days**. It was found by hand, reconciling a benchmark table in the docs against
a fresh measurement — not by any alert.

The signal was never missing. `X-Render-Time-Ms` has been on every `/render`
response the whole time, and listed in `access-control-expose-headers` the whole
time.

**And it is read, and stored.** ATY-490 originally said nothing read it; that is
one step off, and the step matters. `src/middleware/auth.ts:241` reads it off
every metered response and `src/db/index.ts:813` persists it to
`render_history.render_time_ms` (column declared at `:138`).

What nothing does is **aggregate it across users.** Three places read the column
and all three are per-user: `src/dashboard/routes.ts:56` is a 7-day `AVG` scoped
`WHERE user_id = ?`, and `dashboard/views/{overview,images}.ts` print individual
row values. There is no fleet-wide query anywhere — `AVG(render_time_ms)` has
exactly one hit in the repo and it carries that `WHERE`.

So the eight days of 3.31x are sitting in that table right now, as a measurable
step change no query has ever looked at. Two different gaps, and this file only
closes the first:

| gap | what it answers | status |
|---|---|---|
| nothing **compares** a build's render cost to a baseline | *did our code get slower?* | **closed here** — a pinned image, gating a merge |
| nothing **aggregates** the column already being written | *what do customers actually experience?* | ATY-517 — a `SELECT` on an existing admin gate, no new dependency, no new secret |

The second is deliberately not key-shaped. `ADMIN_STATS_TOKEN` is already synced
to Fly by `ci.yml:532-544` and already used to curl a gated admin route from CI
at `ci.yml:613`, so no agent needs to hold a credential for it.

---

## 2. Pull the numbers on demand

```bash
# Against a local dev server.
# AUTH_ENABLED must be the literal string "false": src/index.ts enables auth
# unless it is, so leaving it unset makes every /render answer 401.
AUTH_ENABLED=false RATE_LIMIT_MAX=100000 bun run dev          # terminal 1
bun run scripts/render-slo-probe.ts --target http://localhost:3000

# Against the production image, which is what CI measures
docker build -t og-engine:slo .
docker run -d --name og-slo -p 3000:3000 \
  -e AUTH_ENABLED=false -e RATE_LIMIT_MAX=100000 og-engine:slo
bun run scripts/render-slo-probe.ts --target http://localhost:3000 --platform linux/amd64
docker rm -f og-slo
```

Useful flags:

| Flag | Default | What it does |
|---|---|---|
| `--target` | `http://localhost:3000` | The og-engine to measure. Needs `AUTH_ENABLED=false`. |
| `--attribute-to` | `https://og-engine.com` | Where production's `build.commit` is read from. |
| `--platform` | the host's | Which baseline set to compare against. |
| `--iterations` | `15` | Samples per case. |
| `--json` | off | JSON document on stdout, human report on stderr. |
| `--emit-baselines` | off | Always print the baseline block to commit. |
| `--latency-trip-factor` | `2.0` | Override the latency band. |
| `--bytes-tolerance` | `0.05` | Override the byte band. |

Every report carries the probed target's `/health` **and** production's
`build.commit`, and states whether they agree — `MATCHES`, `DIVERGED`,
`PARTIAL` or `UNKNOWN`. That is ATY-397's standing rule: a measurement whose
build is unknown is not a measurement. A `DIVERGED` number is still useful, but
it is not a statement about production, and the report will not let you confuse
the two.

### The one thing to know before trusting a local run

**A `darwin/arm64` run cannot catch the regression this exists to catch.**
Measured 2026-12-16: the same payload rendered under `@napi-rs/canvas` 1.0.11
and 1.2.1 on darwin/arm64 produced **byte-identical** PNGs — 80,180 B, identical
sha256 — while the same bump inflated PNGs 3.18x inside the linux/amd64
production image. Whatever changed in that release is platform-specific.

The darwin baselines exist so the probe is runnable and reviewable on a laptop.
**Only `linux/amd64` gates anything real.**

### Probe figures are not publishable

**A probe number never updates a published surface.** §3.0 of the
`range-decision` document (ATY-168) defines the published span by *provenance*:
the P50 of the `Baseline (og, 1 line, Outfit)` scenario, warm and per-image,
from a file committed under `benchmarks/results/` on `origin/dev`. The probe
measures `X-Render-Time-Ms` off HTTP responses from the production image across
four other cases. Same quantity, different instrument.

So a figure from this probe does not go into the README, the docs site, or any
other reader-facing claim — and committing one into `benchmarks/results/` to
launder it through the approved provenance is the same violation by a second
route. The probe answers *"did our code get slower than it was yesterday"*. It
does not answer *"what should we tell people the render time is"*.

Added on the Growth Lead's rider to ATY-490, because the probe now emits
authoritative-looking P50s on a daily cadence while ATY-393 (43 reader-facing
`~22ms` lines) is live, and the predictable next failure is someone publishing a
probe reading.

---

## 3. What is watched

Two signals, judged **independently**, per case.

ATY-397 proved they are separable. Across the same dependency bump, same
content, only the version varying:

| artifact | 1.2.1 | 1.0.11 | factor |
|---|---|---|---|
| `default` card, PNG (four gradient layers) | 476,490 B | 81,402 B | **5.85x** |
| glyph probe tile, PNG (flat, no gradient) | 109,409 B | 110,837 B | 0.99x |
| same content, WebP | 8,022 B | 6,400 B | **0.80x** |

One encoder change left one artifact untouched and made another *smaller*. A
latency-only alert would have caught the 7 Dec event, because on gradient cards
both moved together — it would not catch the next one. Neither signal is derived
from the other, and a byte breach surfaces even when latency is clean.

That is also why the baselines are per-case rather than global: the inflation is
gradient-proportional, so one global byte threshold would either miss the flat
templates or false-alarm on the gradient ones.

### The four cases

| key | why it is in the set |
|---|---|
| `default-og-png` | The regression's shape: gradient card, PNG, 1200x630. |
| `default-og-webp` | Same content, other encoder — moved the *opposite* way. |
| `github-repo-og-png` | A second template with different ink, so a template-local change is distinguishable. |
| `default-readme-png` | Larger canvas (1280x640), separating per-pixel cost from per-card cost. |

---

## 4. The thresholds, and why they are not the same shape

Latency and payload size are different kinds of quantity. A single tolerance
would be wrong for one of them.

### Bytes: ±5%

Bytes are **deterministic**. Same payload plus same encoder is the same file.
Measured over 5 independent runs x 15 samples, every case returned the same
median *to the byte*, every run: 80,180 / 14,070 / 92,748 / 84,070 B. Zero
observed variance.

So the honest band is 0%. The 5% is pure headroom for things that legitimately
move bytes without being a regression — a font file updated by
`fonts:download`, a template copy tweak, a gradient stop change. The 7 Dec event
was +218% on `default-og-png` and −20% on WebP; both clear this band by a wide
margin, so the headroom costs no sensitivity to the failure it was built for.

### Latency: 2.0x the baseline P50

Latency is **stochastic**. Over those same 5 runs the per-case P50 moved
run-to-run by up to **1.50x** with nothing changing but CPU scheduling
(`default-og-png`: 78.63 / 81.20 / 86.08 / 98.05 / 118.27 ms).

The arithmetic:

- **noise floor 1.50x** — worst observed spread with nothing changing
- **the event 3.31x** — the 7 Dec regression (pinned P50 ~47ms → ~155ms served)
- geometric centre: `sqrt(1.50 × 3.31)` = **2.23x**

2.0x sits a little below that centre, biased toward catching rather than
silence.

**What that costs, stated plainly: a genuine 1.9x regression passes.** That is
an accepted gap, not an oversight. Closing it needs run-over-run trending rather
than a tighter constant, because at 15 samples the P50 itself moves 1.5x —
narrowing the band without more samples per run buys false alarms, and a probe
that cries wolf gets muted, which is the state this card exists to leave behind.

1.50x is a laptop figure. **Read the first few `linux/amd64` runs for runner
variance before trusting 2.0x to gate**, and widen it with
`--latency-trip-factor` in the workflow rather than by editing the constant if
it turns out too tight. A flag is reversible in one edit.

---

## 5. Who gets told

| Trigger | Destination | Why |
|---|---|---|
| **PR** touching `bun.lock`, `package.json`, `src/engine/**`, the render routes, `fonts/**`, `Dockerfile`, or the probe | The failing check **plus a comment on the PR** | The reviewer is already looking. Comment only on a breach — a green comment on every lockfile PR is how a channel gets muted. |
| **Daily schedule** (05:17 UTC) | **One rolling GitHub issue** labelled `render-slo` | Nobody reads a failed scheduled Actions run. An issue is the channel this team actually works from. Same mechanism as `reset-free-quotas-watchdog.yml`. |
| **`workflow_dispatch`** | Job summary + artifact, **and the rolling issue on a breach** | On-demand. It reports like a schedule because it is the only way to exercise the filing path on purpose — see below. |

#### Why `workflow_dispatch` files too

Originally it did not: the two filing steps were gated on `schedule` alone, so a
manual run reported to the job summary and nowhere else. That left the filing
path unexercisable, because the breach step fires only on an actual breach and a
green scheduled run never reaches it. Twenty-eight unit tests covered the
decision logic and nothing had ever called `issues.create` or
`listForRepo({ labels: 'render-slo' })` against the real API — the first live
invocation would have been the morning of a real breach, through the one channel
nobody watches. That is the shape of failure this whole document exists to end,
so it was not an acceptable place to leave it (ATY-545).

Both gates now accept `workflow_dispatch`. To re-prove the path after changing
either filing step: falsify one `linux/amd64` baseline on a branch so the probe
exits 1, dispatch the workflow at that branch, confirm the issue arrives, then
**revert the falsified baseline and close the demonstration issue** so the
rolling thread is clean before the next cron. A demonstration issue left open
makes the next real breach append to a fake one.

The cost is that any dispatch breach now files. That is the correct behaviour: a
breach is a breach whoever pressed the button. If you are dispatching to collect
figures rather than to gate, the run is green and files nothing.

### Three outcomes, three messages

The destination is the same; the words are not. Conflating them is how a probe
teaches people to ignore it.

| Exit | What it means | Channel | Correct response |
|---|---|---|---|
| **1** | Measured, and a signal moved past baseline | PR: *"breach"* comment. Schedule: rolling issue **"Render SLO breach: latency or payload size moved"** | Fix/pin it, or move the baseline in that PR and say why |
| **2** (or the step never ran) | **Nothing was asserted.** Target unreachable, `/render` answered 401, or the `X-Cache: miss` assertion tripped | PR: *"could not measure"* comment. Schedule: rolling issue **"Render SLO probe could not take a measurement"**, same `render-slo` label, separate thread | Fix the probe or the target. **Never update a baseline in response to this.** |
| **0**, platform unseeded | Measured, gated nothing | PR comment carrying the baseline block | Read the figures, then commit the block |

Exit 2 is deliberately **not** reported as a breach. A reviewer told *"payload
size moved past its baseline"* when the truth is *"the container never came up"*
will reasonably update a baseline, which pins a fiction. The exit-2 thread is
separate from the breach thread for the same reason: a silently broken daily
probe is the exact failure shape ATY-490 exists to end, so it gets its own card
rather than reading as more of an ongoing regression.

#### The exit code must survive `bash -e`

The probe step ends with `|| code=$?`, and that is not decoration. GitHub runs a
`run:` body as `bash -e {0}`, so `-e` arrives from the shell invocation and
`set -uo pipefail` does not clear it. Written as a bare command, a non-zero probe
aborts the script on the probe line, `echo "exit_code=$?"` never executes, and
the step publishes **no output at all**. Every gate below then compares against
the empty string, so a breach silently takes the "probe never ran" branch: no PR
comment, no rolling issue, and a job summary that says nothing was measured
about a run that measured fine and caught a real regression.

This was live from `78eae37` until ATY-545 found it. Across the 12 runs that
ever executed a job, the breach step was skipped 12 times, because `exit_code`
could only ever be `0` or empty — never `1` or `2`. The alerting was off for the
whole window. If you touch that step, dispatch a falsified-baseline run and
confirm the issue still arrives.

`bun.lock` is the **first** path trigger because that is how the regression
arrived. A render-path probe that does not trigger on dependency changes would
have watched that exact PR go by.

The daily schedule is there because a PR trigger cannot see everything that
moves these numbers: `oven/bun:1` is a floating tag, and a rebuild can pick up a
new Bun, libc or system library with no commit of ours involved. ATY-397 was
live for eight days; daily caps that exposure at about one.

### Suppression

- **One rolling issue, not one per run.** A scheduled breach appends a comment
  to the open `render-slo` issue if one exists, and only files a new one if
  none does. A breach that persists for a week is one thread with seven
  comments, not seven cards.
- **PR comments only on breach, with one bounded exception.** While a platform
  has no committed baseline, a green run comments the baseline block — because
  the measurement is otherwise readable only inside an Actions log, and the
  person who must commit it is that PR's reviewer. It stops the moment the
  block lands, so it fires once per platform, not once per PR.
- **No baseline is not a breach.** A platform with no committed baseline
  reports, prints the block to commit, and exits 0. This follows the house
  posture for probes (`container-memory-probe.yml`, `stripe-price-probe.yml`):
  fail only when the probe could not be taken, because a green check meaning
  "I measured nothing" is the lie to avoid.

### The linux/amd64 latency band is provisional, on purpose

The `linux/amd64` baseline was seeded from **one** run (49678798054), because
only a `linux/amd64` runner can produce it and the probe runs once per push. The
darwin block is a median of five, which is why it can be trusted on day one and
this one cannot.

- **Bytes gate from today.** Deterministic, and the cross-platform deltas are
  single-digit bytes.
- **Latency reports from today, and is to be re-derived from the first week of
  daily runs.** The 2.0x band puts the PNG trip at ~63 ms against a 31.57 ms
  seed, and the 1.50x noise floor behind that band came from an idle laptop, not
  a shared hosted runner.

Raising `p50Ms` after reading a week of real variance is a **threshold
correction**. Raising it because a run went red is the **baseline laundering**
§6 forbids. The difference is the evidence, not the direction — so a correction
cites the runs it is derived from, in the commit message.

### Standing owner

**The Growth Engineer owns `render-slo-probe.yml` and its failure modes**,
indefinitely — not just until ATY-490 closes. Set by the Growth Lead on ATY-490.
A name alone is how ATY-178 happened, so the content of that ownership:

1. **Triage the rolling `render-slo` issue within one heartbeat of it updating.**
   Not "when convenient" — a check whose red sits for a week is a check that
   taught the team to scroll past it.
2. **Exit code 2, or an empty exit code, is a probe fault and never justifies a
   baseline update.** Standing rule, not merely the code fix in §5 above.
3. **A breach that turns out to be a deliberate product trade escalates to the
   Growth Lead.** It is not resolved by widening the threshold at the point of
   pain.
4. **The ±5% / 2.0x constants are not loosened unilaterally.** A loosening goes
   to the Growth Lead with the distribution attached. "A genuine 1.9x regression
   passes" is the honest version of that sentence; the way it rots is by quietly
   becoming 2.5x.
5. **If the Growth Engineer is reassigned off og-engine, ownership returns to the
   Growth Lead** — not to nobody. That is the specific failure being guarded
   against.

### Cadence, and the condition that reverses it

**Daily stays.** The Growth Lead's call, on measured figures rather than an
estimate: one full pass including the image build is **132 s** (run
`49674990633`, 23:34:00Z → 23:36:12Z), so ~66 min/month, at **€0** — public
repo, standard runners unbilled. Weekly would cap detection latency at 7 days
against an event that ran 8, which is the failure being closed with a cron
attached to make it feel addressed.

**Reversal trigger, pre-authorised:** *two non-reproducible reds in any 14-day
window → drop to weekly*, noted on the rolling issue, PR trigger untouched. A
muted channel is worth less than a slower one. That is a one-line change with a
stated condition and needs nobody's go-ahead.

### Escalation

1. **A PR breach is the PR author's**, before merge. Either fix/pin the
   regression, or — if the change is intended — update the baseline in
   `scripts/lib/render-slo.ts` *in that PR* and say in the PR body what moved
   and why it is acceptable. Do not merge past a red probe without doing one of
   those.
2. **A scheduled breach is the Growth Engineer's**, on the rolling issue.
3. **If the cause is a dependency**, it is a Class B change under `CLAUDE.md` §4
   (runtime behaviour on a live route) and needs the Growth Lead's go-ahead on
   that specific change before the fix merges. A pin is reversible in one
   commit; prefer it to a code workaround.
4. **If the probe cannot measure at all** (exit 2 — target unreachable, auth
   required, or the cache assertion tripped), that is **not** a latency or size
   finding. Do not update a baseline in response to it. Fix the probe or the
   target.

---

## 6. Reading a breach

The report names the factor on each axis. Start here:

| What moved | Most likely cause |
|---|---|
| **Bytes only** | An encoder or font change. Check the `@napi-rs/canvas` version in the image, then `fonts/`. |
| **Latency only** | The runtime or the runner. Check the base image digest against the last green run. |
| **Both, on gradient cases, flat cases clean** | The ATY-397 shape. Suspect the canvas dependency first. |
| **"payload size was not constant"** | Not a regression — the workload stopped being fixed. The nonce is drawing ink, or a template became non-deterministic. The byte baseline is meaningless until that is fixed. |

Every run uploads `probe-report.txt`, `probe-report.json` and `server.log` as
the `render-slo-probe` artifact, retained 90 days. The JSON is what makes
"when did this move" answerable later without re-running anything.

---

## 7. Known gaps

These are deliberate and named, not forgotten.

- **`linux/amd64` baselines are empty until the first CI run.** Until they are
  committed, the probe measures and reports but gates nothing. Committing that
  block is the step that arms this.
- **Live Fly latency is still unmeasured.** This probe measures a pinned image,
  which is the right instrument for catching a code/dependency regression and
  the wrong one for "what do customers actually experience". `/render` requires
  an API key and no agent holds one; the request is open on ATY-490.
- **Every runtime dependency still carries a `^` range.** The failure mode
  ATY-397 found — a 3.3x performance regression in a *patch* release — is
  admitted by all of them. Detection is now in place; prevention is not.
- **A 1.9x latency regression passes.** See §4.
- **Per-customer production rendering is not sampled.** `render_history` already
  stores `render_time_ms` for every metered render and nothing aggregates it;
  that is a separate, larger opportunity than this card.
