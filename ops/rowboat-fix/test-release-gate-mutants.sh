#!/usr/bin/env bash
# Mutation test of the release-gate tooling (2026-12-10): break each script in one specific way, in a scratch COPY, and require
# that test-release-gate.sh notices. A control that no mutation can fail proves nothing; this is what shows the 90+ controls bite.
#   usage: test-release-gate-mutants.sh        (needs bash and python3; no Docker, no network; about two minutes)
# Exit 0 only if every mutation was caught (the controls exited non-zero) and every pattern matched the expected number of times.
# The repository is never modified: each mutant runs in its own copy of this directory under a temporary directory.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 2; }
exec python3 - "$HERE" <<'PYEND'
import os, re, shutil, subprocess, sys, tempfile
HERE = sys.argv[1]
# (id, file, old text, new text[, expected number of matches])
M = [
 # gate-lib.sh: the runner
 ("G1 finish ignores recorded failures",      "gate-lib.sh", 'if [ "${#GATE_FAILED[@]}" -gt 0 ]; then', 'if false; then'),
 ("G2 a step does not record its failure",    "gate-lib.sh", 'if [ "$rc" -ne 0 ]; then GATE_FAILED+=("$name (exit $rc)"); fi', ':'),
 ("G3 a gate with no step passes",            "gate-lib.sh", 'if [ "$GATE_STEPS_RUN" -eq 0 ]; then', 'if false; then'),
 ("G4 gate_fail does not record",             "gate-lib.sh", '  GATE_FAILED+=("$1 ($2)")', '  :'),
 ("G5 the exit status is masked",             "gate-lib.sh", '"$@" >"$out" 2>&1 || rc=$?', '"$@" >"$out" 2>&1 || rc=0'),
 ("G6 a step with no command is accepted",    "gate-lib.sh", 'if [ "$#" -eq 0 ] || [ -z "${1:-}" ]; then gate_fail "$name" "no command was given"; return 0; fi', ':'),
 ("G7 a shell function is accepted as a step","gate-lib.sh", 'if [ "$(type -t "$1")" = function ]; then', 'if false; then'),
 ("G8 an unnamed step is accepted",           "gate-lib.sh", '[ -n "$name" ] || { gate_fail "(unnamed step)" "gate_step needs a name"; return 0; }', ':'),
 # full-gate.sh: the wrapper
 ("W1 the PASS line is not required",         "full-gate.sh", 'grep -q "^### GATE PASS \\[$NONCE\\]: " "$LOG" || fail "no PASS line from the gate itself; see $LOG"', ':'),
 ("W2 the container exit status is ignored",  "full-gate.sh", '[ "$rc" -eq 0 ] || fail "container exit $rc; see $LOG"', ':'),
 ("W3 failing-step lines are ignored",        "full-gate.sh", "! grep -q -E '^### GATE FAIL|^### .* => exit [1-9][0-9]*$|^### .* => not run:' \"$LOG\" || fail \"a step failed; see $LOG\"", ':'),
 ("W4 any PASS line is accepted (no nonce)",  "full-gate.sh", 'grep -q "^### GATE PASS \\[$NONCE\\]: "', 'grep -q "^### GATE PASS"'),
 ("W5 the status is that of a trailing grep", "full-gate.sh", 'echo "RELEASE GATE: PASS"', 'echo "RELEASE GATE: PASS"; sed "s/x/y/" "$LOG" | grep -q zzzzzz'),
 ("W6 the nonce is a constant",               "full-gate.sh", 'NONCE="$(date +%s%N)-$RANDOM-$$"', 'NONCE=fixed'),
 ("W7 the container is not offline",          "full-gate.sh", '"$RUN" "$NAME" "$WT" --offline -- "$SCRIPT"', '"$RUN" "$NAME" "$WT" -- "$SCRIPT"'),
 ("W8 an empty steps file is accepted",       "full-gate.sh", '[ -s "$STEPS" ] || fail "the steps file is empty: $STEPS"', ':'),
 # gate-steps.sh / scenario-i.sh: the steps
 ("S1 lint is run raw and may fail",          "gate-steps.sh", 'gate_step "lint" npm run lint', 'npm run lint || true'),
 ("S2 gate_finish is missing",                "gate-steps.sh", 'gate_step "lint" npm run lint\ngate_finish', 'gate_step "lint" npm run lint'),
 ("S3 typecheck:core is dropped",             "gate-steps.sh", 'gate_step "typecheck:core" npm run typecheck:core', ':'),
 ("S4 lint is softened with --if-present",    "gate-steps.sh", 'gate_step "lint" npm run lint', 'gate_step "lint" npm run lint --if-present'),
 ("S5 vitest is softened",                    "gate-steps.sh", 'npx vitest run --maxWorkers=6', 'npx vitest run --maxWorkers=6 --passWithNoTests'),
 ("I1 scenario I runs its Harbor steps in a subshell", "scenarios/scenario-i.sh",
    'cd apps/harbor\ngate_step "harbor: typecheck" pnpm -r typecheck\ngate_step "harbor: tests" pnpm -r test\ncd ../x',
    '(cd apps/harbor && gate_step "harbor: typecheck" pnpm -r typecheck && gate_step "harbor: tests" pnpm -r test)\ncd apps/x'),
 # release-gate.sh: the overall gate
 ("R1 a smoke failure is ignored",            "release-gate.sh", 'GATE_TAIL=40 gate_step "smoke lifecycle (${SMOKE_ARGS:---health compose})" "$SMOKE"', "GATE_TAIL=40 gate_step \"smoke lifecycle (${SMOKE_ARGS:---health compose})\" bash -c '\"$@\" || true' _ \"$SMOKE\""),
 ("R2 a failed build skips smoke silently",   "release-gate.sh", '  gate_fail "smoke lifecycle" "the candidate image did not build, so it cannot be smoke-tested"', '  echo "smoke skipped"'),
 ("R3 the build/test gate result is ignored", "release-gate.sh", 'gate_step "build, test, typecheck and lint gate" "$FULL_GATE"', "gate_step \"build, test, typecheck and lint gate\" bash -c '\"$@\" || true' _ \"$FULL_GATE\""),
 ("R4 an unknown commit is accepted",         "release-gate.sh", 'FULL=$(git -C "$REPO" rev-parse --verify -q "$COMMIT^{commit}") || refuse "commit $COMMIT is not in $REPO"', 'FULL=$COMMIT'),
 ("R5 a build failure is ignored",            "release-gate.sh", 'gate_step "candidate image build" "$BUILD"', "gate_step \"candidate image build\" bash -c '\"$@\" || true' _ \"$BUILD\""),
 ("R6 a skipped smoke counts as a pass",      "release-gate.sh", '  gate_fail "smoke lifecycle" "the candidate image did not build, so it cannot be smoke-tested"', '  GATE_STEPS_RUN=$((GATE_STEPS_RUN + 1))'),
 ("R7 the commit is not what is exported (HEAD is)", "release-gate.sh", 'git -C "$REPO" archive "$FULL"', 'git -C "$REPO" archive HEAD'),
 ("R8 the repository itself is tested, not the export", "release-gate.sh", '"$FULL_GATE" "$NAME" "$EXPORT" "$LOG"', '"$FULL_GATE" "$NAME" "$REPO" "$LOG"'),
 ("R9 a failed export is ignored",            "release-gate.sh", '|| refuse "could not export the commit $FULL"', '|| true'),
 ("R10 an empty export is accepted",          "release-gate.sh", '[ -n "$(ls -A "$EXPORT")" ] || refuse "the export of the commit is empty"', ':'),
 ("R18 the export is not removed",            "release-gate.sh", "trap 'rm -rf \"$EXPORT\"' EXIT", ':'),
 ("R20 no base image is requested by default", "release-gate.sh", 'export BASE_IMAGE=${BASE_IMAGE-node:22-bookworm-slim}', 'export BASE_IMAGE=${BASE_IMAGE-}'),
 ("G9 eval, source and similar are accepted as steps", "gate-lib.sh", 'case "$1" in eval|source|.|exec|builtin|command)', 'case "$1" in zzzz-never)'),
 ("R11 the image revision is not compared",   "release-gate.sh", 'if [ "$REV" = "$FULL" ]; then', 'if true; then'),
 ("R12 the build gets a wrong base",          "release-gate.sh", '"$BUILD" "$REPO" "$FULL" "$BASE"', '"$BUILD" "$REPO" "$FULL" "$FULL"'),
 ("R13 the tag is truncated",                 "release-gate.sh", '${FULL:0:12}${TAG_SUFFIX}', '${FULL:0:7}${TAG_SUFFIX}'),
 ("R14 the default smoke profile changes",    "release-gate.sh", '${SMOKE_ARGS:---health compose}', '${SMOKE_ARGS:---health image}', 2),
 ("R15 the smoke tests another tag",          "release-gate.sh", '"$SMOKE" ${SMOKE_ARGS:---health compose} "$TAG"', '"$SMOKE" ${SMOKE_ARGS:---health compose} latest'),
 ("R16 the default recipe is the Trixie reference image", "release-gate.sh", 'ops/rowboat-fix/Dockerfile.headless-bookworm}', 'ops/rowboat-fix/Dockerfile.headless}'),
 ("R17 the default tag suffix is dropped",    "release-gate.sh", 'export TAG_SUFFIX=${TAG_SUFFIX--bookworm}', 'export TAG_SUFFIX=${TAG_SUFFIX-}'),
 ("R19 the identity check looks at another tag", "release-gate.sh", 'REV=$(image_revision "$TAG" 2>&1)', 'REV=$(image_revision "${TAG}x" 2>&1)'),
]
# 0. The baseline: the controls must PASS on the unmodified scripts, and there must be a plausible number of them. Without this, a
#    broken harness (every run failing, or no control running) would let every mutant count as "caught".
MIN_CONTROLS = 90
b = subprocess.run(["bash", os.path.join(HERE, "test-release-gate.sh")], capture_output=True, text=True, timeout=600)
m = re.search(r"RESULT: (\d+) passed, (\d+) failed", b.stdout)
if b.returncode != 0 or not m or int(m.group(2)) != 0 or int(m.group(1)) < MIN_CONTROLS:
    print(f"BASELINE FAILED: the controls do not pass on the unmodified scripts (exit {b.returncode}, {m.group(0) if m else 'no RESULT line'}, need at least {MIN_CONTROLS} passing)")
    print("\n".join(l for l in b.stdout.splitlines() if l.startswith("FAIL ")))
    sys.exit(2)
print(f"baseline: {m.group(1)} controls pass on the unmodified scripts")
caught = survived = bad = 0
for ent in M:
    mid, rel, old, new = ent[:4]
    want = ent[4] if len(ent) > 4 else 1
    d = tempfile.mkdtemp(prefix="gate-mutant-")
    try:
        dst = os.path.join(d, "rowboat-fix"); shutil.copytree(HERE, dst)
        p = os.path.join(dst, rel); s = open(p).read()
        if s.count(old) != want:
            print(f"BAD PATTERN  {mid}: {s.count(old)} match(es) of the pattern in {rel}, expected {want}"); bad += 1; continue
        open(p, "w").write(s.replace(old, new))
        r = subprocess.run(["bash", os.path.join(dst, "test-release-gate.sh")], capture_output=True, text=True, timeout=600)
        first = next((l for l in r.stdout.splitlines() if l.startswith("FAIL ")), "")
        if r.returncode != 0 and first:
            caught += 1
            print(f"caught    {mid}   <- {first[6:90]}")
        elif r.returncode != 0:
            survived += 1; print(f"BROKEN    {mid}: the controls failed without a failing control (the harness itself broke): not a catch")
        else:
            survived += 1; print(f"SURVIVED  {mid}")
    finally:
        shutil.rmtree(d, ignore_errors=True)
print(f"\nmutations: {len(M)}; caught {caught}; survived {survived}; bad patterns {bad}")
sys.exit(0 if survived == 0 and bad == 0 else 1)
PYEND
