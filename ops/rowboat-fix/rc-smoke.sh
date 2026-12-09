#!/usr/bin/env bash
# Release-candidate runtime lifecycle check (program scenario H).
#   usage: rc-smoke.sh <image-tag>
#
# Runs the candidate as a real headless server against a SYNTHETIC, disposable
# volume: no published ports, --network none, no Docker socket, no production
# mounts or credentials. Everything it creates is named rowboatfix-rc-* and
# labelled rowboatfix=1; only those resources are removed at the end.
set -uo pipefail
IMAGE=${1:?usage: rc-smoke.sh <image-tag>}
NAME=rowboatfix-rc-$$
VOL=rowboatfix_rc_data_$$
PASS=0; FAIL=0
ok()   { echo "PASS  $*"; PASS=$((PASS+1)); }
bad()  { echo "FAIL  $*"; FAIL=$((FAIL+1)); }
check() { local d=$1; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1; docker volume rm "$VOL" >/dev/null 2>&1; }
trap cleanup EXIT

docker volume create --label rowboatfix=1 "$VOL" >/dev/null
# Seed a synthetic work dir with the candidate's own node: ingestion sources
# DISABLED (the incident mitigation), one stamped email mirror, one note.
docker run --rm --network none --user root --entrypoint sh -v "$VOL":/data --label rowboatfix=1 "$IMAGE" -c '
  mkdir -p /data/config /data/gmail_sync /data/knowledge/People
  cat > /data/config/knowledge_sources.json <<JSON
{"sources":[
 {"id":"gmail","provider":"gmail","enabled":false,"artifactDir":"gmail_sync","syncMode":"file","scopes":[]},
 {"id":"fireflies-meetings","provider":"meeting","enabled":false,"artifactDir":"knowledge/Meetings/fireflies","syncMode":"file","scopes":[]},
 {"id":"granola-meetings","provider":"meeting","enabled":false,"artifactDir":"knowledge/Meetings/granola","syncMode":"file","scopes":[]},
 {"id":"rowboat-meetings","provider":"meeting","enabled":false,"artifactDir":"knowledge/Meetings/rowboat","syncMode":"file","scopes":[]}
]}
JSON
  printf -- "---\nimportance: important\ncategory: correspondence\nknowledge: extract\nclassified_at: \"2026-12-01T00:00:00Z\"\n---\n\n# Synthetic thread\n" > /data/gmail_sync/synthetic.md
  printf "# Synthetic Person\n\nsynthetic note that must survive a restart\n" > /data/knowledge/People/Synthetic.md
  chown -R 10001:10001 /data'

SHA_CFG_BEFORE=$(docker run --rm --network none --entrypoint sh -v "$VOL":/data "$IMAGE" -c 'sha256sum /data/config/knowledge_sources.json | cut -d" " -f1')

start() {
  docker run -d --name "$NAME" --network none --cpus 2 --memory 2g --label rowboatfix=1 \
    -v "$VOL":/home/rowboat/.rowboat "$IMAGE" >/dev/null
}
wait_healthy() {
  for _ in $(seq 1 90); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME" 2>/dev/null)" = healthy ] && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = true ] || return 1
    sleep 2
  done
  return 1
}
rpc() { # rpc <channel> <json-body> [auth: yes|no]  → prints "<status> <body>"
  docker exec -e CH="$1" -e BODY="$2" -e AUTH="${3:-yes}" "$NAME" node -e '
    const fs=require("fs");const dir=process.env.ROWBOAT_WORKDIR;
    const key=fs.readFileSync(dir+"/server-key","utf8").trim();
    const h={"content-type":"application/json"}; if(process.env.AUTH==="yes") h.authorization="Bearer "+key;
    fetch("http://127.0.0.1:"+process.env.ROWBOAT_SERVER_PORT+"/rpc/"+process.env.CH,{method:"POST",headers:h,body:process.env.BODY})
      .then(async r=>console.log(r.status+" "+(await r.text()).slice(0,400))).catch(e=>{console.log("ERR "+e.message);process.exit(1)})'
}

echo "== image"; docker image inspect "$IMAGE" --format 'id={{.Id}} user={{.Config.User}} revision={{index .Config.Labels "org.opencontainers.image.revision"}}'
echo "== start #1"; start
check "container reaches healthy" wait_healthy
docker logs "$NAME" 2>&1 | head -20

check "network mode is none (no external or production contact possible)" test "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$NAME")" = none
check "no ports published" test -z "$(docker port "$NAME")"
check "no docker socket / privileged" test "$(docker inspect -f '{{.HostConfig.Privileged}}' "$NAME")" = false

H=$(docker exec "$NAME" node -e 'fetch("http://127.0.0.1:"+process.env.ROWBOAT_SERVER_PORT+"/health").then(r=>r.json()).then(j=>console.log(JSON.stringify(j)))')
echo "health: $H"
check "/health identifies rowboat-server" bash -c "echo '$H' | grep -q '\"name\":\"rowboat-server\"'"
R=$(rpc 'workspace:getRoot' '{}' no); echo "unauthenticated RPC: $R"
check "protected routes still require the bearer token (auth unchanged)" bash -c "echo '$R' | grep -q '^401'"
R=$(rpc 'workspace:readdir' '{"path":"knowledge/People"}'); echo "authenticated readdir: $R"
check "authenticated RPC works and existing knowledge is accessible" bash -c "echo '$R' | grep -q '^200' && echo '$R' | grep -q 'Synthetic.md'"

echo "== let the background services run through several graph-builder ticks (15 s each)"
sleep 50
LOGS=$(docker logs "$NAME" 2>&1)
check "disabled ingestion stays disabled (graph builder found nothing to process)" bash -c "! echo \"\$1\" | grep -q 'new/changed files in gmail'" _ "$LOGS"
check "no unhandled errors / crashes in the log" bash -c "! echo \"\$1\" | grep -Eqi 'unhandledRejection|uncaught|FATAL|Cannot find module'" _ "$LOGS"
check "container still healthy after background ticks" test "$(docker inspect -f '{{.State.Health.Status}}' "$NAME")" = healthy

echo "== persistence across restart"
docker exec "$NAME" sh -c 'printf "# marker\n\nwritten before restart\n" > "$ROWBOAT_WORKDIR/knowledge/People/Marker.md"'
KEY1=$(docker exec "$NAME" sh -c 'sha256sum "$ROWBOAT_WORKDIR/server-key" | cut -d" " -f1')
docker restart -t 20 "$NAME" >/dev/null
check "container healthy after restart" wait_healthy
KEY2=$(docker exec "$NAME" sh -c 'sha256sum "$ROWBOAT_WORKDIR/server-key" | cut -d" " -f1')
check "synthetic state retained across restart (note, marker, mirror)" docker exec "$NAME" sh -c 'cd "$ROWBOAT_WORKDIR" && grep -q "must survive a restart" knowledge/People/Synthetic.md && grep -q "written before restart" knowledge/People/Marker.md && test -f gmail_sync/synthetic.md'
check "server key (auth identity) unchanged by restart" test "$KEY1" = "$KEY2"
SHA_CFG_AFTER=$(docker exec "$NAME" sh -c 'sha256sum "$ROWBOAT_WORKDIR/config/knowledge_sources.json" | cut -d" " -f1')
check "knowledge_sources.json byte-identical (never re-enabled, never rewritten)" test "$SHA_CFG_BEFORE" = "$SHA_CFG_AFTER"
check "mirror byte-stable (not rewritten by the running services)" docker exec "$NAME" sh -c 'cd "$ROWBOAT_WORKDIR" && grep -q "classified_at: \"2026-12-01T00:00:00Z\"" gmail_sync/synthetic.md'
R=$(rpc 'workspace:readdir' '{"path":"knowledge/People"}'); echo "readdir after restart: $R"
check "RPC works after restart" bash -c "echo '$R' | grep -q '^200'"

echo "== clean shutdown"
docker stop -t 30 "$NAME" >/dev/null
EXITCODE=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
echo "exit code: $EXITCODE"
check "stops cleanly (exit 0, handled SIGTERM)" test "$EXITCODE" = 0
check "no lock file left behind that blocks a restart" docker run --rm --network none --entrypoint sh -v "$VOL":/data "$IMAGE" -c 'ls /data | grep -qi "\.lock$" && ls /data | grep -i "\.lock$" && exit 1 || exit 0'

echo "== positive control for the ingestion check: the SAME mirror with the source ENABLED must be picked up"
CVOL=${VOL}_ctl; CNAME=${NAME}-ctl
docker volume create --label rowboatfix=1 "$CVOL" >/dev/null
docker run --rm --network none --user root --entrypoint sh -v "$CVOL":/data -v "$VOL":/src:ro --label rowboatfix=1 "$IMAGE" -c '
  mkdir -p /data/config /data/gmail_sync && cp /src/gmail_sync/synthetic.md /data/gmail_sync/
  printf "%s" "{\"sources\":[{\"id\":\"gmail\",\"provider\":\"gmail\",\"enabled\":true,\"artifactDir\":\"gmail_sync\",\"syncMode\":\"file\",\"scopes\":[]}]}" > /data/config/knowledge_sources.json
  chown -R 10001:10001 /data'
docker run -d --name "$CNAME" --network none --cpus 2 --memory 2g --label rowboatfix=1 -v "$CVOL":/home/rowboat/.rowboat "$IMAGE" >/dev/null
sleep 45
CLOGS=$(docker logs "$CNAME" 2>&1)
check "control: an ENABLED source IS picked up (so the disabled-source check can fail)" bash -c "echo \"\$1\" | grep -q 'new/changed files in gmail'" _ "$CLOGS"
docker rm -f "$CNAME" >/dev/null 2>&1; docker volume rm "$CVOL" >/dev/null 2>&1

echo; echo "RESULT: $PASS passed, $FAIL failed (image $IMAGE)"
[ "$FAIL" -eq 0 ]
