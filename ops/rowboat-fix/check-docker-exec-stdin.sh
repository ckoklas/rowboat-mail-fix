#!/usr/bin/env bash
# Finds `docker exec` commands that hand the container a script on stdin WITHOUT -i.
#   usage: check-docker-exec-stdin.sh [file ...]     (default: every *.sh and *.md under ops/ and docs/ of this repo)
#   exit 0: none found   exit 1: at least one (printed as file:line)   exit 2: usage
#
# Why (2026-12-10): `docker exec CTR python3 - <<'PY' ...` without -i gives python an EMPTY stdin. It runs an empty program,
# exits 0 and prints nothing, which reads as "the diagnostic found nothing". Correct: `docker exec -i CTR python3 -`.
# `docker compose exec` attaches stdin by default (use -T when there is no terminal) and is not checked here.
#
# A command NEEDS stdin when its own text (up to the next ; & | or )) has a heredoc, a here-string or a `<` redirect, when it is
# the target of a pipe, or when it runs an interpreter that reads its program from stdin (`python3 -`, `node -`, `sh -s`).
# It HAS stdin when docker's own options, those before the container name, include -i, -it, -ti or --interactive: an -i that
# belongs to the container's command (`grep -i`) does not count. `docker container exec` and global options (-H x, --context x)
# are understood. A line that deliberately shows the broken form (documentation) carries the marker rc-allow-no-stdin.
# Not followed: aliases, a shell variable standing for docker, and a second docker exec on the same logical line.
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
if [ $# -gt 0 ]; then FILES=("$@"); else mapfile -t FILES < <(find "$ROOT/ops" "$ROOT/docs" -type f \( -name '*.sh' -o -name '*.md' \) -not -path '*/node_modules/*' | sort); fi

EXEC_RE='docker[[:space:]]+((-H|--host|--context|-c|-l|--log-level)[[:space:]]+[^[:space:]]+[[:space:]]+)*(container[[:space:]]+)?exec([[:space:]]|$)'
REDIRECT_RE='(^|[[:space:]])<[[:space:]]*[^[:space:]<(]'

# returns 0 when the logical line is a docker exec that reads stdin without -i (a finding)
finding() {
  local text=$1 bare before after seg
  # quoted strings, <placeholders>, fd duplications (2>&1, &>f) and trailing comments are not part of the command's structure
  bare=$(sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g; s/<[A-Za-z][A-Za-z0-9_.-]*>//g; s/[0-9]*>&[0-9-]*//g; s/&>[^[:space:]]*//g; s/[[:space:]]#.*\$//" <<<"$text")
  [[ "$bare" =~ $EXEC_RE ]] || return 1
  local matched=${BASH_REMATCH[0]}
  before=${bare%%"$matched"*}
  after=${bare#*"$matched"}
  seg=${after%%[;&|)]*}

  local needs=0 has_i=0 piped=0
  [[ "$before" =~ (^|[^|])\|[[:space:]]*(sudo[[:space:]]+)?$ ]] && piped=1
  { [[ "$seg" == *"<<"* ]] || [[ "$seg" =~ $REDIRECT_RE ]] || [ "$piped" = 1 ]; } && needs=1

  local -a tok; read -ra tok <<<"$seg"
  local i=0 t
  while [ "$i" -lt "${#tok[@]}" ]; do
    t=${tok[$i]}
    case "$t" in
      --interactive) has_i=1 ;;
      -e|-u|-w|--env|--user|--workdir|--env-file|--detach-keys) i=$((i+1)) ;;   # these take a value
      --*) ;;
      -[A-Za-z]*) [[ "$t" =~ ^-[A-Za-z]*i[A-Za-z]*$ ]] && has_i=1 ;;
      *) break ;;                                                                # the container name
    esac
    i=$((i+1))
  done
  local -a rest=("${tok[@]:$((i+1))}")
  if [[ "${rest[0]:-}" =~ ^(python3?|node|bash|sh)$ ]]; then
    local a
    for a in "${rest[@]:1}"; do if [ "$a" = "-" ] || [ "$a" = "-s" ]; then needs=1; fi; done
  fi
  [ "$needs" = 1 ] && [ "$has_i" = 0 ]
}

found=0
for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "no such file: $f" >&2; exit 2; }
  n=0; start=0; acc=""
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n+1))
    [ -z "$acc" ] && start=$n
    # comment-only lines of shell files are prose, not commands
    if [[ "$f" == *.sh && "$acc" == "" && "$line" =~ ^[[:space:]]*# ]]; then continue; fi
    if [[ "$line" =~ \\[[:space:]]*$ ]]; then acc+="${line%\\} "; continue; fi
    acc+="$line"
    # a markdown table row is prose even when a cell shows a command
    if ! { [[ "$f" == *.md ]] && [[ "$acc" =~ ^[[:space:]]*\| ]]; } && [[ "$acc" != *rc-allow-no-stdin* ]] && finding "$acc"; then
      printf '%s:%s: docker exec reads stdin but has no -i: %s\n' "$f" "$start" "$(tr -s ' ' <<<"$acc" | cut -c1-160)"  # rc-allow-no-stdin: this line is the report message, not a command
      found=1
    fi
    acc=""
  done < "$f"
done
[ "$found" -eq 0 ]
