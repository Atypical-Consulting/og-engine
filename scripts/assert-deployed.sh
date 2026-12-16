#!/usr/bin/env bash
#
# assert-deployed.sh — two questions about production, one file.
#
#   scripts/assert-deployed.sh <artifact-sha> <fix-file> [<fix-file>...]
#       "is artifact X actually live?"  — a code-identity claim about a past
#       merge. Implements the "Deployed-claim verification rule (v3)"
#       (document on ATY-308). Hand-typing those steps got the artifact wrong
#       twice in one night and the fix-file pairing wrong once more, so this is
#       the command. v3 prohibits hand-running them.
#
#       The artifact is a pull request's merge_commit_sha — the hash on the
#       target branch. Never a branch head, never a hash quoted in a card or a
#       comment.
#
#   scripts/assert-deployed.sh --preflight
#       "may I merge right now?" — a liveness claim about the present. Asserts
#       that production is serving the tip of the target branch, so no deploy
#       is in flight. The default mode never compares those two values: step 2
#       passes happily while production is many commits behind HEAD, provided
#       the artifact is old enough. Three merges on dev carried a false "equal
#       to dev HEAD, so no deploy was in flight" clause because nothing
#       actually did the comparison. This mode does it.
#
# Exit codes (both modes)
#   0  the claim holds
#   1  the claim is false
#   2  cannot verify — /health unreachable, sha unknown locally, stale clone,
#                  fetch failed, or (default mode) no fix file named.
#                  Never reported as a failure: the claim is unproven, not false.

set -uo pipefail

HEALTH_URL="${HEALTH_URL:-https://og-engine.com/health}"
TARGET_REF="${TARGET_REF:-origin/dev}"
FETCH_REMOTE="${FETCH_REMOTE:-origin}"
FETCH_BRANCH="${FETCH_BRANCH:-dev}"

die_unverifiable() {
  printf 'CANNOT VERIFY: %s\n' "$1" >&2
  exit 2
}

usage() {
  printf 'usage: %s <artifact-sha> <fix-file> [<fix-file>...]\n' "$0" >&2
  printf '       %s --preflight\n' "$0" >&2
  printf '  <artifact-sha>  the PR merge_commit_sha, not a branch head\n' >&2
  printf '  <fix-file>      a file the fix created or rewrote (repo-relative).\n' >&2
  printf '                  At least one is required.\n' >&2
  printf '  --preflight     no arguments: assert production is serving the tip\n' >&2
  printf '                  of %s before you press merge.\n' "$TARGET_REF" >&2
}

# Read build.commit out of /health and resolve it in this clone.
# Shared by both modes: the deployed sha is read the same way for either
# question, and an unreadable /health is exit 2 for either question.
read_deployed_full() {
  local body deployed
  body="$(curl -fsS --max-time 15 "$HEALTH_URL")" || die_unverifiable \
    "could not read $HEALTH_URL"

  deployed="$(printf '%s' "$body" \
    | grep -o '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]\{7,40\}"' \
    | head -n 1 \
    | grep -o '[0-9a-f]\{7,40\}')"
  [ -n "$deployed" ] || die_unverifiable "no build.commit in the $HEALTH_URL payload"

  git rev-parse --verify --quiet "${deployed}^{commit}" || die_unverifiable \
    "deployed ref $deployed is unknown in this clone — it is newer than your fetch.
  Run: git fetch $FETCH_REMOTE --prune"
}

# --- mode: --preflight — may I merge right now? ------------------------------
# Two states fail this check and it deliberately does not try to tell them
# apart: a deploy still in flight, and a last deploy that failed. Both are
# correctly non-mergeable, so conflating them errs in the safe direction.
preflight() {
  # The fetch is the load-bearing line, not a convenience. A stale origin/dev
  # reproduces the exact bug this mode exists to catch, one layer down: clone
  # stale at P, production serving P, real HEAD at H — both resolve, the
  # comparison reads equal, and the verdict is a false clear. A fetch failure
  # is exit 2, because an unfetched ref cannot prove anything either way.
  printf 'fetching : %s %s --prune\n' "$FETCH_REMOTE" "$FETCH_BRANCH"
  git fetch "$FETCH_REMOTE" "$FETCH_BRANCH" --prune >/dev/null 2>&1 || die_unverifiable \
    "git fetch $FETCH_REMOTE $FETCH_BRANCH --prune failed. Without it the local
  ref may be stale, and a stale ref compares equal to a stale production."

  # HEAD is read here, in the same invocation as the comparison, never taken
  # from a sha the caller named earlier. A sha quoted from an earlier step is
  # how the false clauses got written in the first place.
  local head_full
  head_full="$(git rev-parse --verify --quiet "${TARGET_REF}^{commit}")" || die_unverifiable \
    "$TARGET_REF does not exist in this clone. Run: git fetch $FETCH_REMOTE --prune"

  local deployed_full
  deployed_full="$(read_deployed_full)" || exit $?

  local deployed_short head_short behind ahead
  deployed_short="$(git rev-parse --short "$deployed_full")"
  head_short="$(git rev-parse --short "$head_full")"
  behind="$(git rev-list --count "$deployed_full..$head_full")"
  ahead="$(git rev-list --count "$head_full..$deployed_full")"

  printf 'deployed : %s  %s\n' "$deployed_short" "$(git log -1 --format=%s "$deployed_full")"
  printf 'head     : %s  %s  (%s)\n' "$head_short" "$(git log -1 --format=%s "$head_full")" "$TARGET_REF"
  printf 'gap      : %s commit(s) on %s not deployed, %s deployed commit(s) not on %s\n' \
    "$behind" "$TARGET_REF" "$ahead" "$TARGET_REF"
  printf 'checked  : %s\n\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  if [ "$deployed_full" = "$head_full" ]; then
    printf 'CLEAR: production is serving %s, the tip of %s. Nothing in flight.\n' \
      "$deployed_short" "$TARGET_REF"
    printf 'This is a liveness claim about right now. It expires the moment\n'
    printf 'someone else merges — re-run it, do not quote it.\n'
    exit 0
  fi

  if [ "$behind" -gt 0 ]; then
    printf 'Undeployed commits on %s:\n' "$TARGET_REF"
    git log --format='  %h %s' "$deployed_full..$head_full" | head -n 20
    printf '\n'
  fi

  printf 'IN FLIGHT OR LAST DEPLOY FAILED — do not merge.\n'
  printf 'Production serves %s; %s is at %s. This mode cannot tell a deploy\n' \
    "$deployed_short" "$TARGET_REF" "$head_short"
  printf 'still running apart from one that failed, and does not try to: both\n'
  printf 'are non-mergeable, so it reports them together rather than guessing.\n'
  printf 'Wait for /health to report %s, then re-run.\n' "$head_short"
  exit 1
}

if [ "${1:-}" = "--preflight" ]; then
  shift
  if [ $# -gt 0 ]; then
    printf 'REFUSED: --preflight takes no arguments, got: %s\n' "$*" >&2
    printf '  It reads HEAD itself, in this invocation. A sha passed in from an\n' >&2
    printf '  earlier step is the bug, not the input.\n' >&2
    usage
    exit 2
  fi
  preflight
fi

if [ $# -lt 1 ]; then
  usage
  exit 2
fi

ARTIFACT_ARG="$1"
shift
FIX_FILES=("$@")

# --- guard: refuse anything that is not a hash -------------------------------
# A branch name resolves perfectly well with rev-parse, and that is exactly the
# mistake this script exists to stop. Only a hex sha is accepted as an artifact.
if ! printf '%s' "$ARTIFACT_ARG" | grep -Eq '^[0-9a-f]{7,40}$'; then
  printf 'REFUSED: "%s" is not a commit sha.\n' "$ARTIFACT_ARG" >&2
  printf '  The artifact of a deployed claim is the PR merge_commit_sha, a hex\n' >&2
  printf '  hash of 7-40 chars. A branch, a tag or HEAD moves; a claim made\n' >&2
  printf '  against a moving ref proves nothing.\n' >&2
  printf '  gh pr view <N> --json mergeCommit -q .mergeCommit.oid\n' >&2
  exit 2
fi

# --- guard: refuse a verdict with nothing to verify --------------------------
# Steps 4 and 5 are the only assertions that read the artifact's own content.
# With no fix file the loop does not run, both are skipped in silence, and the
# verdict rests on reachability alone — which is the weak claim this script
# exists to replace, reachable from its laziest invocation. Refuse it the same
# way a branch head is refused: an unprovable claim exits 2, not 0.
if [ $# -eq 0 ]; then
  printf 'REFUSED: no fix file named, so there is nothing to verify.\n' >&2
  printf '  Reachability alone (steps 2-3) does not distinguish the artifact\n' >&2
  printf '  from any other commit in its history. Name a file the fix created\n' >&2
  printf '  or rewrote, so steps 4-5 can read the diff the artifact carried.\n' >&2
  printf '  For a bare ancestry check during a deploy watch, this script is\n' >&2
  printf '  the wrong tool — use:\n' >&2
  printf '    git merge-base --is-ancestor %s "$(git rev-parse %s)"\n' \
    "$ARTIFACT_ARG" "$TARGET_REF" >&2
  usage
  exit 2
fi

ARTIFACT="$(git rev-parse --verify --quiet "${ARTIFACT_ARG}^{commit}")" || die_unverifiable \
  "$ARTIFACT_ARG is not a commit in this clone. Run: git fetch origin --prune"
ARTIFACT_SHORT="$(git rev-parse --short "$ARTIFACT")"
ARTIFACT_SUBJECT="$(git log -1 --format=%s "$ARTIFACT")"

git rev-parse --verify --quiet "${TARGET_REF}^{commit}" >/dev/null || die_unverifiable \
  "$TARGET_REF does not exist in this clone. Run: git fetch origin --prune"

# --- step 1: what is actually deployed ---------------------------------------
# NOTE: this mode prints deployed and target three lines apart and never
# compares them, by design — it answers "is artifact X live?", not "may I merge
# right now?". For the latter, use --preflight.
DEPLOYED_FULL="$(read_deployed_full)" || exit $?

printf 'artifact : %s  %s\n' "$ARTIFACT_SHORT" "$ARTIFACT_SUBJECT"
printf 'deployed : %s  %s\n' "$(git rev-parse --short "$DEPLOYED_FULL")" "$(git log -1 --format=%s "$DEPLOYED_FULL")"
printf 'target   : %s  (%s)\n' "$TARGET_REF" "$(git rev-parse --short "$TARGET_REF")"
printf 'checked  : %s\n\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

FAILED=0

# --- step 2: reachable from the deployed ref ---------------------------------
if git merge-base --is-ancestor "$ARTIFACT" "$DEPLOYED_FULL"; then
  printf 'PASS  reachable from the deployed ref\n'
else
  printf 'FAIL  not reachable from the deployed ref (%s)\n' "$(git rev-parse --short "$DEPLOYED_FULL")"
  FAILED=1
fi

# --- step 3: landed on the target branch -------------------------------------
if git merge-base --is-ancestor "$ARTIFACT" "$TARGET_REF"; then
  printf 'PASS  landed on %s\n' "$TARGET_REF"
else
  FAILED=1
  printf 'FAIL  %s is not an ancestor of %s — it never landed under this hash.\n' \
    "$ARTIFACT_SHORT" "$TARGET_REF"
  printf '      This is NOT a revert. A squash or rebase merge rewrites the\n'
  printf '      branch commit; the hash that landed is the PR merge_commit_sha.\n'
  # Best-effort, data-derived: who on the target branch carries this subject?
  LANDED="$(git log --format='%h %s' --fixed-strings --grep="$ARTIFACT_SUBJECT" "$TARGET_REF" | head -n 3)"
  if [ -n "$LANDED" ]; then
    printf '      Candidate landed artifact (same subject on %s):\n' "$TARGET_REF"
    printf '        %s\n' "$LANDED"
  fi
fi

# --- step 4: the artifact's own diff actually contains the fix's files -------
# Asked as "git log -1 <A> -- <file>", this is the wrong question: it answers
# "did this path exist anywhere in A's history", which is true for every file in
# the tree. A docs merge paired with the funnel fix's file passed, quoting the
# funnel fix's own hash as the evidence. Ask A's own diff instead.
#
# -m --first-parent is load-bearing, not decoration: without it diff-tree emits
# nothing for a merge commit, so a merge-commit landing false-FAILs. With it,
# the merge is diffed against its first parent, which is what "what did this
# landing bring onto the target branch" means.
#
# --- step 5: nothing has touched those files since ---------------------------
# Asked as "is the artifact the top entry of git log <R> -- <file>", this is
# wrong for a merge-commit landing: history simplification drops the merge and
# the path is topped by the branch commit it carried. Asked as a range instead,
# it holds for squash and merge landings alike, and it is the same claim.
for file in ${FIX_FILES+"${FIX_FILES[@]}"}; do
  own="$(git diff-tree --no-commit-id --name-only -r -m --first-parent "$ARTIFACT" -- "$file")"
  if [ -z "$own" ]; then
    printf 'FAIL  %s: the artifact does not touch this path — wrong fix-file argument.\n' "$file"
    printf '      Name a file the fix itself created or rewrote.\n'
    FAILED=1
    continue
  fi

  since=()
  while IFS= read -r line; do since+=("$line"); done < <(git log --format='%h %s' "$ARTIFACT..$DEPLOYED_FULL" -- "$file")
  if [ "${#since[@]}" -eq 0 ]; then
    # Never quote the last-touching commit here. It can belong to someone else,
    # and a borrowed hash is what made the false PASS read as well-evidenced.
    printf 'PASS  %s: written by the artifact, nothing since\n' "$file"
  else
    printf 'FAIL  %s: %d commit(s) touched it on the deployed ref that the artifact\n' \
      "$file" "${#since[@]}"
    printf '      does not contain — read them:\n'
    printf '        %s\n' "${since[@]}"
    FAILED=1
  fi
done

# --- step 6: anyone citing this hash? read the hits, never fail on them ------
mentions=()
while IFS= read -r line; do mentions+=("$line"); done < <(git log --format='%h %s' --grep="$ARTIFACT_SHORT" "$DEPLOYED_FULL")
if [ "${#mentions[@]}" -gt 0 ]; then
  printf '\nNOTE  %d commit(s) on the deployed ref mention %s. A count is not a\n' \
    "${#mentions[@]}" "$ARTIFACT_SHORT"
  printf '      verdict — a correctly landed fix routinely cites its own hash in\n'
  printf '      a rollback note. Read them:\n'
  printf '        %s\n' "${mentions[@]}"
fi

printf '\n'
if [ "$FAILED" -eq 0 ]; then
  printf 'DEPLOYED: %s is live at %s.\n' "$ARTIFACT_SHORT" "$(git rev-parse --short "$DEPLOYED_FULL")"
  printf 'This is a code-identity claim. It does not prove the behaviour still\n'
  printf 'works — that needs a request through the running service.\n'
  exit 0
fi

printf 'NOT DEPLOYED as %s. See the FAIL lines above.\n' "$ARTIFACT_SHORT"
exit 1
