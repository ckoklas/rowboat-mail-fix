# Scenario I: unrelated functionality — every existing suite in both workspaces.
export VITEST_MAX_WORKERS=6
step() { name=$1; shift; echo "### $name"; rc=0; "$@" > /work/i-$$.tmp 2>&1 || rc=$?; grep -E "Test Files|Tests |FAIL|✖|error TS|passed|failed" /work/i-$$.tmp | sed 's/\x1b\[[0-9;]*m//g' | tail -${TAILN:-12}; echo "### $name => exit $rc"; }
(cd apps/harbor && step "harbor: typecheck" pnpm -r typecheck && step "harbor: tests" pnpm -r test)
cd apps/x
step "x: npm test (shared, spaces-client, core, client, server, renderer, mobile)" npm test
step "x: npm run typecheck (all packages)" npm run typecheck
step "x: lint" npm run lint
