#!/usr/bin/env bash
# usage: setup-tree.sh <name> <worktree>   (network ON: installs from the shared pnpm store/registry)
set -euo pipefail
./run.sh "$1" "$2" -- '(cd apps/harbor && pnpm install --frozen-lockfile --prefer-offline >/dev/null && pnpm -r build >/dev/null) && (cd apps/x && pnpm install --frozen-lockfile --prefer-offline 2>&1 | tail -2)'
