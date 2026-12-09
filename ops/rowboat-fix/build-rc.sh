#!/usr/bin/env bash
# usage: build-rc.sh <repo> <commit> <upstream-base-sha>
# Builds an immutable, commit-tagged candidate image from `git archive` of the
# exact commit (so uncommitted files can never leak in), with the Dockerfile
# taken from the same commit. Does not touch any running container or tag.
set -euo pipefail
REPO=$1; COMMIT=$2; BASE=$3
FULL=$(git -C "$REPO" rev-parse "$COMMIT^{commit}")
SHORT=${FULL:0:12}
TAG="rowboat-headless-fix:${SHORT}"
if docker image inspect "$TAG" >/dev/null 2>&1; then echo "refusing to overwrite existing tag $TAG" >&2; exit 2; fi
CTX=$(mktemp -d)
trap 'rm -rf "$CTX"' EXIT
git -C "$REPO" archive "$FULL" | tar -x -C "$CTX"
DOCKERFILE=${DOCKERFILE:-$CTX/ops/rowboat-fix/Dockerfile.headless}
docker build -f "$DOCKERFILE" --build-arg "GIT_SHA=$FULL" --build-arg "UPSTREAM_BASE=$BASE" --label rowboatfix=1 -t "$TAG" "$CTX"
docker image inspect "$TAG" --format 'tag={{index .RepoTags 0}} id={{.Id}} created={{.Created}} size={{.Size}}'
