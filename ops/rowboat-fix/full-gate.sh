#!/usr/bin/env bash
# usage: full-gate.sh <name> <worktree> [log]   — builds, full core vitest, typecheck, lint (offline, throwaway container)
#
# Exits 0 ONLY if the gate passed: the container exited 0 AND the log carries the gate's own PASS line (with this run's nonce)
# AND no step reported a non-zero exit. Anything else — a failing step, a container that never started, a steps file that
# stopped early, a forged line — exits 1. (Before 2026-12-10 this script exited with the status of a final `grep` over the log,
# and the container always exited 0, so a failing typecheck or lint could produce a "successful" gate.)
#
# Other step lists run through the same wrapper: GATE_STEPS_FILE=scenarios/scenario-i.sh ./full-gate.sh …
# GATE_RUN_SH replaces run.sh; only test-release-gate.sh uses it (to run the steps without Docker).
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NAME=${1:?usage: full-gate.sh <name> <worktree> [log]}
WT=${2:?usage: full-gate.sh <name> <worktree> [log]}
LOG=${3:-logs/gate-$NAME.log}
RUN=${GATE_RUN_SH:-$HERE/run.sh}
STEPS=${GATE_STEPS_FILE:-$HERE/gate-steps.sh}

fail() { echo "RELEASE GATE: FAIL ($1)"; exit 1; }
mkdir -p "$(dirname "$LOG")" || fail "cannot create the log directory"
NONCE="$(date +%s%N)-$RANDOM-$$"
SCRIPT="GATE_NONCE=$NONCE"$'\n'"$(cat "$HERE/gate-lib.sh" "$STEPS")" || fail "cannot read the gate steps"
[ -s "$STEPS" ] || fail "the steps file is empty: $STEPS"

"$RUN" "$NAME" "$WT" --offline -- "$SCRIPT" > "$LOG" 2>&1
rc=$?
echo "container-exit=$rc" >> "$LOG"
sed 's/\x1b\[[0-9;]*m//g' "$LOG" | grep -E '^###|Test Files|Tests |FAIL|error TS|✖|problems|container-exit=' || true

[ "$rc" -eq 0 ] || fail "container exit $rc; see $LOG"
grep -q "^### GATE PASS \[$NONCE\]: " "$LOG" || fail "no PASS line from the gate itself; see $LOG"
! grep -q -E '^### GATE FAIL|^### .* => exit [1-9][0-9]*$|^### .* => not run:' "$LOG" || fail "a step failed; see $LOG"
echo "RELEASE GATE: PASS"
