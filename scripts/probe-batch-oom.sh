#!/usr/bin/env bash
# Run the ATY-260 reproduction: does ONE POST /render/batch kill the machine?
#
# Why this is a separate probe from scripts/probe-concurrency.sh:
#
#   The concurrency ladder fires N separate `/render` requests and answers "how
#   many renders at once does this machine serve". ATY-260 is a different
#   question with a different blast radius: ONE well-formed request, inside
#   every published limit, starting up to 50 renders by itself. `src/api/batch.ts`
#   dispatches every item at once and `src/schemas/request.ts` caps a batch at
#   50, so a 50-item Story batch is a 50-render fan-out that `fly.toml`'s
#   `[http_service.concurrency] type = "requests"` counts as one.
#
#   Measured at `dev` 620e6c3, before the render gate: that single request
#   OOM-killed the 512 MB machine. A ladder cannot find that, because the
#   defect is inside a request rather than across requests.
#
# This exists so the fix has a repeatable proof rather than a one-off terminal
# session, and so a later change that re-opens the fan-out fails CI instead of
# failing a customer.
#
# Method matches the ladder's, for the same reasons documented there: the real
# production image, a real `--memory N --memory-swap N` cgroup cap (Fly enforces
# a hard limit with no swap), `--cpus` matching `[[vm]] cpus`, `IMAGE_CACHE_MAX`
# from `fly.toml` `[env]`, unique titles so the image cache cannot serve a
# request without rendering it, and `VmHWM` from `/proc/<pid>/status` rather
# than a sampled RSS so no spike can slip between two polls.
#
# PASS for a case means: HTTP 200, a non-empty ZIP holding every item, and
# `docker inspect -f '{{.State.OOMKilled}}'` false. A 200 with an empty body is
# a failure — that is exactly how the first version of the sequential probe
# reported a dead render as a live one.
#
# Usage: scripts/probe-batch-oom.sh <image-tag> <output.json> [label]
set -euo pipefail

IMAGE="${1:?usage: probe-batch-oom.sh <image-tag> <output.json> [label]}"
OUT="${2:?usage: probe-batch-oom.sh <image-tag> <output.json> [label]}"
LABEL="${3:-$IMAGE}"

PORT="${PROBE_PORT:-3000}"
# "<format>:<items>" per case. Story at 50 is the reported defect; OG at 50 is
# the control that survived pre-gate, and proves the gate did not break the
# case that already worked.
CASES="${CASES:-og:50 story:50}"
MACHINE_MB="${MACHINE_MB:-512}"
MEMORY_LIMIT_MB="${MEMORY_LIMIT_MB:-$MACHINE_MB}"
CPUS="${CPUS:-1}"
# A 50-item Story batch is ~16 s of CPU work on one shared core even when it
# succeeds, and the gate adds queueing on top. A short timeout would report a
# capacity failure that is really an impatient client.
REQ_TIMEOUT_S="${REQ_TIMEOUT_S:-180}"
PROBE_RATE_LIMIT_MAX="${PROBE_RATE_LIMIT_MAX:-1000000}"
# fly.toml `[env] IMAGE_CACHE_MAX`. The workflow greps it out of the ref under
# measurement; this default is only the fallback for a direct invocation.
PROBE_IMAGE_CACHE_MAX="${PROBE_IMAGE_CACHE_MAX:-200}"
SETTLE_S="${SETTLE_S:-3}"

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

# Largest resident userspace process in the container plus the kernel's
# high-water mark. Same reader, and same reason for the max rather than a
# name-matched sum, as scripts/probe-concurrency.sh.
#   -> "max_rss_kb max_hwm_kb"
read_mem() {
  docker exec "$CONTAINER" sh -c 'cat /proc/[0-9]*/status 2>/dev/null' | awk '
    /^VmHWM:/   { hwm = $2 }
    /^VmRSS:/   { rss = $2 }
    /^Threads:/ {
      if (rss > 0) { n++; if (rss > maxrss) maxrss = rss; if (hwm > maxhwm) maxhwm = hwm }
      rss = 0; hwm = 0
    }
    END { if (n == 0) { print "0 0"; exit 1 } printf "%d %d\n", maxrss, maxhwm }
  '
}

start_container() { # <tag-suffix>
  CONTAINER="og-batch-probe-$$-$1"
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

alive() {
  [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || printf 'false')" = "true" ]
}

# How many files the ZIP says it holds, read from the end-of-central-directory
# record's own entry count. This is what catches a response that is a
# well-formed ZIP of *fewer* images than were asked for, instead of letting it
# pass as "200, non-empty".
#
# Deliberately not a grep for local-file-header signatures over the whole
# payload: hex-dumping 40 MB and matching `504b0304` can match at an odd nibble
# offset inside compressed pixel data and invent entries that do not exist. The
# EOCD is 22 bytes at a known place and the format defines the field.
zip_entries() { # <file>
  local size hex lo hi
  [ -s "$1" ] || { printf '0'; return 0; }
  size="$(wc -c < "$1" | tr -d ' ')"
  if [ "$size" -lt 22 ]; then printf '0'; return 0; fi
  # The EOCD is the final 22 bytes whenever there is no archive comment, and
  # `buildZip` always writes a comment length of 0.
  hex="$(tail -c 22 "$1" | od -An -tx1 -v | tr -d ' \n')"
  case "$hex" in
    504b0506*) ;;
    *) printf '0'; return 0 ;;
  esac
  # Bytes 10..11 of the record, little-endian: total entries in the archive.
  lo="$(printf '%s' "$hex" | cut -c21-22)"
  hi="$(printf '%s' "$hex" | cut -c23-24)"
  printf '%d' "$(( 0x$hi * 256 + 0x$lo ))"
}

: > "$WORK/cases.ndjson"
failures=0

for spec in $CASES; do
  format="${spec%%:*}"
  items="${spec##*:}"

  say "=== $LABEL: $items x $format in one POST /render/batch, ${MEMORY_LIMIT_MB} MB cap, swap off, ${CPUS} cpu"
  start_container "$format-$items"
  read -r floor_rss _ <<<"$(read_mem)"
  say "=== $LABEL/$format: warm floor $(mb "$floor_rss") MB"

  # Unique title per item: the image cache would otherwise serve a repeat
  # without allocating a framebuffer, which is the whole thing being measured.
  jq -cn --arg format "$format" --argjson items "$items" \
    '{items: [range($items) | {format: $format, template: "default", title: "aty-260 batch \(.)"}]}' \
    > "$WORK/body.json"

  # A fresh output path per case. Reusing one file meant a case whose server
  # died mid-request reported the *previous* case's ZIP — 22.1 MB and "50/50
  # images" on a row where the machine was OOM-killed and returned nothing.
  # The pass/fail verdict was still right, but the evidence columns were a
  # stale buffer, which is the exact failure the sequential probe's comments
  # warn about. Per-case files make that impossible.
  out="$WORK/out-$format-$items.zip"

  t0="$(date -u +%s.%N)"
  # `|| printf '000'` would *append* to whatever `-w '%{http_code}'` already
  # wrote, and curl writes `000` itself when it never got a response — hence the
  # `000000` this used to report. Capture the status separately instead.
  code="$(curl -sS --max-time "$REQ_TIMEOUT_S" \
    -o "$out" -w '%{http_code}' \
    -X POST "http://localhost:$PORT/render/batch" \
    -H 'Content-Type: application/json' \
    --data-binary "@$WORK/body.json" 2>>"$WORK/curl.err")" || true
  [ -n "$code" ] || code='000'
  t1="$(date -u +%s.%N)"
  elapsed="$(awk -v a="$t1" -v b="$t0" 'BEGIN { printf "%.0f", (a - b) * 1000 }')"

  zip_bytes=0
  [ -s "$out" ] && zip_bytes="$(wc -c < "$out" | tr -d ' ')"
  entries="$(zip_entries "$out")"

  oom=false
  mem_readable=true
  if alive; then
    sleep "$SETTLE_S"
    if mem="$(read_mem)"; then
      read -r rss hwm <<<"$mem"
    else
      # Alive but /proc unreadable: under enough pressure the container cannot
      # fork the `sh` this needs. Reporting that as "0 MB" would publish a
      # measurement that was never taken.
      rss=0; hwm=0; mem_readable=false
      say "::warning::$LABEL/$format: alive but /proc was unreadable"
    fi
  else
    oom="$(docker inspect -f '{{.State.OOMKilled}}' "$CONTAINER" 2>/dev/null || printf 'unknown')"
    rss=0; hwm=0; mem_readable=false
    say "::warning::$LABEL/$format: the server died (OOMKilled=$oom)"
    docker logs --tail 20 "$CONTAINER" >&2 2>&1 || true
  fi

  # `entries` is items + 1 when the batch wrote an errors.json, so require at
  # least `items` rather than exactly it — a partial success is still a failure
  # here, but an all-rendered batch that also reported a warning is not.
  pass=false
  if [ "$code" = "200" ] && [ "$zip_bytes" -gt 0 ] && [ "$entries" -ge "$items" ] && [ "$oom" = "false" ]; then
    pass=true
  else
    failures=$((failures + 1))
  fi

  say "=== $LABEL/$format: HTTP $code, ZIP $(mb "$((zip_bytes / 1024))") MB, $entries entries, peak $(mb "$hwm") MB, ${elapsed}ms, OOMKilled=$oom -> pass=$pass"

  jq -cn \
    --arg format "$format" --arg code "$code" --arg oom "$oom" \
    --argjson items "$items" --argjson zip_bytes "$zip_bytes" \
    --argjson entries "$entries" --argjson elapsed_ms "$elapsed" \
    --argjson rss_kb "$rss" --argjson hwm_kb "$hwm" \
    --argjson floor_kb "$floor_rss" \
    --argjson mem_readable "$mem_readable" --argjson pass "$pass" \
    '{
       format: $format, items: $items, http: $code,
       zip_bytes: $zip_bytes,
       zip_mb: ($zip_bytes / 1048576 * 10 | round / 10),
       zip_entries: $entries,
       died: ($oom != "false"), oom_killed: ($oom == "true"),
       mem_readable: $mem_readable,
       floor_mb: ($floor_kb / 1024 * 10 | round / 10),
       rss_mb: (if $mem_readable then ($rss_kb / 1024 * 10 | round / 10) else null end),
       peak_mb: (if $mem_readable then ($hwm_kb / 1024 * 10 | round / 10) else null end),
       elapsed_ms: $elapsed_ms,
       pass: $pass
     }' >> "$WORK/cases.ndjson"

  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  CONTAINER=""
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
  --argjson failures "$failures" \
  '{
     label: $label, image: $image, kernel: $kernel, bun: $bun,
     machine_mb: $machine_mb, memory_limit_mb: $memory_limit_mb, cpus: $cpus,
     image_cache_max: $image_cache_max,
     failures: $failures,
     cases: .
   }' "$WORK/cases.ndjson" > "$OUT"

cat "$OUT" >&2

# The caller decides whether a failure fails the build — the workflow measures
# the base ref too, where a failure is the defect being reproduced, not a
# regression.
exit 0
