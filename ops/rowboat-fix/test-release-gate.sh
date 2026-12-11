#!/usr/bin/env bash
# Negative controls for the release gate (2026-12-10): an intentionally failing mandatory step must NOT produce a successful gate.
#   usage: test-release-gate.sh        (bash only: no Docker, no network, no repository checkout; about 30 seconds)
#
# It tests the GATE TOOLING, not Rowboat. The real gate-steps.sh, scenarios/scenario-i.sh, full-gate.sh and release-gate.sh run
# unmodified, in a scratch tree, with `npm`, `npx` and `pnpm` replaced by shims that fail on demand and a local stand-in for
# run.sh (it runs the script text with the container's shell options, `bash -euo pipefail -c`). Nothing outside the scratch
# directory is touched.
#
# Each section pairs a case that MUST pass with the cases that must fail, so a gate that always failed (or always passed)
# is caught too. The first section reproduces the defect itself with the legacy runner, to show that the harness can see it.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
ok()  { echo "PASS  $*"; PASS=$((PASS+1)); }
bad() { echo "FAIL  $*"; FAIL=$((FAIL+1)); }
yes_() { local d=$1; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }   # must succeed
no_()  { local d=$1; shift; if "$@"; then bad "$d"; else ok "$d"; fi; }   # must FAIL
has()  { grep -q -- "$1" "$2"; }

mkdir -p "$TMP/bin" "$TMP/tree/apps/x/packages/core" "$TMP/tree/apps/harbor" "$TMP/logs"

# --- the fakes ------------------------------------------------------------------------------------------------------
# npm: `npm run <script>` fails when <script> is in FAIL_STEPS; `npm test` is the script "test".
cat > "$TMP/bin/npm" <<'EOF'
#!/usr/bin/env bash
key=${2:-$1}
echo "npm $*" >> "${INVOCATIONS:-/dev/null}"
echo "fake npm $*"
case " ${FAIL_STEPS:-} " in *" $key "*) echo "fake npm: $key failed"; exit 1 ;; esac
exit 0
EOF
# npx vitest …: fails when "vitest" is in FAIL_STEPS.
cat > "$TMP/bin/npx" <<'EOF'
#!/usr/bin/env bash
echo "npx $*" >> "${INVOCATIONS:-/dev/null}"
echo "fake npx $*"
case " ${FAIL_STEPS:-} " in *" $1 "*) echo "fake npx: $1 failed"; exit 1 ;; esac
exit 0
EOF
# pnpm -r <script>: fails when <script> is in FAIL_PNPM.
cat > "$TMP/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "pnpm $*" >> "${INVOCATIONS:-/dev/null}"
echo "fake pnpm $*"
key=${!#}
case " ${FAIL_PNPM:-} " in *" $key "*) echo "fake pnpm: $key failed"; exit 1 ;; esac
exit 0
EOF
# run.sh stand-in: NAME WT --offline -- <script text>
cat > "$TMP/run-local.sh" <<'EOF'
#!/usr/bin/env bash
echo "$1 $2 $3 $4" >> "${RUN_CALLS:-/dev/null}"
NAME=$1; WT=$2; shift 2
[ "${1:-}" = --offline ] && shift
[ "${1:-}" = -- ] && shift
cd "$WT" && exec bash -euo pipefail -c "$*"
EOF
chmod +x "$TMP"/bin/* "$TMP/run-local.sh"

# Runs the real wrapper over a steps file; extra variables (FAIL_STEPS=…) come from the caller's environment.
OUT="$TMP/out"
gate() { # gate <steps-file> [run-script]
  PATH="$TMP/bin:$PATH" GATE_RUN_SH="${2:-$TMP/run-local.sh}" GATE_STEPS_FILE="$1" \
    "$HERE/full-gate.sh" gate "$TMP/tree" "$TMP/logs/gate.log" > "$OUT" 2>&1
}
steps_file() { local f="$TMP/steps-$1.sh"; cat > "$f"; echo "$f"; }
exits() { grep -c ' => exit ' "$OUT"; }

# --- 0. static checks -----------------------------------------------------------------------------------------------
echo "== static checks"
for f in gate-lib.sh gate-steps.sh scenarios/scenario-i.sh full-gate.sh release-gate.sh test-release-gate.sh; do
  yes_ "bash -n $f" bash -n "$HERE/$f"
done
if command -v shellcheck >/dev/null 2>&1; then
  yes_ "shellcheck (errors only)" shellcheck -S error "$HERE/gate-lib.sh" "$HERE/full-gate.sh" "$HERE/release-gate.sh"
else echo "SKIP  shellcheck is not installed"; fi
no_ "the legacy step() runner is gone from ops/ (it returned the status of its last echo)" grep -rnE '^step\(\) \{' "$HERE"
for s in "shared build" "spaces-client build" "core build" "test:core (vitest)" "typecheck:core" "lint"; do
  yes_ "gate-steps.sh runs '$s' through gate_step" grep -qF "gate_step \"$s\"" "$HERE/gate-steps.sh"
done
yes_ "gate-steps.sh ends with gate_finish" test "$(grep -v '^[[:space:]]*\(#\|$\)' "$HERE/gate-steps.sh" | tail -1)" = gate_finish
yes_ "scenario-i.sh ends with gate_finish" test "$(grep -v '^[[:space:]]*\(#\|$\)' "$HERE/scenarios/scenario-i.sh" | tail -1)" = gate_finish
no_  "scenario-i.sh runs no step in a subshell (a failure counted there would be lost)" grep -qE '^\(.*gate_step' "$HERE/scenarios/scenario-i.sh"
no_  "full-gate.sh does not take its status from a trailing grep" bash -c "tail -1 '$HERE/full-gate.sh' | grep -q grep"

# --- 1. the defect, reproduced with the legacy runner ---------------------------------------------------------------
echo "== control: the legacy runner reports success although a step failed"
LEGACY=$'step() { name=$1; shift; echo "### $name"; rc=0; "$@" > "$0.tmp" 2>&1 || rc=$?; tail -5 "$0.tmp"; echo "### $name => exit $rc"; }\nstep "core build" true\nstep "lint" false\n'
(cd "$TMP" && bash -euo pipefail -c "$LEGACY" legacy) > "$OUT" 2>&1; LEGACY_RC=$?
yes_ "the legacy runner exits 0 although 'lint' exited 1 (this is the defect)" test "$LEGACY_RC" -eq 0 -a "$(grep -c '=> exit 1' "$OUT")" -eq 1

# --- 2. the real gate-steps.sh through the real wrapper -------------------------------------------------------------
echo "== the real gate steps"
unset FAIL_STEPS FAIL_PNPM
gate "$HERE/gate-steps.sh"; rc=$?
yes_ "all six steps pass: the wrapper exits 0 and prints RELEASE GATE: PASS" bash -c "[ $rc -eq 0 ] && grep -q 'RELEASE GATE: PASS' '$OUT'"
yes_ "…and all six steps are reported" test "$(exits)" -eq 6
: > "$TMP/invocations"; INVOCATIONS="$TMP/invocations" gate "$HERE/gate-steps.sh"
yes_ "the steps run exactly the intended commands, with no extra flag that could soften one (npm run lint --if-present …)" test "$(cat "$TMP/invocations")" = "$(printf 'npm run shared\nnpm run spaces-client\nnpm run core\nnpx vitest run --maxWorkers=6\nnpm run typecheck:core\nnpm run lint')"
: > "$TMP/run-calls"; RUN_CALLS="$TMP/run-calls" gate "$HERE/gate-steps.sh"
yes_ "the wrapper starts the container offline: run.sh gets <name> <tree> --offline --" test "$(cat "$TMP/run-calls")" = "gate $TMP/tree --offline --"
gate "$HERE/gate-steps.sh"; N1=$(sed -n 's/^### GATE PASS \[\([^]]*\)\].*/\1/p' "$OUT"); gate "$HERE/gate-steps.sh"; N2=$(sed -n 's/^### GATE PASS \[\([^]]*\)\].*/\1/p' "$OUT")
yes_ "the nonce is fresh for every run (a constant would be forgeable)" bash -c "[ -n '$N1' ] && [ -n '$N2' ] && [ '$N1' != '$N2' ]"
for key in shared spaces-client core vitest typecheck:core lint; do
  FAIL_STEPS="$key" gate "$HERE/gate-steps.sh"; rc=$?
  yes_ "only '$key' fails: the wrapper exits non-zero (got $rc), says FAIL, names a failed step" bash -c "[ $rc -ne 0 ] && grep -q 'RELEASE GATE: FAIL' '$OUT' && grep -q '^### GATE FAIL: 1 of 6 steps failed' '$OUT' && grep -q ' => exit 1\$' '$OUT'"
  yes_ "…and the other five steps still ran (every failure is reported)" test "$(exits)" -eq 6
done
FAIL_STEPS="core typecheck:core lint" gate "$HERE/gate-steps.sh"; rc=$?
yes_ "three steps fail together: non-zero, all three named" bash -c "[ $rc -ne 0 ] && grep -q '3 of 6 steps failed' '$OUT'"
unset FAIL_STEPS

# --- 3. how a step can fail, and structural fail-closed behaviour ---------------------------------------------------
echo "== kinds of failure"
f=$(steps_file exit3 <<'EOF'
gate_step "a" true
gate_step "b" bash -c 'exit 3'
gate_step "c" true
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a step exiting 3 fails the gate; the later step still ran" bash -c "[ $rc -ne 0 ] && grep -q '^### b => exit 3' '$OUT' && grep -q '^### c => exit 0' '$OUT'"
f=$(steps_file notfound <<'EOF'
gate_step "a" definitely-not-a-command-xyz
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a command that does not exist (127) fails the gate" bash -c "[ $rc -ne 0 ] && grep -q '=> exit 127' '$OUT'"
f=$(steps_file killed <<'EOF'
gate_step "a" bash -c 'kill -9 $$'
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a step killed by SIGKILL fails the gate" bash -c "[ $rc -ne 0 ] && grep -q '=> exit 137' '$OUT'"
f=$(steps_file saidpassed <<'EOF'
gate_step "tests" bash -c 'echo "Tests  412 passed (412)"; echo "all good"; exit 1'
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a step that PRINTS success but exits 1 fails the gate (the exit status decides, not the text)" test "$rc" -ne 0
f=$(steps_file passes <<'EOF'
gate_step "a" true
gate_step "b" bash -c 'echo ok'
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "control: a gate whose steps all exit 0 passes" bash -c "[ $rc -eq 0 ] && grep -q 'RELEASE GATE: PASS' '$OUT'"

f=$(steps_file nocmd <<'EOF'
gate_step "a"
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a step with no command at all fails the gate (it would otherwise run nothing and pass)" bash -c "[ $rc -ne 0 ] && grep -q 'no command was given' '$OUT'"
f=$(steps_file emptyvar <<'EOF'
EMPTY=""
gate_step "a" $EMPTY
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a step whose command is an unquoted empty variable fails the gate" bash -c "[ $rc -ne 0 ] && grep -q 'no command was given' '$OUT'"
f=$(steps_file emptystr <<'EOF'
gate_step "a" ""
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a step whose command is the empty string fails the gate" test "$rc" -ne 0
f=$(steps_file funcstep <<'EOF'
inner() { false; echo "reached the end"; }
gate_step "a function" inner
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a shell function cannot be a step (errexit is off inside it, so its failures would pass)" bash -c "[ $rc -ne 0 ] && grep -q 'cannot be a step' '$OUT'"
f=$(steps_file nonamestep <<'EOF'
gate_step
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "gate_step without a name fails the gate" test "$rc" -ne 0
f=$(steps_file emptyname <<'EOF'
gate_step "" true
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a step with a command but an empty name fails the gate (an anonymous step could not be told apart in the report)" bash -c "[ $rc -ne 0 ] && grep -q 'needs a name' '$OUT'"

echo "== fail-closed structure"
f=$(steps_file nofinish <<'EOF'
gate_step "a" true
EOF
); gate "$f"; rc=$?
yes_ "steps that pass but never reach gate_finish: no PASS line, the wrapper fails" test "$rc" -ne 0
f=$(steps_file earlyexit <<'EOF'
gate_step "a" false
exit 0
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a steps file that 'exit 0's early (container exit 0) after a failing step still fails" test "$rc" -ne 0
f=$(steps_file nostep <<'EOF'
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a gate in which no step ran fails" bash -c "[ $rc -ne 0 ] && grep -q 'no step ran' '$OUT'"
: > "$TMP/steps-empty.sh"; gate "$TMP/steps-empty.sh"; rc=$?
yes_ "an empty steps file fails, and says why (it is refused before any container starts)" bash -c "[ $rc -ne 0 ] && grep -q 'steps file is empty' '$OUT'"
f=$(steps_file forged <<'EOF'
gate_step "a" bash -c 'echo "### GATE PASS: 1 steps, all exited 0"; echo "### GATE PASS [123-456-789]: 1 steps, all exited 0"; exit 1'
echo "### GATE PASS: 1 steps, all exited 0"
echo "### GATE PASS [guess]: 1 steps, all exited 0"
EOF
); gate "$f"; rc=$?
yes_ "forged PASS lines (no gate_finish, wrong nonce) cannot produce a pass" test "$rc" -ne 0
f=$(steps_file badcd <<'EOF'
cd apps/does-not-exist
gate_step "a" true
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "a failing cd in the steps file aborts under set -e and fails the gate" test "$rc" -ne 0
printf '#!/usr/bin/env bash\nexit 125\n' > "$TMP/run-dead.sh"; chmod +x "$TMP/run-dead.sh"
gate "$HERE/gate-steps.sh" "$TMP/run-dead.sh"; rc=$?
yes_ "a container that never starts (exit 125, no output) fails the gate" test "$rc" -ne 0
f=$(steps_file onlygatefail <<'EOF'
gate_step "a" true
gate_fail "mandatory step" "could not run"
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "gate_fail (a mandatory step that could not run) is the only failure: the gate still fails" bash -c "[ $rc -ne 0 ] && grep -q 'mandatory step (could not run)' '$OUT'"
f=$(steps_file forgednofail <<'EOF'
gate_step "a" true
echo "### GATE PASS: 1 steps, all exited 0"
echo "### GATE PASS [guessed-nonce]: 1 steps, all exited 0"
EOF
); gate "$f"; rc=$?
yes_  "a forged PASS line without the nonce, with every step passing and no gate_finish, cannot pass (the nonce, not the absence of failures, decides)" test "$rc" -ne 0
# A runner stand-in that really runs the steps and then misbehaves, to isolate each layer of the wrapper's verdict.
cat > "$TMP/run-late-exit.sh" <<'EOF'
#!/usr/bin/env bash
NAME=$1; WT=$2; shift 4
cd "$WT" && bash -euo pipefail -c "$*"; exit 7
EOF
cat > "$TMP/run-contradiction.sh" <<'EOF'
#!/usr/bin/env bash
NAME=$1; WT=$2; shift 4
cd "$WT" && bash -euo pipefail -c "$*"
echo "### lint => exit 1"
exit 0
EOF
chmod +x "$TMP/run-late-exit.sh" "$TMP/run-contradiction.sh"
gate "$HERE/gate-steps.sh" "$TMP/run-late-exit.sh"; rc=$?
yes_ "a genuine PASS line but a container that exits 7 afterwards (for example a failed shutdown) fails the gate" bash -c "[ $rc -ne 0 ] && grep -q 'container exit 7' '$OUT'"
gate "$HERE/gate-steps.sh" "$TMP/run-contradiction.sh"; rc=$?
yes_ "a genuine PASS line followed by a failing-step line in the same log (a contradictory log) fails the gate" test "$rc" -ne 0
printf '#!/usr/bin/env bash\necho "nothing happened"\nexit 0\n' > "$TMP/run-silent.sh"; chmod +x "$TMP/run-silent.sh"
gate "$HERE/gate-steps.sh" "$TMP/run-silent.sh"; rc=$?
yes_ "a container that exits 0 without running the steps (no PASS line) fails the gate" test "$rc" -ne 0
printf '#!/usr/bin/env bash\nNAME=$1; WT=$2; shift 4\ncd "$WT" && bash -euo pipefail -c "$*"\necho "### GATE PASS [wrong]: 6 steps, all exited 0"\nexit 0\n' > "$TMP/run-liar.sh"; chmod +x "$TMP/run-liar.sh"
FAIL_STEPS=lint gate "$HERE/gate-steps.sh" "$TMP/run-liar.sh"; rc=$?
yes_ "a runner that exits 0 and appends a PASS line of its own cannot hide a failing lint" test "$rc" -ne 0
unset FAIL_STEPS

# --- 4. the all-workspace helper ------------------------------------------------------------------------------------
echo "== scenarios/scenario-i.sh (every suite in both workspaces)"
S="$HERE/scenarios/scenario-i.sh"
unset FAIL_STEPS FAIL_PNPM
gate "$S"; rc=$?
yes_ "all five steps pass: exit 0, five steps reported" bash -c "[ $rc -eq 0 ] && grep -q 'RELEASE GATE: PASS' '$OUT'" ; yes_ "…five reported" test "$(exits)" -eq 5
for spec in "FAIL_PNPM=typecheck" "FAIL_PNPM=test" "FAIL_STEPS=test" "FAIL_STEPS=typecheck" "FAIL_STEPS=lint"; do
  env "$spec" PATH="$TMP/bin:$PATH" GATE_RUN_SH="$TMP/run-local.sh" GATE_STEPS_FILE="$S" "$HERE/full-gate.sh" gate "$TMP/tree" "$TMP/logs/gate.log" > "$OUT" 2>&1; rc=$?
  yes_ "$spec alone: the wrapper exits non-zero, five steps reported, one failed" bash -c "[ $rc -ne 0 ] && [ \$(grep -c ' => exit ' '$OUT') -eq 5 ] && grep -q '1 of 5 steps failed' '$OUT'"
done

# --- 5. the overall release gate: tree == commit, build, image identity, smoke ---------------------------------------
echo "== release-gate.sh (tested tree, full gate, image build, image identity, smoke)"
REPO="$TMP/repo"; GIT=(git -c user.name=t -c user.email=t@invalid.test)
git init -q "$REPO" && mkdir -p "$REPO/apps/x/packages/core" "$REPO/apps/harbor" && touch "$REPO/apps/x/packages/core/.keep" "$REPO/apps/harbor/.keep" "$REPO/readme" \
  && git -C "$REPO" add -A && "${GIT[@]}" -C "$REPO" commit -q -m first && FIRST=$(git -C "$REPO" rev-parse HEAD)
echo two > "$REPO/readme" && "${GIT[@]}" -C "$REPO" commit -q -a -m second && SHA=$(git -C "$REPO" rev-parse HEAD)
RTREE="$TMP/rtree"; git clone -q "$REPO" "$RTREE"      # the tested tree: a checkout of $SHA
reset_tree() { git -C "$RTREE" checkout -q -f "$1" && git -C "$RTREE" clean -fdq; }
TAG12="rowboat-headless-fix:${SHA:0:12}-bookworm"
# stub step scripts: record their arguments and the environment they were given, exit with the status the test gives them
for n in fullgate build smoke; do
  cat > "$TMP/$n.sh" <<EOF
#!/usr/bin/env bash
echo "$n stub: \$*"
echo "$n \$* | DOCKERFILE_REL=\${DOCKERFILE_REL:-} TAG_SUFFIX=\${TAG_SUFFIX-<unset>}" >> "$TMP/calls"
case "$n" in fullgate) rc=\${STUB_FULLGATE:-0};; build) rc=\${STUB_BUILD:-0};; smoke) rc=\${STUB_SMOKE:-0};; esac
exit \$rc
EOF
  chmod +x "$TMP/$n.sh"
done
# the image-revision probe: prints the revision label the test wants, and records the tag it was asked about
cat > "$TMP/rev.sh" <<EOF
#!/usr/bin/env bash
echo "rev \$1" >> "$TMP/calls"
printf '%s' "\${STUB_REV-$SHA}"
EOF
chmod +x "$TMP/rev.sh"
rgate() { # rgate [commit]  (stub statuses from STUB_*; the tested tree is $RTREE)
  rm -f "$TMP/calls"
  GATE_FULL_GATE="$TMP/fullgate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" \
    "$HERE/release-gate.sh" "$REPO" "${1:-$SHA}" base1234 "$RTREE" gate "$TMP/logs/rg.log" > "$OUT" 2>&1
}
cat > "$TMP/ran.sh" <<EOF
#!/usr/bin/env bash
# prints how many times the stub step \$1 was called in the current run (0 when none, or when nothing ran at all)
if [ -f "$TMP/calls" ]; then grep -c "^\$1 " "$TMP/calls" || true; else echo 0; fi
EOF
chmod +x "$TMP/ran.sh"
unset STUB_FULLGATE STUB_BUILD STUB_SMOKE STUB_REV
rgate; rc=$?
yes_ "control: tree, gate, build, image identity and smoke all pass: exit 0, four counted steps" bash -c "[ $rc -eq 0 ] && grep -q '### GATE PASS.*4 steps' '$OUT'"
yes_ "control for the 'did not run' assertions below: in this run each step ran exactly once" bash -c "[ \"\$('$TMP/ran.sh' fullgate)\" = 1 ] && [ \"\$('$TMP/ran.sh' build)\" = 1 ] && [ \"\$('$TMP/ran.sh' smoke)\" = 1 ]"
yes_ "the gate step gets <name> <tested tree> <log>" grep -qx "fullgate gate $RTREE $TMP/logs/rg.log | DOCKERFILE_REL=ops/rowboat-fix/Dockerfile.headless-bookworm TAG_SUFFIX=-bookworm" "$TMP/calls"
yes_ "the build gets <repo> <FULL commit> <base> and the production-compatible recipe by default" grep -qx "build $REPO $SHA base1234 | DOCKERFILE_REL=ops/rowboat-fix/Dockerfile.headless-bookworm TAG_SUFFIX=-bookworm" "$TMP/calls"
yes_ "the image identity is checked on the tag the build makes: rowboat-headless-fix:<12 hex of the commit>-bookworm" grep -qx "rev $TAG12" "$TMP/calls"
yes_ "the smoke gets the production profile and exactly that tag" grep -qx "smoke --health compose $TAG12 | DOCKERFILE_REL=ops/rowboat-fix/Dockerfile.headless-bookworm TAG_SUFFIX=-bookworm" "$TMP/calls"
SMOKE_ARGS="--health image --port 3221" rgate
yes_ "SMOKE_ARGS replaces the smoke options, and only those" grep -qx "smoke --health image --port 3221 $TAG12 | DOCKERFILE_REL=ops/rowboat-fix/Dockerfile.headless-bookworm TAG_SUFFIX=-bookworm" "$TMP/calls"
GATE_IMAGE_TAG=my.registry.test/image:tag rgate
yes_ "GATE_IMAGE_TAG decides both the identity check and the smoke tag (they cannot differ)" bash -c "grep -qx 'rev my.registry.test/image:tag' '$TMP/calls' && grep -q 'smoke --health compose my.registry.test/image:tag ' '$TMP/calls'"
TAG_SUFFIX="" rgate
yes_ "an explicitly empty TAG_SUFFIX is honoured (no suffix on the tag)" grep -qx "rev rowboat-headless-fix:${SHA:0:12}" "$TMP/calls"

echo "== release-gate.sh: how it fails"
STUB_FULLGATE=1 rgate; rc=$?
yes_ "the build/test/typecheck/lint gate fails alone: the release gate fails, build and smoke still ran" bash -c "[ $rc -ne 0 ] && grep -q '### GATE FAIL' '$OUT'"; yes_ "…all three steps ran" bash -c "[ \$('$TMP/ran.sh' fullgate) -eq 1 ] && [ \$('$TMP/ran.sh' build) -eq 1 ] && [ \$('$TMP/ran.sh' smoke) -eq 1 ]"
STUB_SMOKE=1 rgate; rc=$?
yes_ "the smoke lifecycle fails alone: the release gate fails" bash -c "[ $rc -ne 0 ] && grep -q 'smoke lifecycle.*exit 1' '$OUT'"
STUB_BUILD=1 rgate; rc=$?
yes_ "the image build fails: the release gate fails; image identity and smoke are counted as FAILED, not skipped, and not run" bash -c "[ $rc -ne 0 ] && grep -q 'smoke lifecycle => not run' '$OUT' && grep -q 'image carries the commit => not run' '$OUT' && [ \"\$('$TMP/ran.sh' smoke)\" = 0 ]"
STUB_FULLGATE=1 STUB_BUILD=1 STUB_SMOKE=1 rgate; rc=$?
yes_ "everything fails: the release gate fails" test "$rc" -ne 0
STUB_REV=$FIRST rgate; rc=$?
yes_ "the image carries ANOTHER commit's revision: the gate fails and the smoke test is not run on it" bash -c "[ $rc -ne 0 ] && grep -q 'image carries the commit => exit 1' '$OUT' && [ \"\$('$TMP/ran.sh' smoke)\" = 0 ]"
STUB_REV="" rgate; rc=$?
yes_ "the image has no revision label: the gate fails and the smoke test is not run" bash -c "[ $rc -ne 0 ] && [ \"\$('$TMP/ran.sh' smoke)\" = 0 ]"
rgate not-a-commit; rc=$?
yes_ "a commit that does not resolve fails the gate before anything runs, and says so" bash -c "[ $rc -ne 0 ] && grep -q 'is not in' '$OUT' && [ ! -f '$TMP/calls' ]"

echo "== release-gate.sh: the tested tree must BE the commit that is built"
reset_tree "$FIRST"; rgate; rc=$?
yes_ "a tree at another commit fails before anything runs" bash -c "[ $rc -ne 0 ] && grep -q 'not at the commit being built' '$OUT' && [ ! -f '$TMP/calls' ]"
reset_tree "$SHA"; echo stray > "$RTREE/untracked.txt"; rgate; rc=$?
yes_ "an untracked file in the tested tree fails before anything runs" bash -c "[ $rc -ne 0 ] && grep -q 'uncommitted or untracked' '$OUT' && [ ! -f '$TMP/calls' ]"
reset_tree "$SHA"; echo changed >> "$RTREE/readme"; rgate; rc=$?
yes_ "a modified tracked file fails before anything runs" bash -c "[ $rc -ne 0 ] && grep -q 'uncommitted or untracked' '$OUT' && [ ! -f '$TMP/calls' ]"
reset_tree "$SHA"; rm "$RTREE/readme"; rgate; rc=$?
yes_ "a deleted tracked file fails before anything runs" bash -c "[ $rc -ne 0 ] && [ ! -f '$TMP/calls' ]"
reset_tree "$SHA"
GATE_FULL_GATE="$TMP/fullgate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" \
  "$HERE/release-gate.sh" "$REPO" "$SHA" base1234 "$TMP/tree" gate "$TMP/logs/rg.log" > "$OUT" 2>&1; rc=$?
yes_ "a tested tree that is not a git checkout at all fails" bash -c "[ $rc -ne 0 ] && grep -q 'not a git checkout' '$OUT'"
rgate; rc=$?
yes_ "control: the same tree, restored, passes" test "$rc" -eq 0

echo "== release-gate.sh: end to end with the REAL full-gate.sh and the real steps"
rm -f "$TMP/calls"
# Only typecheck:core fails (the defect that was reported).
PATH="$TMP/bin:$PATH" FAIL_STEPS=typecheck:core GATE_RUN_SH="$TMP/run-local.sh" GATE_FULL_GATE="$HERE/full-gate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" \
  "$HERE/release-gate.sh" "$REPO" "$SHA" base1234 "$RTREE" gate "$TMP/logs/rg.log" > "$OUT" 2>&1; rc=$?
yes_ "a failing typecheck:core with everything else green fails the release gate (real wrapper, real steps)" bash -c "[ $rc -ne 0 ] && grep -q '### GATE FAIL' '$OUT' && grep -q 'RELEASE GATE: FAIL' '$OUT'"
rm -f "$TMP/calls"
PATH="$TMP/bin:$PATH" GATE_RUN_SH="$TMP/run-local.sh" GATE_FULL_GATE="$HERE/full-gate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" \
  "$HERE/release-gate.sh" "$REPO" "$SHA" base1234 "$RTREE" gate "$TMP/logs/rg.log" > "$OUT" 2>&1; rc=$?
yes_ "control: with nothing failing, the same command passes" bash -c "[ $rc -eq 0 ] && grep -q '### GATE PASS' '$OUT'"
yes_ "the real steps left the tested tree untouched (still the commit, still clean)" bash -c "[ \"\$(git -C '$RTREE' rev-parse HEAD)\" = '$SHA' ] && [ -z \"\$(git -C '$RTREE' status --porcelain --untracked-files=all)\" ]"

echo; echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
