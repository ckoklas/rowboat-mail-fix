#!/usr/bin/env bash
# usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]
#
# The overall release gate of a candidate commit: (1) the build/test/typecheck/lint gate (full-gate.sh), (2) the candidate
# image build (build-rc.sh) and (3) the smoke lifecycle of that image (rc-smoke.sh). It exits 0 ONLY if every mandatory step
# passed. A failing, unstartable or killed step fails the gate; a smoke step that cannot run because the image did not build
# counts as a FAILURE, never as a skip. Every step is reported even when an earlier one failed.
# (Until 2026-12-10 there was no such command: the gate was a hand-run sequence whose first link returned 0 whatever failed.)
#
# It builds and runs only what the existing scripts build and run: a commit-pinned image from `git archive`, an offline
# container, a disposable volume, synthetic data. It touches no production system and no running container.
#
# Environment (the defaults are the generic recipe of this directory):
#   GATE_IMAGE_TAG   the tag the build produces and the smoke test runs (default rowboat-headless-fix:<sha12>$TAG_SUFFIX,
#                    which is what build-rc.sh tags)
#   SMOKE_ARGS       words passed to the smoke script before the tag (default "--health compose", the production profile)
#   GATE_FULL_GATE, GATE_BUILD, GATE_SMOKE   replace the three step commands (a deployment's own build recipe and smoke
#                    script, kept outside the repository, plug in here; test-release-gate.sh uses them for stubs).
#                    GATE_BUILD is called as `<cmd> <repo> <commit> <base>`, GATE_SMOKE as `<cmd> <SMOKE_ARGS> <tag>`.
#   DOCKERFILE_REL, BASE_IMAGE, TAG_SUFFIX, PLATFORM   passed through to build-rc.sh
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=gate-lib.sh
. "$HERE/gate-lib.sh"

REPO=${1:?usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]}
COMMIT=${2:?usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]}
BASE=${3:?usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]}
WT=${4:?usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]}
NAME=${5:?usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]}
LOG=${6:-logs/release-gate-$NAME.log}

FULL_GATE=${GATE_FULL_GATE:-$HERE/full-gate.sh}
BUILD=${GATE_BUILD:-$HERE/build-rc.sh}
SMOKE=${GATE_SMOKE:-$HERE/rc-smoke.sh}

# The commit must resolve: a typo must fail the gate, not gate some other commit.
if ! FULL=$(git -C "$REPO" rev-parse --verify -q "$COMMIT^{commit}"); then
  echo "### commit $COMMIT is not in $REPO"; echo "### GATE FAIL: unknown commit"; exit 1
fi
TAG=${GATE_IMAGE_TAG:-rowboat-headless-fix:${FULL:0:12}${TAG_SUFFIX:-}}
echo "release gate for $FULL (base $BASE), image tag $TAG"

gate_step "build, test, typecheck and lint gate" "$FULL_GATE" "$NAME" "$WT" "$LOG"
BUILD_FAILED=${#GATE_FAILED[@]}
gate_step "candidate image build" "$BUILD" "$REPO" "$FULL" "$BASE"
if [ "${#GATE_FAILED[@]}" -gt "$BUILD_FAILED" ]; then
  gate_fail "smoke lifecycle" "the candidate image did not build, so it cannot be smoke-tested"
else
  # shellcheck disable=SC2086  # SMOKE_ARGS is a list of words by design
  GATE_TAIL=40 gate_step "smoke lifecycle (${SMOKE_ARGS:---health compose})" "$SMOKE" ${SMOKE_ARGS:---health compose} "$TAG"
fi
gate_finish
