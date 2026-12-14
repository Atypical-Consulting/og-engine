#!/usr/bin/env bash
# Find how many simultaneous renders a given machine size actually serves.
#
# Why this exists, and why it is a different probe from
# scripts/probe-container-memory.sh:
#
#   `fly.toml` advertises `[http_service.concurrency] hard_limit = 250`, which
#   means Fly will hold 250 requests in flight against one machine before it
#   sheds load. Nobody measured that. The sequential probe answers "what does
#   one render at a time cost" (OG 230 MB, Story 420 MB of a 512 MB machine on
#   Linux) and that is a floor, not a capacity: it tells you nothing about what
#   250 renders *at once* cost, because every one of them holds its own RGBA
#   framebuffer at the same time.
#
#   ATY-241 asks two questions — what machine size, and what concurrency limit.
#   Both need this number and neither can be derived from the sequential one.
#
# Method: start the real production image under the real machine's cgroup cap
# (`--memory` with `--memory-swap` equal to it, because Fly enforces a hard
# limit with no swap) and `--cpus` matching `[[vm]] cpus`. Then walk a ladder of
# concurrency levels, firing N requests genuinely at once at each rung, and
# record for each rung: how many returned 200, how many bytes they returned,
# the wall clock, and the kernel's high-water mark afterwards.
#
# VmHWM, not a sampled VmRSS, for the same reason as the sequential probe: it is
# the kernel's own high-water mark and cannot miss a spike between two polls.
# Sampling would also mean a `docker exec` every few ms *inside the capped
# cgroup*, which charges the measurement against the limit it is measuring.
# VmHWM is monotonic over the process's life, so a rung's figure includes every
# rung before it — which is what "this machine reached N MB getting here" means.
# A fresh container per format keeps one format's ladder out of the other's.
#
# The ladder stops at the first rung that does not fully succeed. Past that
# point the service is already shedding or dead, so higher rungs measure
# nothing except how badly.
#
# Every request carries a unique title: the image cache would otherwise serve a
# repeated payload without rendering, and a cache hit allocates no framebuffer.
# The per-IP rate limiter is raised out of the way for the same reason it is in
# the sequential probe — all requests share the `unknown` bucket, and a 429 is
# not a render.
#
# IMAGE_CACHE_MAX is passed explicitly because unique titles make every render a
# cache *insert*. `src/engine/image-cache.ts:10` keeps whole PNG Buffers in the
# LRU and bounds it by entry count only, so the entries a ladder accumulates are
# resident for the rest of the run and are part of every later rung's peak.
# Leaving it unset would measure the code default (500) rather than the value
# `fly.toml` `[env]` actually ships, which is the machine this probe exists to
# describe.
#
# Usage: scripts/probe-concurrency.sh <image-tag> <output.json> [label]
set -euo pipefail

IMAGE="${1:?usage: probe-concurrency.sh <image-tag> <output.json> [label]}"
OUT="${2:?usage: probe-concurrency.sh <image-tag> <output.json> [label]}"
LABEL="${3:-$IMAGE}"

PORT="${PROBE_PORT:-3000}"
# Ends on fly.toml's own hard_limit, so the table answers the question the
# config poses rather than one next to it.
LADDER="${LADDER:-1 5 10 25 50 100 150 200 250}"
FORMATS="${FORMATS:-og story}"
MACHINE_MB="${MACHINE_MB:-512}"
# Matches `[[vm]] cpus = 1`. Render is CPU-bound, so giving the container the
# whole runner would measure a machine we do not rent.
CPUS="${CPUS:-1}"
MEMORY_LIMIT_MB="${MEMORY_LIMIT_MB:-$MACHINE_MB}"
RUNG_SETTLE_S="${RUNG_SETTLE_S:-3}"
# At 250 in flight on one shared CPU the last request in the queue genuinely
# waits for the other 249. A timeout shorter than that would report a capacity
# failure that is really an impatient client.
REQ_TIMEOUT_S="${REQ_TIMEOUT_S:-120}"
PROBE_RATE_LIMIT_MAX="${PROBE_RATE_LIMIT_MAX:-1000000}"
# fly.toml `[env] IMAGE_CACHE_MAX`. The workflow greps it out of the ref under
# measurement and passes it in, so the probe tracks the config rather than a
# copy of it; this default is only the fallback for a direct invocation.
PROBE_IMAGE_CACHE_MAX="${PROBE_IMAGE_CACHE_MAX:-200}"

WORK="$(mktemp -d)"
CONTAINER=""

cleanup() {
  [ -n "$CONTAINER" ] && docker rm -f "$CONTAINER" >/dev/null 2>&1
  rm -rf "$WORK"
  return 0
}
trap cleanup EXIT

say() { printf '%s\n' "$*" >&2; }
mb() { awk -v kb="$1" 'BEGIN { printf "%.1f", kb / 1024 }'; }

# Largest resident userspace process in the container, plus the kernel's
# high-water mark. Same reader as the sequential probe, including its reason for
# taking the max rather than a name-matched sum: the `sh`/`cat` this runs shows
# up at ~1 MB, and the max stays honest if `bun run` ever starts forking.
#   -> "max_rss_kb max_hwm_kb nproc"
read_mem() {
  docker exec "$CONTAINER" sh -c 'cat /proc/[0-9]*/status 2>/dev/null' | awk '
    /^VmHWM:/   { hwm = $2 }
    /^VmRSS:/   { rss = $2 }
    /^Threads:/ {
      if (rss > 0) { n++; if (rss > maxrss) maxrss = rss; if (hwm > maxhwm) maxhwm = hwm }
      rss = 0; hwm = 0
    }
    END { if (n == 0) { print "0 0 0"; exit 1 } printf "%d %d %d\n", maxrss, maxhwm, n }
  '
}

payload() { # <format> <unique-suffix>
  printf '{"format":"%s","template":"default","title":"Concurrency probe %s"}' "$1" "$2"
}

start_container() { # <format>
  CONTAINER="og-conc-probe-$$-$1"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CONTAINER" -p "$PORT:3000" \
    --memory "${MEMORY_LIMIT_MB}m" --memory-swap "${MEMORY_LIMIT_MB}m" \
    --cpus "$CPUS" \
    -e AUTH_ENABLED=false \
    -e "RATE_LIMIT_MAX=$PROBE_RATE_LIMIT_MAX" \
    -e "IMAGE_CACHE_MAX=$PROBE_IMAGE_CACHE_MAX" \
    "$IMAGE" >/dev/null

  local ok=
  for _ in $(seq 1 600); do
    if curl -fsS --max-time 2 "http://localhost:$PORT/health" -o /dev/null 2>/dev/null; then
      ok=1
      break
    fi
    sleep 0.05
  done
  if [ -z "$ok" ]; then
    say "::error::$LABEL/$1: never became healthy"
    docker logs "$CONTAINER" >&2
    exit 1
  fi
}

stop_container() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  CONTAINER=""
}

# One rung: fire N renders genuinely at once and wait for all of them.
#
# Each request writes its status code and its body to its own file, so nothing
# is counted in a subshell. That is deliberate: the sequential probe's first
# version lost a counter to `$(...)` and reported a failed phase as a clean one.
# Here every per-request fact survives in the filesystem and is counted after
# `wait`, where it cannot be lost.
#   -> "<ok> <failed> <bytes> <elapsed_ms>  (stdout)"
rung() { # <format> <n>
  local format="$1" n="$2" dir="$WORK/$1-$2" i
  mkdir -p "$dir"

  local t0 t1
  t0="$(date -u +%s.%N)"
  for i in $(seq 1 "$n"); do
    (
      code="$(curl -sS --max-time "$REQ_TIMEOUT_S" \
        -o "$dir/$i.bin" -w '%{http_code}' \
        -X POST "http://localhost:$PORT/render" \
        -H 'Content-Type: application/json' \
        --data-binary "$(payload "$format" "$format-$n-$i")" \
        2>>"$dir/curl.err" || printf '000')"
      printf '%s' "$code" > "$dir/$i.code"
    ) &
  done
  wait
  t1="$(date -u +%s.%N)"

  local ok=0 failed=0 bytes=0 size
  for i in $(seq 1 "$n"); do
    # A 200 with an empty body is not a render. Both halves are checked
    # because the whole point of this probe is that a request can come back
    # looking fine while having produced nothing.
    size=0
    [ -s "$dir/$i.bin" ] && size="$(wc -c < "$dir/$i.bin" | tr -d ' ')"
    if [ "$(cat "$dir/$i.code" 2>/dev/null || printf '000')" = "200" ] && [ "$size" -gt 0 ]; then
      ok=$((ok + 1))
      bytes=$((bytes + size))
    else
      failed=$((failed + 1))
    fi
  done
  rm -f "$dir"/*.bin

  printf '%s %s %s %s' "$ok" "$failed" "$bytes" \
    "$(awk -v a="$t1" -v b="$t0" 'BEGIN { printf "%.0f", (a - b) * 1000 }')"
}

alive() {
  [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || printf 'false')" = "true" ]
}

: > "$WORK/rungs.ndjson"

for format in $FORMATS; do
  say "=== $LABEL/$format: starting under a ${MEMORY_LIMIT_MB} MB cap, swap disabled, ${CPUS} cpu"
  start_container "$format"
  read -r base_rss base_hwm _ <<<"$(read_mem)"
  say "=== $LABEL/$format: warm floor $(mb "$base_rss") MB"

  highest_ok=0
  for n in $LADDER; do
    read -r ok failed bytes elapsed <<<"$(rung "$format" "$n")"

    oom=false
    mem_readable=true
    if alive; then
      sleep "$RUNG_SETTLE_S"
      if mem="$(read_mem)"; then
        read -r rss hwm _ <<<"$mem"
      else
        # Alive, but /proc could not be read: under enough memory pressure the
        # container cannot fork the `sh` this needs. That is a real and distinct
        # outcome — the server is up and serving nothing — and reporting it as
        # "0 MB" would publish a measurement that was never taken.
        rss=0
        hwm=0
        mem_readable=false
        say "::warning::$LABEL/$format: alive at $n in flight but /proc was unreadable"
      fi
    else
      # The container is gone, so there is nothing left to read. Report the
      # kill as the rung's result instead of failing on a dead `docker exec`
      # several lines later.
      oom="$(docker inspect -f '{{.State.OOMKilled}}' "$CONTAINER" 2>/dev/null || printf 'unknown')"
      mem_readable=false
      rss=0
      hwm=0
      say "::warning::$LABEL/$format: the server died at $n in flight (OOMKilled=$oom)"
      docker logs --tail 20 "$CONTAINER" >&2 2>&1 || true
    fi

    if [ "$failed" -eq 0 ] && [ "$oom" = "false" ]; then
      highest_ok="$n"
    fi

    say "=== $LABEL/$format: $n in flight -> $ok/$n ok, peak $(mb "$hwm") MB, ${elapsed}ms"

    jq -cn \
      --arg format "$format" --arg oom "$oom" \
      --argjson n "$n" --argjson ok "$ok" --argjson failed "$failed" \
      --argjson bytes "$bytes" --argjson elapsed_ms "$elapsed" \
      --argjson rss_kb "$rss" --argjson hwm_kb "$hwm" \
      --argjson mem_readable "$mem_readable" \
      '{
         format: $format, concurrency: $n, ok: $ok, failed: $failed,
         died: ($oom != "false"), oom_killed: ($oom == "true"),
         mem_readable: $mem_readable,
         bytes: $bytes,
         mean_bytes: (if $ok > 0 then ($bytes / $ok | round) else 0 end),
         elapsed_ms: $elapsed_ms,
         rss_mb: (if $mem_readable then ($rss_kb / 1024 * 10 | round / 10) else null end),
         peak_mb: (if $mem_readable then ($hwm_kb / 1024 * 10 | round / 10) else null end)
       }' >> "$WORK/rungs.ndjson"

    if [ "$failed" -ne 0 ] || [ "$oom" != "false" ]; then
      say "=== $LABEL/$format: stopping the ladder — $n in flight did not fully succeed"
      break
    fi
  done

  jq -cn --arg format "$format" --argjson highest_ok "$highest_ok" \
    --argjson floor_kb "$base_rss" \
    '{ format: $format, summary: true, highest_fully_served: $highest_ok,
       floor_mb: ($floor_kb / 1024 * 10 | round / 10) }' >> "$WORK/rungs.ndjson"

  stop_container
done

kernel="$(docker run --rm "$IMAGE" uname -srm)"
bun_v="$(docker run --rm "$IMAGE" bun --version | tr -d '\r')"

jq -s \
  --arg label "$LABEL" --arg image "$IMAGE" \
  --arg kernel "$kernel" --arg bun "$bun_v" \
  --argjson machine_mb "$MACHINE_MB" \
  --argjson memory_limit_mb "$MEMORY_LIMIT_MB" \
  --argjson cpus "$CPUS" \
  --argjson image_cache_max "$PROBE_IMAGE_CACHE_MAX" \
  --arg ladder "$LADDER" \
  '{
     label: $label, image: $image, kernel: $kernel, bun: $bun,
     machine_mb: $machine_mb, memory_limit_mb: $memory_limit_mb, cpus: $cpus,
     image_cache_max: $image_cache_max,
     ladder: ($ladder | split(" ") | map(tonumber)),
     formats: (map(select(.summary == true)) | map({key: .format, value: {highest_fully_served: .highest_fully_served, floor_mb: .floor_mb}}) | from_entries),
     rungs: map(select(.summary != true))
   }' "$WORK/rungs.ndjson" > "$OUT"

cat "$OUT" >&2
