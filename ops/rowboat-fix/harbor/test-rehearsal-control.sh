#!/usr/bin/env bash
# Negative control for the migration rehearsal (2026-12-11): it must FAIL (non-zero exit AND named FAIL lines) when its "release in use" is the candidate
# itself, because that baseline already contains the nine pending migrations. A rehearsal that passed on this would be comparing nothing.
# usage: test-rehearsal-control.sh <tree> <worktree>
set -uo pipefail
cd "$(dirname "$0")"
OUT=$(mktemp); trap 'rm -f "$OUT"' EXIT
SCALE=2000 ./rehearsal.sh "$1" "$2" "$1" /work/ctl-report.json > "$OUT" 2>&1; rc=$?
fails=$(grep -c '^FAIL' "$OUT")
if [ "$rc" -ne 0 ] && [ "$fails" -ge 3 ] && grep -q '^FAIL  none of the nine pending migrations is in the baseline ledger' "$OUT"; then echo "PASS  the rehearsal fails on a baseline that already has the pending migrations (exit $rc, $fails FAIL lines)"; exit 0; fi
echo "FAIL  the rehearsal did not fail as it must (exit $rc, $fails FAIL lines)"; tail -20 "$OUT"; exit 1
