#!/usr/bin/env bash
# Measure the production image's memory footprint on Linux.
#
# Why this exists: ATY-241 measured og-engine's resident set on macOS/arm64 and
# found a 238 MB warm floor and a 690 MB sustained peak against a 512 MB Fly
# machine. Fly runs Linux, where the allocator and RSS accounting differ, so
# that number could not be used to size a machine. This probe produces the
# Linux figure from inside the real image, driving the real HTTP service.
#
# Method, and how it differs from `bun run bench:memory`:
#   - bench:memory samples RSS with `ps` every 5ms from outside the process and
#     reports the largest sample as the sustained peak. A sample can miss a
#     spike between two polls.
#   - This probe reads the kernel's own counters from /proc/<pid>/status:
#     VmRSS (resident now) and VmHWM (the kernel's high-water mark since the
#     process started). VmHWM cannot miss a peak, so it is the honest answer to
#     "did this process ever go over the limit".
#   - bench:memory exercises the render path in-process. This drives
#     POST /render over HTTP against the real Hono server, so Bun's event loop,
#     the image cache and request handling are all included — which is what
#     actually runs on Fly.
#
# Every request carries a unique title on purpose. The image cache
# (IMAGE_CACHE_MAX = 1000) serves a repeated payload from memory without
# rendering, which would measure the cache instead of the renderer.
#
# Two things the first version of this probe got wrong, both of which silently
# turned renders into no-ops:
#
#   1. `/render` is rate limited (src/index.ts mounts `rateLimit()`, default
#      RATE_LIMIT_MAX=100 per 60s per IP). Every request here arrives with no
#      `x-forwarded-for`, so they all share the `unknown` bucket and everything
#      past the first 100 in a window got a 429. The probe is measuring the
#      renderer, not the limiter, so the limit is raised out of the way.
#   2. A failing `curl -f` wrote nothing, and `wc -c` then counted the *previous*
#      render's leftover bytes — so a phase that rendered nothing still reported
#      plausible output. Every request's HTTP status is now checked, failures
#      are counted per phase, and a phase that did not render what it claims
#      fails the job instead of publishing a number.
#
# Usage: scripts/probe-container-memory.sh <image-tag> <output.json> [label]
set -euo pipefail

IMAGE="${1:?usage: probe-container-memory.sh <image-tag> <output.json> [label]}"
OUT="${2:?usage: probe-container-memory.sh <image-tag> <output.json> [label]}"
LABEL="${3:-$IMAGE}"

PORT="${PROBE_PORT:-3000}"
EVENT_RENDERS="${EVENT_RENDERS:-50}"
SUSTAINED_RENDERS="${SUSTAINED_RENDERS:-200}"
STORY_RENDERS="${STORY_RENDERS:-200}"
IDLE_SETTLE_S="${IDLE_SETTLE_S:-3}"
POST_LOAD_SETTLE_S="${POST_LOAD_SETTLE_S:-5}"
MACHINE_MB="${MACHINE_MB:-512}"
BOOT_GRACE_MS="${BOOT_GRACE_MS:-5000}"
# High enough that the limiter never fires during a phase. Not "disabled":
# the middleware is still mounted and still on the request path, so its own
# per-IP Map still grows exactly as it does in production.
PROBE_RATE_LIMIT_MAX="${PROBE_RATE_LIMIT_MAX:-1000000}"
# The cgroup cap the container actually runs under. Without one, the container
# can use the whole runner, `State.OOMKilled` is false by construction, and
# "OOM killed: no" says nothing about a 512 MB machine. Fly enforces a hard
# limit with no swap, so `--memory-swap` matches `--memory` to disable swap
# rather than letting Docker's default grant another MACHINE_MB of it.
# Set to 0 to measure uncapped.
MEMORY_LIMIT_MB="${MEMORY_LIMIT_MB:-$MACHINE_MB}"

CONTAINER="og-mem-probe-$$"
WORK="$(mktemp -d)"
FAILLOG="$WORK/failures.log"
: > "$FAILLOG"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

say() { printf '%s\n' "$*" >&2; }

# Resident memory of the server process, read from the kernel inside the
# container.
#
# In /proc/<pid>/status, VmHWM and VmRSS both appear before Threads, so a
# Threads line closes one process block. Reports the largest single userspace
# process (og-engine is single-process, so that is the whole server), its
# VmHWM, and how many processes carried any resident memory at all — the same
# "processes at peak" caveat bench:memory reports for Puppeteer.
#
# Deliberately not filtered by process name: the `sh`/`cat` this very function
# runs inside the container shows up too, at ~1 MB, and reporting the max
# rather than a name-matched sum keeps the number honest if `bun run` ever
# starts forking.
#   -> "max_rss_kb sum_kb max_hwm_kb nproc max_name"
read_mem() {
  docker exec "$CONTAINER" sh -c 'cat /proc/[0-9]*/status 2>/dev/null' | awk '
    /^Name:/    { name = $2 }
    /^VmHWM:/   { hwm  = $2 }
    /^VmRSS:/   { rss  = $2 }
    /^Threads:/ {
      if (rss > 0) {
        n++
        sum += rss
        if (rss > maxrss) { maxrss = rss; maxname = name }
        if (hwm > maxhwm) maxhwm = hwm
      }
      name = "?"; rss = 0; hwm = 0
    }
    END {
      if (n == 0) { print "0 0 0 0 none"; exit 1 }
      printf "%d %d %d %d %s\n", maxrss, sum, maxhwm, n, maxname
    }
  '
}

mb() { awk -v kb="$1" 'BEGIN { printf "%.1f", kb / 1024 }'; }

# One render, unique payload, body discarded except for its size.
#
# Reports the status code rather than relying on `curl -f` + `set -e`. Inside a
# command substitution bash does not abort the function on the failing curl, so
# the old version fell through to `wc -c` on a stale file and reported the
# previous render's size as this one's. Truncating first and gating on 200
# means a phase can no longer invent output it never produced.
#
# Failures are appended to a file rather than held in a variable for the same
# reason the original bug existed: `n="$(render ...)"` runs the function in a
# subshell, so an incremented counter dies with it. One line per failure.
render_failures() { wc -l < "$FAILLOG" | tr -d ' '; }

render() { # <json-body> -> bytes written, 0 on failure
  local code
  : > "$WORK/render.bin"
  code="$(curl -sS --max-time 30 -o "$WORK/render.bin" -w '%{http_code}' \
    -X POST "http://localhost:$PORT/render" \
    -H 'Content-Type: application/json' \
    --data-binary "$1" 2>>"$WORK/curl.err" || printf '000')"
  if [ "$code" != "200" ]; then
    printf '%s\n' "$code" >> "$FAILLOG"
    # Only the first few, so a fully-failing phase cannot bury the log.
    if [ "$(render_failures)" -le 3 ]; then
      say "::error::$LABEL: POST /render returned $code: $(head -c 200 "$WORK/render.bin" | tr -d '\n')"
    fi
    printf '0'
    return 0
  fi
  wc -c < "$WORK/render.bin" | tr -d ' '
}

# Fails the probe rather than publishing a phase that did not render.
phase_check() { # <phase> <expected> <failures-before> <bytes> -> failures in phase
  local phase="$1" expected="$2" before="$3" bytes="$4"
  local failed=$(( $(render_failures) - before ))
  if [ "$failed" -gt 0 ]; then
    say "::error::$LABEL: $phase — $failed of $expected renders failed; this phase's memory figures are not usable"
  else
    say "=== $LABEL: $phase — $expected/$expected rendered, $(awk -v b="$bytes" -v n="$expected" 'BEGIN { printf "%.0f", b / n }') bytes each"
  fi
  printf '%s' "$failed"
}

# A container that gets OOM-killed stops answering `docker exec`, which would
# surface as a confusing read_mem failure several lines later. Checked after
# every phase so the kill is reported as the result it is.
require_alive() { # <phase>
  local running oom
  running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || printf 'false')"
  [ "$running" = "true" ] && return 0
  oom="$(docker inspect -f '{{.State.OOMKilled}}' "$CONTAINER" 2>/dev/null || printf 'unknown')"
  say "::error::$LABEL: the server died during $1 under a ${MEMORY_LIMIT_MB} MB cap (OOMKilled=$oom) — this machine size does not hold this load"
  docker logs --tail 50 "$CONTAINER" >&2 2>&1 || true
  exit 1
}

limit_args=()
if [ "$MEMORY_LIMIT_MB" != "0" ]; then
  limit_args=(--memory "${MEMORY_LIMIT_MB}m" --memory-swap "${MEMORY_LIMIT_MB}m")
  say "=== $LABEL: capped at ${MEMORY_LIMIT_MB} MB, swap disabled"
fi

# The renderer under measurement, read out of the image itself rather than from
# bun.lock — the lock says what should be installed, and the whole point is that
# those two can disagree (ATY-504). Every MB below is a measurement of this
# library's allocator behaviour: the 1.2.1 bump that ATY-397 rolled back moved
# PNG payloads 3.2x, and payload size is resident memory here. Printed before
# any number so the version and the figure are read together.
canvas_v="$(docker run --rm "$IMAGE" sh -c \
  'cat node_modules/@napi-rs/canvas/package.json 2>/dev/null | grep -m1 "\"version\"" | sed "s/.*: *\"//;s/\".*//"' \
  2>/dev/null | tr -d ' \r')"
[ -n "$canvas_v" ] || canvas_v="unknown"
say "=== $LABEL: @napi-rs/canvas $canvas_v in $IMAGE — every MB below is of THIS version"

say "=== $LABEL: starting $IMAGE"
docker run -d --name "$CONTAINER" -p "$PORT:3000" \
  "${limit_args[@]+"${limit_args[@]}"}" \
  -e AUTH_ENABLED=false \
  -e "RATE_LIMIT_MAX=$PROBE_RATE_LIMIT_MAX" \
  "$IMAGE" >/dev/null

# Boot time: container start -> first successful GET /health. Includes the
# container runtime's own init, which Fly pays too, and is the figure to
# compare against fly.toml's `grace_period`.
started_at="$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER")"
start_epoch="$(date -u -d "$started_at" +%s.%N)"
boot_ms=""
for _ in $(seq 1 600); do
  if curl -fsS --max-time 2 "http://localhost:$PORT/health" -o "$WORK/health.json" 2>/dev/null; then
    now="$(date -u +%s.%N)"
    boot_ms="$(awk -v a="$now" -v b="$start_epoch" 'BEGIN { printf "%.0f", (a - b) * 1000 }')"
    break
  fi
  sleep 0.05
done
if [ -z "$boot_ms" ]; then
  say "::error::$LABEL never became healthy"
  docker logs "$CONTAINER" >&2
  exit 1
fi
say "=== $LABEL: healthy after ${boot_ms}ms"

read -r boot_rss boot_sum boot_hwm boot_n boot_name <<<"$(read_mem)"

# Warm idle floor: the cost of being ready to serve, with every font
# registered. This is the column a deployment is sized from.
sleep "$IDLE_SETTLE_S"
read -r floor_rss floor_sum floor_hwm floor_n floor_name <<<"$(read_mem)"
say "=== $LABEL: boot RSS $(mb "$boot_rss") MB, warm floor $(mb "$floor_rss") MB"

# Load phase 1 — the documented `event` gallery payload, the card that carries
# the emoji this image bundles a 25 MB font for.
event_bytes=0
event_fail_before="$(render_failures)"
for i in $(seq 1 "$EVENT_RENDERS"); do
  n="$(render "{
    \"format\": \"og\",
    \"template\": \"event\",
    \"title\": \"Frontend Conf 2026 — probe $i\",
    \"description\": \"A two-day conference for product engineers.\",
    \"variables\": {
      \"date\": \"October 3–4, 2026\",
      \"location\": \"Seattle, WA\",
      \"speaker\": \"Jane Smith\",
      \"speakerRole\": \"Principal Engineer, Example Inc.\"
    },
    \"style\": { \"accent\": \"#3b82f6\" }
  }")"
  event_bytes=$((event_bytes + n))
done
require_alive "the event phase"
event_failures="$(phase_check "event x$EVENT_RENDERS" "$EVENT_RENDERS" "$event_fail_before" "$event_bytes")"
read -r event_rss event_sum event_hwm event_n event_name <<<"$(read_mem)"
say "=== $LABEL: after $EVENT_RENDERS event renders, RSS $(mb "$event_rss") MB, peak $(mb "$event_hwm") MB"

# Load phase 2 — the scenario bench:memory calls "Baseline (og, 1 line,
# Outfit)", same render count, so the Linux peak is comparable to the macOS
# peak it is meant to replace.
sustained_bytes=0
sustained_fail_before="$(render_failures)"
for i in $(seq 1 "$SUSTAINED_RENDERS"); do
  n="$(render "{
    \"format\": \"og\",
    \"template\": \"default\",
    \"title\": \"Sustained render $i\"
  }")"
  sustained_bytes=$((sustained_bytes + n))
done
require_alive "the og phase"
sustained_failures="$(phase_check "og x$SUSTAINED_RENDERS" "$SUSTAINED_RENDERS" "$sustained_fail_before" "$sustained_bytes")"
read -r peak_rss peak_sum peak_hwm peak_n peak_name <<<"$(read_mem)"

sleep "$POST_LOAD_SETTLE_S"
read -r settled_rss settled_sum settled_hwm settled_n settled_name <<<"$(read_mem)"
say "=== $LABEL: sustained peak $(mb "$peak_hwm") MB, settled $(mb "$settled_rss") MB"

# Load phase 3 — Story, 1080x1920. Deliberately last, so every column above is
# the OG-only figure it was before this phase existed.
#
# Story is 2.6x the pixels of OG and is the format that drove the 2 GB ask on
# ATY-241: on macOS its warm floor alone measured 502 MB and its sustained peak
# 1736 MB, against a 512 MB machine. The machine-size decision is "1 GB if we
# only guarantee OG, 2 GB if Story stays supported", so without this phase the
# Linux table answers only half of it.
#
# VmHWM is a high-water mark for the life of the process, so story_peak is by
# construction >= the OG peak. What Story costs on top of OG is the delta
# between the two, which is why both are reported rather than just the larger.
story_bytes=0
story_fail_before="$(render_failures)"
for i in $(seq 1 "$STORY_RENDERS"); do
  n="$(render "{
    \"format\": \"story\",
    \"template\": \"default\",
    \"title\": \"Sustained story render $i\"
  }")"
  story_bytes=$((story_bytes + n))
done
require_alive "the story phase"
story_failures="$(phase_check "story x$STORY_RENDERS" "$STORY_RENDERS" "$story_fail_before" "$story_bytes")"
read -r story_rss story_sum story_hwm story_n story_name <<<"$(read_mem)"

sleep "$POST_LOAD_SETTLE_S"
read -r story_settled_rss story_settled_sum story_settled_hwm story_settled_n story_settled_name <<<"$(read_mem)"
say "=== $LABEL: story peak $(mb "$story_hwm") MB, settled $(mb "$story_settled_rss") MB"

fonts_families="$(docker run --rm "$IMAGE" sh -c 'ls fonts | wc -l' | tr -d ' \r')"
fonts_files="$(docker run --rm "$IMAGE" sh -c 'find fonts -name "*.ttf" | wc -l' | tr -d ' \r')"
fonts_bytes="$(docker run --rm "$IMAGE" sh -c 'du -sb fonts | cut -f1' | tr -d ' \r')"
image_bytes="$(docker image inspect -f '{{.Size}}' "$IMAGE")"
uname_r="$(docker run --rm "$IMAGE" uname -srm)"
bun_v="$(docker run --rm "$IMAGE" bun --version | tr -d '\r')"

docker logs "$CONTAINER" > "$WORK/server.log" 2>&1 || true
oom="$(docker inspect -f '{{.State.OOMKilled}}' "$CONTAINER")"

jq -n \
  --arg label "$LABEL" \
  --arg image "$IMAGE" \
  --arg kernel "$uname_r" \
  --arg bun "$bun_v" \
  --arg canvas "$canvas_v" \
  --arg oom "$oom" \
  --argjson machine_mb "$MACHINE_MB" \
  --argjson memory_limit_mb "$MEMORY_LIMIT_MB" \
  --argjson boot_grace_ms "$BOOT_GRACE_MS" \
  --argjson boot_ms "$boot_ms" \
  --argjson boot_kb "$boot_rss" \
  --argjson floor_kb "$floor_rss" \
  --argjson event_kb "$event_rss" \
  --argjson event_hwm_kb "$event_hwm" \
  --argjson peak_hwm_kb "$peak_hwm" \
  --argjson settled_kb "$settled_rss" \
  --argjson story_kb "$story_rss" \
  --argjson story_hwm_kb "$story_hwm" \
  --argjson story_settled_kb "$story_settled_rss" \
  --argjson procs "$peak_n" \
  --argjson event_renders "$EVENT_RENDERS" \
  --argjson sustained_renders "$SUSTAINED_RENDERS" \
  --argjson story_renders "$STORY_RENDERS" \
  --argjson event_bytes "$event_bytes" \
  --argjson sustained_bytes "$sustained_bytes" \
  --argjson story_bytes "$story_bytes" \
  --argjson fonts_families "$fonts_families" \
  --argjson fonts_files "$fonts_files" \
  --argjson fonts_bytes "$fonts_bytes" \
  --argjson image_bytes "$image_bytes" \
  --argjson event_failures "$event_failures" \
  --argjson sustained_failures "$sustained_failures" \
  --argjson story_failures "$story_failures" \
  '{
     label: $label, image: $image, kernel: $kernel, bun: $bun, canvas: $canvas,
     oom_killed: ($oom == "true"),
     machine_mb: $machine_mb, memory_limit_mb: $memory_limit_mb,
     boot_grace_ms: $boot_grace_ms,
     boot_ms: $boot_ms,
     boot_mb:     ($boot_kb     / 1024 * 10 | round / 10),
     floor_mb:    ($floor_kb    / 1024 * 10 | round / 10),
     event_mb:    ($event_kb    / 1024 * 10 | round / 10),
     event_peak_mb: ($event_hwm_kb / 1024 * 10 | round / 10),
     peak_mb:     ($peak_hwm_kb / 1024 * 10 | round / 10),
     settled_mb:  ($settled_kb  / 1024 * 10 | round / 10),
     story_mb:         ($story_kb         / 1024 * 10 | round / 10),
     story_peak_mb:    ($story_hwm_kb     / 1024 * 10 | round / 10),
     story_settled_mb: ($story_settled_kb / 1024 * 10 | round / 10),
     processes_at_peak: $procs,
     event_renders: $event_renders, sustained_renders: $sustained_renders,
     story_renders: $story_renders,
     event_bytes: $event_bytes, sustained_bytes: $sustained_bytes,
     story_bytes: $story_bytes,
     event_failures: $event_failures,
     sustained_failures: $sustained_failures,
     story_failures: $story_failures,
     render_failures: ($event_failures + $sustained_failures + $story_failures),
     fonts_families: $fonts_families, fonts_files: $fonts_files,
     fonts_bytes: $fonts_bytes, image_bytes: $image_bytes
   }' > "$OUT"

cat "$OUT" >&2

# Written first on purpose: the report job needs the artifact to say *why* the
# measurement is void, so the failure is reported rather than just absent.
total_failures="$(render_failures)"
if [ "$total_failures" -gt 0 ]; then
  say "::error::$LABEL: $total_failures render(s) failed — the memory figures above are not a measurement of the load they claim"
  say "status codes: $(sort "$FAILLOG" | uniq -c | tr '\n' ' ')"
  exit 1
fi
