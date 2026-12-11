#!/usr/bin/env bash
# Upgrade and rollback over ONE persistent volume, with real images (2026-12-10).
#   usage: upgrade-rollback-smoke.sh [--port N] [--allow-same] <old-image> <new-image>
#
# Three runs on one disposable volume holding synthetic state, each under the production runtime profile of rc-smoke.sh
# (UID 10001, 2 CPUs, 3 GiB, all capabilities dropped, no-new-privileges, --network none, the Compose health profile):
#   1. OLD   the release in production writes and reads its state;
#   2. NEW   the candidate starts on that same volume (the upgrade): healthy, the server key (the auth identity) and the
#            configuration are unchanged, a mirror it did not touch is byte-identical, every note is still readable through the
#            authenticated RPC (the harness writes a further note into the work directory with `docker exec`, and the check is that the
#            server LISTS it: the server's own write path is not exercised), and it stops cleanly;
#   3. OLD   the previous release starts on the volume the candidate has used (the rollback): the same checks, and it reads
#            what the candidate wrote.
# It proves that neither direction needs a migration, a repair or a deletion for the state a server holds when no mailbox is
# connected. It does NOT exercise a mailbox: the Outlook state formats and the rollback matrix are the job of the
# reliability scenarios (D). It refuses to compare an image with itself (that proves nothing about versions) unless --allow-same is
# given, which exists only to test the script's own mechanics. Offline, synthetic, throwaway: every object it creates is named
# rowboatfix-ur-* and labelled rowboatfix=1; only those are removed.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
unset RC_HEALTH_INTERVAL RC_HEALTH_TIMEOUT RC_HEALTH_RETRIES RC_HEALTH_START_PERIOD RC_DEFAULT_PORT
# shellcheck source=smoke-lib.sh
. "$HERE/smoke-lib.sh"

PORT=$RC_DEFAULT_PORT; OLD=""; NEW=""; ALLOW_SAME=0
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT=${2:?--port needs a number}; shift 2 ;;
    --allow-same) ALLOW_SAME=1; shift ;;
    -*)     echo "unknown option: $1" >&2; exit 2 ;;
    *)      if [ -z "$OLD" ]; then OLD=$1; elif [ -z "$NEW" ]; then NEW=$1; else echo "too many arguments" >&2; exit 2; fi; shift ;;
  esac
done
[ -n "$OLD" ] && [ -n "$NEW" ] || { echo "usage: upgrade-rollback-smoke.sh [--port N] [--allow-same] <old-image> <new-image>" >&2; exit 2; }
[[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$PORT" -le 65535 ] || { echo "--port must be a TCP port" >&2; exit 2; }
for img in "$OLD" "$NEW"; do docker image inspect "$img" >/dev/null 2>&1 || { echo "no such image: $img" >&2; exit 2; }; done
if [ "$(docker image inspect -f '{{.Id}}' "$OLD")" = "$(docker image inspect -f '{{.Id}}' "$NEW")" ] && [ "$ALLOW_SAME" != 1 ]; then
  echo "the old and the new image are the same image: an upgrade of an image to itself proves nothing (--allow-same tests the script's own mechanics)" >&2; exit 2
fi

RUN_FLAGS=(--network none --user 10001:10001 --cpus 2 --memory 3g --cap-drop ALL --security-opt no-new-privileges
           -e ROWBOAT_TELEMETRY_DISABLED=1 -e DO_NOT_TRACK=1 --label rowboatfix=1)
mapfile -t HEALTH_FLAGS < <(rc_compose_health_flags "$PORT")
RUN_FLAGS+=("${HEALTH_FLAGS[@]}")
NAME=rowboatfix-ur-$$
VOL=rowboatfix_ur_data_$$
PASS=0; FAIL=0
ok()  { echo "PASS  $*"; PASS=$((PASS+1)); }
bad() { echo "FAIL  $*"; FAIL=$((FAIL+1)); }
check() { local d=$1; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1; docker volume rm "$VOL" >/dev/null 2>&1; }
trap cleanup EXIT

docker volume create --label rowboatfix=1 "$VOL" >/dev/null
# Synthetic state in the formats a server with ingestion disabled holds (the seed of rc-smoke.sh).
docker run --rm --network none --user root --entrypoint sh -v "$VOL":/data --label rowboatfix=1 "$OLD" -c '
  mkdir -p /data/.rowboat/config /data/.rowboat/gmail_sync /data/.rowboat/knowledge/People
  cat > /data/.rowboat/config/knowledge_sources.json <<JSON
{"sources":[
 {"id":"gmail","provider":"gmail","enabled":false,"artifactDir":"gmail_sync","syncMode":"file","scopes":[]},
 {"id":"fireflies-meetings","provider":"meeting","enabled":false,"artifactDir":"knowledge/Meetings/fireflies","syncMode":"file","scopes":[]},
 {"id":"granola-meetings","provider":"meeting","enabled":false,"artifactDir":"knowledge/Meetings/granola","syncMode":"file","scopes":[]},
 {"id":"rowboat-meetings","provider":"meeting","enabled":false,"artifactDir":"knowledge/Meetings/rowboat","syncMode":"file","scopes":[]}
]}
JSON
  printf -- "---\nimportance: important\ncategory: correspondence\nknowledge: extract\nclassified_at: \"2026-12-01T00:00:00Z\"\n---\n\n# Synthetic thread\n" > /data/.rowboat/gmail_sync/synthetic.md
  printf "# Synthetic Person\n\nsynthetic note that must survive every start\n" > /data/.rowboat/knowledge/People/Synthetic.md
  chown -R 10001:10001 /data'

start() { docker run -d --name "$NAME" "${RUN_FLAGS[@]}" -v "$VOL":/home/rowboat "$1" >/dev/null; }
wait_healthy() {
  for _ in $(seq 1 90); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME" 2>/dev/null)" = healthy ] && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = true ] || return 1
    sleep 2
  done
  return 1
}
rpc() { # rpc <channel> <json-body> [auth: yes|no] → "<status> <body>"
  docker exec -e CH="$1" -e BODY="$2" -e AUTH="${3:-yes}" -e RC_PORT="$PORT" "$NAME" node -e '
    const fs=require("fs");const key=fs.readFileSync(process.env.ROWBOAT_WORKDIR+"/server-key","utf8").trim();
    const h={"content-type":"application/json"}; if(process.env.AUTH==="yes") h.authorization="Bearer "+key;
    fetch("http://127.0.0.1:"+process.env.RC_PORT+"/rpc/"+process.env.CH,{method:"POST",headers:h,body:process.env.BODY})
      .then(async r=>console.log(r.status+" "+(await r.text()).slice(0,600))).catch(e=>{console.log("ERR "+e.message);process.exit(1)})'
}
# The files whose bytes must not change when another version of the server starts on the volume.
manifest() { docker run --rm --network none --user root --entrypoint sh -v "$VOL":/data --label rowboatfix=1 "$OLD" -c \
  'cd /data/.rowboat && sha256sum server-key config/knowledge_sources.json gmail_sync/synthetic.md knowledge/People/Synthetic.md'; }
stop_clean() { docker stop -t 30 "$NAME" >/dev/null; [ "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = 0 ]; }
no_crash_in_log() { ! docker logs "$NAME" 2>&1 | grep -Eqi 'unhandledRejection|uncaught|FATAL|Cannot find module'; }
note_listed() { [ -n "$1" ] && rpc 'workspace:readdir' '{"path":"knowledge/People"}' | grep -q "^200.*$1"; }
# Protected routes still need the bearer token, and the key that already exists still opens them.
auth_unchanged() { rpc 'workspace:getRoot' '{}' no | grep -q '^401' && rpc 'workspace:readdir' '{"path":"knowledge/People"}' | grep -q '^200'; }

phase() { # phase <title> <image> <note it must find> <note it writes, or ''>
  echo "== $1 ($2)"
  docker rm -f "$NAME" >/dev/null 2>&1
  start "$2"
  check "$1: reaches healthy under the production profile" wait_healthy
  check "$1: the server key and every untouched file are byte-identical to the first manifest" test "$(manifest)" = "$MANIFEST"
  check "$1: an unauthenticated RPC is still refused (401) and the existing key still works" auth_unchanged
  check "$1: reads the synthetic note" note_listed Synthetic.md
  [ -z "$3" ] || check "$1: lists the note the previous version's run left ($3)" note_listed "$3"
  if [ -n "$4" ]; then
    docker exec "$NAME" sh -c "printf '# marker\n\nwritten during this run\n' > \"\$ROWBOAT_WORKDIR/knowledge/People/$4\""
    check "$1: the server lists the note the harness wrote into the work directory ($4)" note_listed "$4"
  fi
  check "$1: no crash or missing-module line in the log" no_crash_in_log
  check "$1: stops cleanly (exit 0 on SIGTERM)" stop_clean
}

MANIFEST=""
echo "== first start establishes the manifest (the server creates its key on first boot)"
start "$OLD"
check "old release: reaches healthy on the fresh volume" wait_healthy
MANIFEST=$(manifest)
echo "$MANIFEST" | sed 's/^\([0-9a-f]\{12\}\)[0-9a-f]*/\1…/'
check "old release: the manifest covers all four files" test "$(echo "$MANIFEST" | wc -l)" -eq 4
docker exec "$NAME" sh -c 'printf "# marker\n\nwritten by the old release\n" > "$ROWBOAT_WORKDIR/knowledge/People/OldMarker.md"'
check "old release: stops cleanly" stop_clean

# Control: the manifest check can fail. Change one byte of the mirror on the volume and the comparison must notice.
docker run --rm --network none --user root --entrypoint sh -v "$VOL":/data --label rowboatfix=1 "$OLD" -c 'printf x >> /data/.rowboat/gmail_sync/synthetic.md'
check "control: a mirror changed by one byte IS reported as different" test "$(manifest)" != "$MANIFEST"
docker run --rm --network none --user root --entrypoint sh -v "$VOL":/data --label rowboatfix=1 "$OLD" -c 'truncate -s -1 /data/.rowboat/gmail_sync/synthetic.md'
check "control: restoring it makes the manifest equal again" test "$(manifest)" = "$MANIFEST"

phase "upgrade: new candidate on the old release's volume" "$NEW" OldMarker.md NewMarker.md
phase "rollback: old release on the candidate's volume" "$OLD" NewMarker.md ""

echo; echo "RESULT: $PASS passed, $FAIL failed (old $OLD, new $NEW)"
[ "$FAIL" -eq 0 ]
