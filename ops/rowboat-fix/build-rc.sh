#!/usr/bin/env bash
# usage: build-rc.sh <repo> <commit> <upstream-base-sha>
# Builds an immutable, commit-tagged candidate image from `git archive` of the
# exact commit (so uncommitted files can never leak in), with the Dockerfile
# taken from the same commit. Does not touch any running container or any image tag it
# did not create (BASE_IMAGE, when set, is pulled and may move that public base tag locally).
#
# Environment (2026-12-09, production-compatible build):
#   DOCKERFILE_REL  Dockerfile path inside the commit (default ops/rowboat-fix/Dockerfile.headless; use
#                   ops/rowboat-fix/Dockerfile.headless-bookworm for the production-compatible image)
#   DOCKERFILE      absolute path override (rarely needed)
#   PLATFORM     target platform (default linux/amd64)
#   BASE_IMAGE   base image TAG for Dockerfile.headless-bookworm; it is pulled for PLATFORM and the build
#                is pinned to its resolved digest (printed), so the base cannot move mid-build
#   TAG_SUFFIX   appended to the image tag (e.g. -bookworm) so variants of one commit never collide
set -euo pipefail
REPO=$1; COMMIT=$2; BASE=$3
FULL=$(git -C "$REPO" rev-parse "$COMMIT^{commit}")
SHORT=${FULL:0:12}
TAG="rowboat-headless-fix:${SHORT}${TAG_SUFFIX:-}"
PLATFORM=${PLATFORM:-linux/amd64}
if docker image inspect "$TAG" >/dev/null 2>&1; then echo "refusing to overwrite existing tag $TAG" >&2; exit 2; fi
CTX=$(mktemp -d)
trap 'rm -rf "$CTX"' EXIT
git -C "$REPO" archive "$FULL" | tar -x -C "$CTX"
DOCKERFILE=${DOCKERFILE:-$CTX/${DOCKERFILE_REL:-ops/rowboat-fix/Dockerfile.headless}}
BASE_ARGS=()
if [ -n "${BASE_IMAGE:-}" ]; then
  grep -q '^ARG BASE_IMAGE' "$DOCKERFILE" || { echo "$DOCKERFILE does not take BASE_IMAGE: the base would NOT be pinned" >&2; exit 2; }
  docker pull --platform "$PLATFORM" "$BASE_IMAGE" >/dev/null
  DIGEST=$(docker image inspect "$BASE_IMAGE" --format '{{index .RepoDigests 0}}')
  echo "base image: $BASE_IMAGE -> $DIGEST"
  BASE_ARGS=(--build-arg "BASE_IMAGE=$DIGEST")
fi
docker build --platform "$PLATFORM" -f "$DOCKERFILE" ${BASE_ARGS[@]+"${BASE_ARGS[@]}"} --build-arg "GIT_SHA=$FULL" --build-arg "UPSTREAM_BASE=$BASE" --label rowboatfix=1 -t "$TAG" "$CTX"
ARCH=$(docker image inspect "$TAG" --format '{{.Os}}/{{.Architecture}}')
[ "$ARCH" = "$PLATFORM" ] || { echo "built $ARCH, expected $PLATFORM" >&2; exit 3; }
docker image inspect "$TAG" --format 'tag={{index .RepoTags 0}} id={{.Id}} arch={{.Os}}/{{.Architecture}} created={{.Created}} size={{.Size}}'
