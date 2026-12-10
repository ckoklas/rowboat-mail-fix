cd apps/x
step() { name=$1; shift; echo "### $name"; rc=0; "$@" > /work/logs-$$.tmp 2>&1 || rc=$?; tail -${TAILN:-25} /work/logs-$$.tmp; echo "### $name => exit $rc"; }
step "shared build" npm run shared
step "spaces-client build" npm run spaces-client
step "core build" npm run core
TAILN=60 step "test:core (vitest)" bash -c 'cd packages/core && npx vitest run --maxWorkers=6'
step "typecheck:core" npm run typecheck:core
step "lint" npm run lint
