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
for b in eval source . exec builtin command; do
  f=$(steps_file "bi-${b//./dot}" <<EOF
gate_step "builtin $b" $b true
gate_finish
EOF
  ); gate "$f"; rc=$?
  yes_ "'$b' as a step is refused (it runs code in this shell with errexit off, or replaces the shell)" bash -c "[ $rc -ne 0 ] && grep -q 'use bash -c' '$OUT'"
done
f=$(steps_file evalmask <<'EOF'
gate_step "eval of a failing compound" eval 'false; echo reached'
gate_finish
EOF
); gate "$f"; rc=$?
yes_ "the reviewer's reproduction: eval 'false; echo reached' cannot pass as a step" test "$rc" -ne 0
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

# --- 5. the overall release gate: an export of the commit, build, image identity, smoke ---------------------------------
echo "== release-gate.sh (export of the commit, full gate, image build, image identity, smoke)"
REPO="$TMP/repo"; GIT=(git -c user.name=t -c user.email=t@invalid.test)
git init -q "$REPO" && mkdir -p "$REPO/apps/x/packages/core" "$REPO/apps/harbor" && touch "$REPO/apps/x/packages/core/.keep" "$REPO/apps/harbor/.keep" && echo one > "$REPO/readme" \
  && git -C "$REPO" add -A && "${GIT[@]}" -C "$REPO" commit -q -m first && FIRST=$(git -C "$REPO" rev-parse HEAD)
echo two > "$REPO/readme" && "${GIT[@]}" -C "$REPO" commit -q -a -m second && SHA=$(git -C "$REPO" rev-parse HEAD)
TAG12="rowboat-headless-fix:${SHA:0:12}-bookworm"
ENVLINE="DOCKERFILE_REL=ops/rowboat-fix/Dockerfile.headless-bookworm TAG_SUFFIX=-bookworm BASE_IMAGE=node:22-bookworm-slim"
# stub step scripts: record their arguments (the gate stub also what its tree holds and where it is), exit with the status the test gives them
cat > "$TMP/fullgate.sh" <<EOF
#!/usr/bin/env bash
echo "fullgate stub: \$*"
echo "fullgate \$1 readme=\$(cat "\$2/readme" 2>/dev/null) log=\$3" >> "$TMP/calls"
echo "\$2" > "$TMP/export-path"
exit "\${STUB_FULLGATE:-0}"
EOF
for n in build smoke; do
  cat > "$TMP/$n.sh" <<EOF
#!/usr/bin/env bash
echo "$n stub: \$*"
echo "$n \$* | DOCKERFILE_REL=\${DOCKERFILE_REL:-} TAG_SUFFIX=\${TAG_SUFFIX-<unset>} BASE_IMAGE=\${BASE_IMAGE-<unset>}" >> "$TMP/calls"
case "$n" in build) rc=\${STUB_BUILD:-0};; smoke) rc=\${STUB_SMOKE:-0};; esac
exit \$rc
EOF
done
chmod +x "$TMP/fullgate.sh" "$TMP/build.sh" "$TMP/smoke.sh"
# the image-revision probe: prints the revision label the test wants, and records the tag it was asked about
cat > "$TMP/rev.sh" <<EOF
#!/usr/bin/env bash
echo "rev \$1" >> "$TMP/calls"
printf '%s' "\${STUB_REV-$SHA}"
EOF
chmod +x "$TMP/rev.sh"
cat > "$TMP/ran.sh" <<EOF
#!/usr/bin/env bash
# prints how many times the stub step \$1 was called in the current run (0 when none, or when nothing ran at all)
if [ -f "$TMP/calls" ]; then grep -c "^\$1 " "$TMP/calls" || true; else echo 0; fi
EOF
chmod +x "$TMP/ran.sh"
rgate() { # rgate [commit]  (stub statuses from STUB_*)
  rm -f "$TMP/calls" "$TMP/export-path"
  GATE_FULL_GATE="$TMP/fullgate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" \
    "$HERE/release-gate.sh" "$REPO" "${1:-$SHA}" base1234 gate "$TMP/logs/rg.log" > "$OUT" 2>&1
}
unset STUB_FULLGATE STUB_BUILD STUB_SMOKE STUB_REV
rgate; rc=$?
yes_ "control: gate, build, image identity and smoke all pass: exit 0, four counted steps" bash -c "[ $rc -eq 0 ] && grep -q '### GATE PASS.*4 steps' '$OUT'"
yes_ "control for the 'did not run' assertions below: in this run each step ran exactly once" bash -c "[ \"\$('$TMP/ran.sh' fullgate)\" = 1 ] && [ \"\$('$TMP/ran.sh' build)\" = 1 ] && [ \"\$('$TMP/ran.sh' smoke)\" = 1 ]"
yes_ "the test gate gets <name> and a tree that holds the COMMITTED files (readme=two), and the log path" grep -qx "fullgate gate readme=two log=$TMP/logs/rg.log" "$TMP/calls"
yes_ "the tested tree is not the repository itself" bash -c "[ -n \"\$(cat '$TMP/export-path')\" ] && [ \"\$(cat '$TMP/export-path')\" != '$REPO' ]"
yes_ "the export is removed when the gate ends" bash -c "[ ! -e \"\$(cat '$TMP/export-path')\" ]"
yes_ "the build gets <repo> <FULL commit> <base>, the production-compatible recipe and a pinned-by-digest base image request" grep -qx "build $REPO $SHA base1234 | $ENVLINE" "$TMP/calls"
yes_ "the image identity is checked on the tag the build makes: rowboat-headless-fix:<12 hex of the commit>-bookworm" grep -qx "rev $TAG12" "$TMP/calls"
yes_ "the smoke gets the production profile and exactly that tag" grep -qx "smoke --health compose $TAG12 | $ENVLINE" "$TMP/calls"
SMOKE_ARGS="--health image --port 3221" rgate
yes_ "SMOKE_ARGS replaces the smoke options, and only those" grep -qx "smoke --health image --port 3221 $TAG12 | $ENVLINE" "$TMP/calls"
GATE_IMAGE_TAG=my.registry.test/image:tag rgate
yes_ "GATE_IMAGE_TAG decides both the identity check and the smoke tag (they cannot differ)" bash -c "grep -qx 'rev my.registry.test/image:tag' '$TMP/calls' && grep -q 'smoke --health compose my.registry.test/image:tag ' '$TMP/calls'"
TAG_SUFFIX="" rgate
yes_ "an explicitly empty TAG_SUFFIX is honoured (no suffix on the tag)" grep -qx "rev rowboat-headless-fix:${SHA:0:12}" "$TMP/calls"
BASE_IMAGE=other.test/base:1 rgate
yes_ "BASE_IMAGE can be overridden for the build" grep -q "BASE_IMAGE=other.test/base:1" "$TMP/calls"

echo "== release-gate.sh: the tested tree is the COMMIT, whatever a worktree holds"
STUB_REV=$FIRST rgate "$FIRST"; rc=$?
yes_ "gating an older commit exports THAT commit (readme=one), not HEAD" bash -c "[ $rc -eq 0 ] && grep -qx 'fullgate gate readme=one log=$TMP/logs/rg.log' '$TMP/calls'"
echo dirty >> "$REPO/readme"; echo stray > "$REPO/untracked.txt"; printf 'readme\n' > "$REPO/.git/info/exclude"; "${GIT[@]}" -C "$REPO" update-index --assume-unchanged readme
rgate; rc=$?
yes_ "a dirty repository (modified, untracked, excluded and assume-unchanged files) cannot change what is tested" bash -c "[ $rc -eq 0 ] && grep -qx 'fullgate gate readme=two log=$TMP/logs/rg.log' '$TMP/calls'"
"${GIT[@]}" -C "$REPO" update-index --no-assume-unchanged readme && git -C "$REPO" checkout -q -- readme && rm -f "$REPO/untracked.txt" "$REPO/.git/info/exclude"
mkdir -p "$TMP/failtar" "$TMP/emptytar"; printf '#!/usr/bin/env bash\ncat > /dev/null; exit 1\n' > "$TMP/failtar/tar"; printf '#!/usr/bin/env bash\ncat > /dev/null; exit 0\n' > "$TMP/emptytar/tar"; chmod +x "$TMP/failtar/tar" "$TMP/emptytar/tar"
rm -f "$TMP/calls"; PATH="$TMP/failtar:$PATH" GATE_FULL_GATE="$TMP/fullgate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" "$HERE/release-gate.sh" "$REPO" "$SHA" base1234 gate "$TMP/logs/rg.log" > "$OUT" 2>&1; rc=$?
yes_ "an export that fails fails the gate before anything runs, and says so" bash -c "[ $rc -ne 0 ] && grep -q 'could not export' '$OUT' && [ ! -f '$TMP/calls' ]"
rm -f "$TMP/calls"; PATH="$TMP/emptytar:$PATH" GATE_FULL_GATE="$TMP/fullgate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" "$HERE/release-gate.sh" "$REPO" "$SHA" base1234 gate "$TMP/logs/rg.log" > "$OUT" 2>&1; rc=$?
yes_ "an export that succeeds but extracts nothing fails the gate before anything runs, and says so" bash -c "[ $rc -ne 0 ] && grep -q 'export of the commit is empty' '$OUT' && [ ! -f '$TMP/calls' ]"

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

echo "== release-gate.sh: end to end with the REAL full-gate.sh and the real steps"
rm -f "$TMP/calls"
# Only typecheck:core fails (the defect that was reported).
PATH="$TMP/bin:$PATH" FAIL_STEPS=typecheck:core GATE_RUN_SH="$TMP/run-local.sh" GATE_FULL_GATE="$HERE/full-gate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" \
  "$HERE/release-gate.sh" "$REPO" "$SHA" base1234 gate "$TMP/logs/rg.log" > "$OUT" 2>&1; rc=$?
yes_ "a failing typecheck:core with everything else green fails the release gate (real wrapper, real steps)" bash -c "[ $rc -ne 0 ] && grep -q '### GATE FAIL' '$OUT' && grep -q 'RELEASE GATE: FAIL' '$OUT'"
rm -f "$TMP/calls" "$TMP/run-calls"
RUN_CALLS="$TMP/run-calls" PATH="$TMP/bin:$PATH" GATE_RUN_SH="$TMP/run-local.sh" GATE_FULL_GATE="$HERE/full-gate.sh" GATE_BUILD="$TMP/build.sh" GATE_SMOKE="$TMP/smoke.sh" GATE_IMAGE_REVISION_CMD="$TMP/rev.sh" \
  "$HERE/release-gate.sh" "$REPO" "$SHA" base1234 gate "$TMP/logs/rg.log" > "$OUT" 2>&1; rc=$?
yes_ "control: with nothing failing, the same command passes" bash -c "[ $rc -eq 0 ] && grep -q '### GATE PASS' '$OUT'"
yes_ "the real wrapper ran the container offline on an export, not on the repository" bash -c "set -- \$(cat '$TMP/run-calls'); [ \"\$1\" = gate ] && [ \"\$2\" != '$REPO' ] && [ \"\$3\" = --offline ] && [ \"\$4\" = -- ]"

echo; echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
