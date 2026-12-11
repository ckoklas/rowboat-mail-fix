#!/usr/bin/env bash
# Controls for the Harbor compatibility probe's classifier (2026-12-10). Docker-free, offline, about a second.
#   usage: test-harbor-compat.sh
# `compare` decides whether an older Harbor is readable by the new core, so it must flag a response that fails the new schema,
# must not flag a route the older Harbor merely lacks, and must not call a missing result compatible.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PROBE="$HERE/scenarios/harbor-compat-probe.mjs"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
ok()  { echo "PASS  $*"; PASS=$((PASS+1)); }
bad() { echo "FAIL  $*"; FAIL=$((FAIL+1)); }
cmp_() { # cmp_ <description> <expected exit> <expected output fragment> <control json> <other json>
  local d=$1 want=$2 frag=$3
  printf '%s' "$4" > "$TMP/c.json"; printf '%s' "$5" > "$TMP/o.json"
  local out rc; out=$(node "$PROBE" compare "$TMP/c.json" "$TMP/o.json" 2>&1); rc=$?
  if [ "$rc" -eq "$want" ] && { [ -z "$frag" ] || grep -q -- "$frag" <<<"$out"; }; then ok "$d"; else bad "$d (exit $rc, wanted $want; output: $out)"; fi
}
R() { printf '[{"id":"%s","verdict":"%s"%s}]' "$1" "$2" "${3:+,\"detail\":\"$3\"}"; }
cmp_ "both ok: compatible (exit 0)"                              0 "same 1"      "$(R search ok)" "$(R search ok)"
cmp_ "other fails the new schema: BREAKING (exit 1)"             1 "BREAKING"    "$(R search ok)" "$(R search contract-fail 'messages.0.spaceId')"
cmp_ "BREAKING names the cause"                                  1 "spaceId"     "$(R search ok)" "$(R search contract-fail 'messages.0.spaceId')"
cmp_ "other lacks the route (404): absent, reported, not failed" 0 "absent 1"    "$(R searchOrg ok)" "$(R searchOrg not-found)"
cmp_ "control refuses the member (403), other lacks the route: absent" 0 "absent 1" "$(R listSlackImports http-403)" "$(R listSlackImports not-found)"
cmp_ "other answers a different error: DIFFERENT (exit 1)"       1 "DIFFERENT"   "$(R me ok)" "$(R me http-500)"
cmp_ "other has no result for the route: DIFFERENT, never compatible" 1 "DIFFERENT" "$(R me ok)" "[]"
cmp_ "skipped routes are listed as skipped, not as compatible"   0 "skipped 1"   "$(R diff skipped 'needs a query')" "$(R diff ok)"
cmp_ "the same refusal on both Harbors is not a difference, and is NOT counted as validated" 0 "refused 1" "$(R x http-403)" "$(R x http-403)"
cmp_ "…the validated count excludes it" 0 "BOTH Harbors: 0" "$(R x http-403)" "$(R x http-403)"
cmp_ "a validated route is counted as validated" 0 "BOTH Harbors: 1" "$(R x ok)" "$(R x ok)"
cmp_ "the CONTROL answered, but its answer failed its own schema: CONTROL, exit 1 (the run proves nothing)" 1 "CONTROL" "$(R me contract-fail 'id')" "$(R me contract-fail 'id')"
cmp_ "the CONTROL errored (HTTP 500): CONTROL, exit 1" 1 "CONTROL" "$(R me http-500)" "$(R me http-500)"
cmp_ "both answered something that is not JSON: unvalidated, not compatible" 0 "unvalidated 1" "$(R img unvalidated 'not JSON')" "$(R img unvalidated 'not JSON')"
cmp_ "one validated and one not JSON: DIFFERENT, exit 1" 1 "DIFFERENT" "$(R img ok)" "$(R img unvalidated 'not JSON')"
cmp_ "rows are split into GET routes and extra checks" 0 "(1 GET routes + 1 extra checks)" '[{"id":"me","verdict":"ok"},{"id":"search:hits","verdict":"ok","extra":true}]' '[{"id":"me","verdict":"ok"},{"id":"search:hits","verdict":"ok"}]'
printf '#!/usr/bin/env bash\n' > /dev/null
if node "$PROBE" 2>/dev/null; then bad "no mode given: exit 2"; else [ $? -eq 2 ] && ok "no mode given: usage and exit 2" || bad "no mode given: wrong exit"; fi
echo "== the comparison behind protocol-contract-diff.mjs (hand-written fixtures, no zod)"
if out=$(node "$HERE/scenarios/test-contract-diff.mjs" 2>&1); then ok "test-contract-diff.mjs: $(echo "$out" | tail -1)"; else bad "test-contract-diff.mjs: $(echo "$out" | grep -E '^FAIL|RESULT' | head -3 | tr '\n' ' ')"; fi
echo; echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
