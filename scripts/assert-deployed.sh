#!/usr/bin/env bash
#
# assert-deployed.sh — is this artifact actually live in production?
#
#   scripts/assert-deployed.sh <artifact-sha> <fix-file> [<fix-file>...]
#
# Implements the "Deployed-claim verification rule (v3)" (document on ATY-308).
# Hand-typing those steps got the artifact wrong twice in one night and the
# fix-file pairing wrong once more, so this is the command. v3 prohibits
# hand-running them.
#
# The artifact is a pull request's merge_commit_sha — the hash on the target
# branch. Never a branch head, never a hash quoted in a card or a comment.
#
# Exit codes
#   0  deployed  — artifact is reachable from the deployed ref and from the
#                  target branch, every named fix file is in the artifact's own
#                  diff, and nothing has touched those files since
#   1  not deployed — one of those assertions failed
#   2  cannot verify — no fix file named, /health unreachable, sha unknown
#                  locally, stale clone.
#                  Never reported as a failure: the claim is unproven, not false.

set -uo pipefail

HEALTH_URL="${HEALTH_URL:-https://og-engine.fly.dev/health}"
TARGET_REF="${TARGET_REF:-origin/dev}"

die_unverifiable() {
  printf 'CANNOT VERIFY: %s\n' "$1" >&2
  exit 2
}

usage() {
  printf 'usage: %s <artifact-sha> <fix-file> [<fix-file>...]\n' "$0" >&2
  printf '  <artifact-sha>  the PR merge_commit_sha, not a branch head\n' >&2
  printf '  <fix-file>      a file the fix created or rewrote (repo-relative).\n' >&2
  printf '                  At least one is required.\n' >&2
}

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
HEALTH_BODY="$(curl -fsS --max-time 15 "$HEALTH_URL")" || die_unverifiable \
  "could not read $HEALTH_URL"

DEPLOYED="$(printf '%s' "$HEALTH_BODY" \
  | grep -o '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]\{7,40\}"' \
  | head -n 1 \
  | grep -o '[0-9a-f]\{7,40\}')"
[ -n "$DEPLOYED" ] || die_unverifiable "no build.commit in the $HEALTH_URL payload"

DEPLOYED_FULL="$(git rev-parse --verify --quiet "${DEPLOYED}^{commit}")" || die_unverifiable \
  "deployed ref $DEPLOYED is unknown in this clone — it is newer than your fetch.
  Run: git fetch origin --prune"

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
