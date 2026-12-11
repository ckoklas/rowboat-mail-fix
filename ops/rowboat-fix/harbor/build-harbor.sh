#!/usr/bin/env bash
# Builds the OFFICIAL upstream Harbor image from one exact commit with the upstream Dockerfile, unmodified (2026-12-11).
# usage: build-harbor.sh <repo> <commit> [tag]     -> tag defaults to rowboat-harbor-fix:<sha12>
# The commit is exported with `git archive` (no working-tree state, no .git, nothing untracked can enter the image) and its apps/harbor
# is the build context, as the Dockerfile's own header says. Nothing is edited: the revision is recorded with --label, not in a file.
# Target: linux/amd64 (the production architecture). Network is needed for `pnpm install --frozen-lockfile` only.
set -euo pipefail
REPO=$1; COMMIT=$(git -C "$REPO" rev-parse --verify "$2^{commit}")
TAG=${3:-rowboat-harbor-fix:${COMMIT:0:12}}
BASE=node:22-slim
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
git -C "$REPO" archive "$COMMIT" apps/harbor | tar -x -C "$WORK"
git -C "$REPO" show "$COMMIT:apps/harbor/Dockerfile" | cmp - "$WORK/apps/harbor/Dockerfile"   # the exported Dockerfile is the committed one
docker pull --platform linux/amd64 "$BASE" >/dev/null
BASE_DIGEST=$(docker image inspect "$BASE" --format '{{index .RepoDigests 0}}')
docker build --platform linux/amd64 --label rowboatfix=1 \
  --label "org.opencontainers.image.revision=$COMMIT" \
  --label "org.opencontainers.image.title=harbor" \
  --label "org.opencontainers.image.base.name=$BASE_DIGEST" \
  -t "$TAG" "$WORK/apps/harbor"
echo "built $TAG ($(docker image inspect "$TAG" --format '{{.Id}} {{.Architecture}}')) base=$BASE_DIGEST"
