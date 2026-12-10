# The steps of the build/test gate, run inside the container by full-gate.sh, which puts gate-lib.sh in front of this file.
# Every step goes through gate_step, and the last command is gate_finish: the script's exit status is the gate's verdict.
# (Until 2026-12-10 a step's failure was printed but never returned, so this script exited 0 whatever failed.)
cd apps/x
gate_step "shared build" npm run shared
gate_step "spaces-client build" npm run spaces-client
gate_step "core build" npm run core
GATE_TAIL=60 gate_step "test:core (vitest)" bash -c 'cd packages/core && npx vitest run --maxWorkers=6'
gate_step "typecheck:core" npm run typecheck:core
gate_step "lint" npm run lint
gate_finish
