# usage: run-tests.sh <name> <worktree> <vitest args...>
NAME=$1; WT=$2; shift 2
./run.sh "$NAME" "$WT" --offline -- "cd apps/x && npm run shared >/dev/null 2>&1 && npm run spaces-client >/dev/null 2>&1; cd packages/core && npx vitest run $*"
