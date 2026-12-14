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

CONTAINER="og-mem-probe-$$"
WORK="$(mktemp -d)"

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
render() { # <template> <json-body> -> bytes written
  curl -fsS --max-time 30 -X POST "http://localhost:$PORT/render" \
    -H 'Content-Type: application/json' \
    -d "$2" --output "$WORK/render.bin"
  wc -c < "$WORK/render.bin" | tr -d ' '
}

say "=== $LABEL: starting $IMAGE"
docker run -d --name "$CONTAINER" -p "$PORT:3000" -e AUTH_ENABLED=false "$IMAGE" >/dev/null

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
for i in $(seq 1 "$EVENT_RENDERS"); do
  n="$(render event "{
    \"format\": \"og\",
    \"template\": \"event\",
    \"title\": \"TypeScript Conf 2026 — probe $i\",
    \"description\": \"The premier TypeScript developer conference.\",
    \"variables\": {
      \"date\": \"October 3–4, 2026\",
      \"location\": \"Seattle, WA\",
      \"speaker\": \"Anders Hejlsberg\",
      \"speakerRole\": \"Creator of TypeScript\"
    },
    \"style\": { \"accent\": \"#3b82f6\" }
  }")"
  event_bytes=$((event_bytes + n))
done
read -r event_rss event_sum event_hwm event_n event_name <<<"$(read_mem)"
say "=== $LABEL: after $EVENT_RENDERS event renders, RSS $(mb "$event_rss") MB, peak $(mb "$event_hwm") MB"

# Load phase 2 — the scenario bench:memory calls "Baseline (og, 1 line,
# Outfit)", same render count, so the Linux peak is comparable to the macOS
# peak it is meant to replace.
sustained_bytes=0
for i in $(seq 1 "$SUSTAINED_RENDERS"); do
  n="$(render default "{
    \"format\": \"og\",
    \"template\": \"default\",
    \"title\": \"Sustained render $i\"
  }")"
  sustained_bytes=$((sustained_bytes + n))
done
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
for i in $(seq 1 "$STORY_RENDERS"); do
  n="$(render story "{
    \"format\": \"story\",
    \"template\": \"default\",
    \"title\": \"Sustained story render $i\"
  }")"
  story_bytes=$((story_bytes + n))
done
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
  --arg oom "$oom" \
  --argjson machine_mb "$MACHINE_MB" \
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
  '{
     label: $label, image: $image, kernel: $kernel, bun: $bun,
     oom_killed: ($oom == "true"),
     machine_mb: $machine_mb, boot_grace_ms: $boot_grace_ms,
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
     fonts_families: $fonts_families, fonts_files: $fonts_files,
     fonts_bytes: $fonts_bytes, image_bytes: $image_bytes
   }' > "$OUT"

cat "$OUT" >&2
