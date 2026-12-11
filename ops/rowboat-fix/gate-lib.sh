# gate-lib.sh — the fail-closed step runner of the release gate (2026-12-10).
#
# WHY. The previous runner printed "### <step> => exit N" for every step but itself returned the status of its last
# `echo`, so the gate script exited 0 whatever failed, and the host wrapper then reported the status of a final `grep`.
# A failing typecheck was only noticed by reading the lines. Here a step that exits non-zero, cannot start or is killed
# FAILS the gate, and the gate passes only when at least one step ran, every step exited 0 and gate_finish said so.
#
# USAGE (source it, or concatenate it in front of a steps file as full-gate.sh does; it is meant for `bash`):
#   gate_step "lint" npm run lint            # runs the command, prints a tail of its output and "### lint => exit N"
#   GATE_TAIL=60 gate_step "tests" bash -c '…'   # more of the tail for this step
#   GATE_FILTER='Tests |FAIL' gate_step …    # print only the matching lines of the output (ANSI colours stripped)
#   gate_fail "smoke" "image build failed"   # register a failed step without running anything (a skipped mandatory step)
#   gate_finish                              # MUST be the last command: its status is the script's status
#
# gate_step itself always returns 0, so a failing step never aborts the later ones (every failure is reported once). A step
# is an external command (or a builtin such as `true`): a step with no command, which is what an unquoted empty variable
# produces, is a FAILURE, and a shell function (or `eval`, `source`, `.`, `exec`, `builtin`, `command`) is refused, because bash
# switches `errexit` off inside anything called as `cmd || …` and the inner failures of code that runs in THIS shell would pass
# (use `bash -c '…'` for compound steps). The verdict is gate_finish's. A script that exits early, is killed or never reaches
# gate_finish prints no PASS line, and the wrapper (full-gate.sh) treats that as a failure.
#
# GATE_NONCE (set by the wrapper, absent when used by hand) is repeated on the PASS line, so that output printed by a
# step, which cannot know it, cannot forge a pass.
GATE_STEPS_RUN=0
GATE_FAILED=()

gate_step() { # gate_step <name> <command...>
  local name=${1:-}; shift || true
  [ -n "$name" ] || { gate_fail "(unnamed step)" "gate_step needs a name"; return 0; }
  if [ "$#" -eq 0 ] || [ -z "${1:-}" ]; then gate_fail "$name" "no command was given"; return 0; fi
  if [ "$(type -t "$1")" = function ]; then gate_fail "$name" "a shell function cannot be a step: its failures would be masked; use bash -c"; return 0; fi
  case "$1" in eval|source|.|exec|builtin|command) gate_fail "$name" "'$1' runs code in this shell with errexit off, or replaces the shell: use bash -c"; return 0 ;; esac
  local out rc=0
  out=$(mktemp) || { gate_fail "$name" "could not create a temporary file"; return 0; }
  echo "### $name"
  "$@" >"$out" 2>&1 || rc=$?
  if [ -n "${GATE_FILTER:-}" ]; then
    { grep -E "$GATE_FILTER" "$out" || true; } | sed 's/\x1b\[[0-9;]*m//g' | tail -n "${GATE_TAIL:-25}"
  else
    tail -n "${GATE_TAIL:-25}" "$out"
  fi
  rm -f "$out"
  echo "### $name => exit $rc"
  GATE_STEPS_RUN=$((GATE_STEPS_RUN + 1))
  if [ "$rc" -ne 0 ]; then GATE_FAILED+=("$name (exit $rc)"); fi
  return 0
}

gate_fail() { # gate_fail <name> <reason>: a mandatory step that could not run counts as a failure, never as a skip
  echo "### $1 => not run: $2"
  GATE_STEPS_RUN=$((GATE_STEPS_RUN + 1))
  GATE_FAILED+=("$1 ($2)")
  return 0
}

gate_finish() {
  if [ "$GATE_STEPS_RUN" -eq 0 ]; then
    echo "### GATE FAIL: no step ran"
    return 1
  fi
  if [ "${#GATE_FAILED[@]}" -gt 0 ]; then
    local list="" item
    for item in "${GATE_FAILED[@]}"; do list="${list:+$list; }$item"; done
    echo "### GATE FAIL: ${#GATE_FAILED[@]} of $GATE_STEPS_RUN steps failed: $list"
    return 1
  fi
  echo "### GATE PASS${GATE_NONCE:+ [$GATE_NONCE]}: $GATE_STEPS_RUN steps, all exited 0"
  return 0
}
