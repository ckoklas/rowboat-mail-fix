# Scenario I: unrelated functionality — every existing suite in both workspaces.
# Run it through the gate wrapper so that its verdict is fail-closed:
#   GATE_STEPS_FILE=scenarios/scenario-i.sh ./full-gate.sh <name> <worktree> [log]
# gate-lib.sh is put in front of this file by the wrapper. The steps run in THIS shell (never in a subshell: a failure counted
# in a subshell would be lost), every one is reported, and the last command is gate_finish (2026-12-10).
export VITEST_MAX_WORKERS=6
export GATE_FILTER="Test Files|Tests |FAIL|✖|error TS|passed|failed"
export GATE_TAIL=80
cd apps/harbor
gate_step "harbor: typecheck" pnpm -r typecheck
gate_step "harbor: tests" pnpm -r test
cd ../x
gate_step "x: npm test (shared, spaces-client, core, client, server, renderer, mobile)" npm test
gate_step "x: npm run typecheck (all packages)" npm run typecheck
gate_step "x: lint" npm run lint
gate_finish
