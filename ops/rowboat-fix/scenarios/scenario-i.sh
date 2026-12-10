# Scenario I: unrelated functionality — every existing suite in both workspaces.
# 2026-12-09: the filter below prints nothing for a CLEAN typecheck or lint; its grep exit status (1) used to abort the
# script under `set -e`/pipefail before those steps reported, so it is wrapped. Read every "### … => exit N" line.
export VITEST_MAX_WORKERS=6
step() { name=$1; shift; echo "### $name"; rc=0; "$@" > /work/i-$$.tmp 2>&1 || rc=$?; { grep -E "Test Files|Tests |FAIL|✖|error TS|passed|failed" /work/i-$$.tmp || true; } | sed 's/\x1b\[[0-9;]*m//g' | tail -${TAILN:-12}; echo "### $name => exit $rc"; }
(cd apps/harbor && step "harbor: typecheck" pnpm -r typecheck && step "harbor: tests" pnpm -r test)
cd apps/x
step "x: npm test (shared, spaces-client, core, client, server, renderer, mobile)" npm test
step "x: npm run typecheck (all packages)" npm run typecheck
step "x: lint" npm run lint
