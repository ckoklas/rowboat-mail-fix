#!/usr/bin/env bash
# usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]
#
# The overall release gate of a candidate commit: (1) the build/test/typecheck/lint gate (full-gate.sh), (2) the candidate
# image build (build-rc.sh), (3) a check that the built image carries that commit, and (4) the smoke lifecycle of that image
# (rc-smoke.sh). It exits 0 ONLY if every mandatory step passed. A failing, unstartable or killed step fails the gate; a smoke
# step that cannot run because the image did not build counts as a FAILURE, never as a skip. Every step is reported even when
# an earlier one failed.
# (Until 2026-12-10 there was no such command: the gate was a hand-run sequence whose first link returned 0 whatever failed.)
#
# The gate tests ONE thing, so it refuses to run on anything else: <worktree> must be a git checkout whose HEAD is <commit> with
# no modified, deleted or untracked file. (full-gate.sh tests the working tree and build-rc.sh builds `git archive <commit>`:
# without this check a gate could pass on one tree and ship another.)
#
# It builds and runs only what the existing scripts build and run: a commit-pinned image from `git archive`, an offline
# container, a disposable volume, synthetic data. It touches no production system and no running container.
#
# Environment (the defaults are the generic production-compatible recipe of this directory):
#   DOCKERFILE_REL   default ops/rowboat-fix/Dockerfile.headless-bookworm (the Debian 12 image rc-smoke.sh requires)
#   TAG_SUFFIX       default -bookworm; the default image tag is rowboat-headless-fix:<sha12><suffix>, which is what build-rc.sh tags
#   GATE_IMAGE_TAG   the tag the build produces and the smoke test runs (a deployment's own recipe sets it)
#   SMOKE_ARGS       words passed to the smoke script before the tag (default "--health compose", the production profile)
#   GATE_FULL_GATE, GATE_BUILD, GATE_SMOKE   replace the three step commands (a deployment's own build recipe and smoke
#                    script, kept outside the repository, plug in here; test-release-gate.sh uses them for stubs).
#                    GATE_BUILD is called as `<cmd> <repo> <commit> <base>`, GATE_SMOKE as `<cmd> <SMOKE_ARGS> <tag>`.
#   GATE_IMAGE_REVISION_CMD   a command that prints the revision label of the image tag given as its argument (default: docker
#                    image inspect, the org.opencontainers.image.revision label)
#   BASE_IMAGE, PLATFORM   passed through to build-rc.sh
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=gate-lib.sh
. "$HERE/gate-lib.sh"

USAGE="usage: release-gate.sh <repo> <commit> <upstream-base-sha> <worktree> <tree-name> [log]"
REPO=${1:?$USAGE}
COMMIT=${2:?$USAGE}
BASE=${3:?$USAGE}
WT=${4:?$USAGE}
NAME=${5:?$USAGE}
LOG=${6:-logs/release-gate-$NAME.log}

FULL_GATE=${GATE_FULL_GATE:-$HERE/full-gate.sh}
BUILD=${GATE_BUILD:-$HERE/build-rc.sh}
SMOKE=${GATE_SMOKE:-$HERE/rc-smoke.sh}
export DOCKERFILE_REL=${DOCKERFILE_REL:-ops/rowboat-fix/Dockerfile.headless-bookworm}
export TAG_SUFFIX=${TAG_SUFFIX--bookworm}

image_revision() { # image_revision <tag>
  if [ -n "${GATE_IMAGE_REVISION_CMD:-}" ]; then "$GATE_IMAGE_REVISION_CMD" "$1"
  else docker image inspect "$1" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'; fi
}
refuse() { echo "### $1"; echo "### GATE FAIL: $1"; exit 1; }

# The commit must resolve: a typo must fail the gate, not gate some other commit.
FULL=$(git -C "$REPO" rev-parse --verify -q "$COMMIT^{commit}") || refuse "commit $COMMIT is not in $REPO"
# The tree that is tested must be the commit that is built, untouched.
WT_HEAD=$(git -C "$WT" rev-parse --verify -q HEAD 2>/dev/null) || refuse "the tested tree $WT is not a git checkout"
[ "$WT_HEAD" = "$FULL" ] || refuse "the tested tree is at ${WT_HEAD:0:12}, not at the commit being built (${FULL:0:12})"
DIRTY=$(git -C "$WT" status --porcelain --untracked-files=all 2>/dev/null | head -3)
[ -z "$DIRTY" ] || refuse "the tested tree has uncommitted or untracked files (it would not be the commit that is built): $(echo "$DIRTY" | tr '\n' ' ')"

TAG=${GATE_IMAGE_TAG:-rowboat-headless-fix:${FULL:0:12}${TAG_SUFFIX}}
echo "release gate for $FULL (base $BASE), image tag $TAG"

gate_step "build, test, typecheck and lint gate" "$FULL_GATE" "$NAME" "$WT" "$LOG"
FAILED_BEFORE=${#GATE_FAILED[@]}
gate_step "candidate image build" "$BUILD" "$REPO" "$FULL" "$BASE"
if [ "${#GATE_FAILED[@]}" -gt "$FAILED_BEFORE" ]; then
  gate_fail "image carries the commit" "the candidate image did not build"
  gate_fail "smoke lifecycle" "the candidate image did not build, so it cannot be smoke-tested"
else
  REV=$(image_revision "$TAG" 2>&1)
  echo "### image carries the commit"
  echo "image $TAG revision label: ${REV:-<none>}"
  GATE_STEPS_RUN=$((GATE_STEPS_RUN + 1))
  if [ "$REV" = "$FULL" ]; then
    echo "### image carries the commit => exit 0"
    # shellcheck disable=SC2086  # SMOKE_ARGS is a list of words by design
    GATE_TAIL=40 gate_step "smoke lifecycle (${SMOKE_ARGS:---health compose})" "$SMOKE" ${SMOKE_ARGS:---health compose} "$TAG"
  else
    echo "### image carries the commit => exit 1"
    GATE_FAILED+=("image carries the commit (label '${REV:-none}', wanted ${FULL:0:12})")
    gate_fail "smoke lifecycle" "the image under test does not carry the commit being gated"
  fi
fi
gate_finish
