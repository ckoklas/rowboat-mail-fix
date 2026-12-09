#!/usr/bin/env bash
# Usage: run.sh <tree-name> <worktree-path> [--offline] -- <shell command run in /work/<tree-name>>
# Syncs the host worktree (read-only bind) into the project-scoped volume, then
# runs the command in a throwaway, resource-limited container. --offline uses
# --network none (for tests after deps are installed). No Docker socket, no
# privileged mode, no production mounts.
set -euo pipefail
NAME=$1; SRC=$2; shift 2
NET=bridge
if [ "${1:-}" = "--offline" ]; then NET=none; shift; fi
[ "${1:-}" = "--" ] && shift
IMAGE=${ROWBOATFIX_IMAGE:-rowboatfix-dev:node22}
VOL=${ROWBOATFIX_VOLUME:-rowboatfix_work}
CPUS=${ROWBOATFIX_CPUS:-8}
MEM=${ROWBOATFIX_MEM:-12g}
CMD="$*"
exec docker run --rm --name "rowboatfix-run-$NAME-$$" \
  --network "$NET" --cpus "$CPUS" --memory "$MEM" \
  --label rowboatfix=1 \
  -v "$SRC":/src:ro -v "$VOL":/work \
  "$IMAGE" bash -euo pipefail -c "
    mkdir -p /work/home /work/$NAME
    rsync -a --delete --exclude node_modules --exclude dist --exclude dist-headless --exclude .git /src/ /work/$NAME/
    cd /work/$NAME
    $CMD
  "
