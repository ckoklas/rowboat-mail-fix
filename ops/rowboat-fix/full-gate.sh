#!/usr/bin/env bash
# usage: full-gate.sh <name> <worktree> [log]   — builds, full core vitest, typecheck, lint (offline)
NAME=$1; WT=$2; LOG=${3:-logs/gate-$NAME.log}
./run.sh "$NAME" "$WT" --offline -- "$(cat gate-steps.sh)" > "$LOG" 2>&1; echo "exit=$?" >> "$LOG"
sed 's/\x1b\[[0-9;]*m//g' "$LOG" | grep "###.*=>\|Test Files\|Tests \|FAIL\|error TS\|✖\|problems\|exit=" 
