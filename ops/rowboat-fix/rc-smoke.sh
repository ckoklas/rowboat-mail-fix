#!/usr/bin/env bash
# Release-candidate runtime lifecycle check (program scenario H).
#   usage: rc-smoke.sh <image-tag>
#
# Runs the candidate as a real headless server against a SYNTHETIC, disposable
# volume: no published ports, --network none, no Docker socket, no production
# mounts or credentials. Named containers/volumes are rowboatfix-rc-* and every
# helper container carries the label rowboatfix=1; only those are removed.
#
# 2026-12-09: the container runs under the hardened runtime profile of a Debian 12 deployment
# (UID/GID 10001:10001, 2 CPUs, 3 GiB, all capabilities dropped, no-new-privileges, telemetry off,
# the persistent home mounted at /home/rowboat with the work dir /home/rowboat/.rowboat) and the
# script asserts the image and the running container match it (ops/rowboat-fix/Dockerfile.headless-bookworm).
# It targets that image: the older Trixie Dockerfile.headless declares a VOLUME at .rowboat that
# would nest an anonymous volume under the /home/rowboat mount. It is OFFLINE: it cannot validate
# any live provider, ACP, Harbor or mailbox connectivity, and it does not.
set -uo pipefail
IMAGE=${1:?usage: rc-smoke.sh <image-tag>}
RUN_FLAGS=(--network none --user 10001:10001 --cpus 2 --memory 3g --cap-drop ALL --security-opt no-new-privileges
           -e ROWBOAT_TELEMETRY_DISABLED=1 -e DO_NOT_TRACK=1 --label rowboatfix=1)
NAME=rowboatfix-rc-$$
VOL=rowboatfix_rc_data_$$
PASS=0; FAIL=0
ok()   { echo "PASS  $*"; PASS=$((PASS+1)); }
bad()  { echo "FAIL  $*"; FAIL=$((FAIL+1)); }
check() { local d=$1; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }
cleanup() { docker rm -f "$NAME" "$NAME-ctl" "$NAME-fresh" >/dev/null 2>&1; docker volume rm "$VOL" "${VOL}_ctl" "${VOL}_fresh" >/dev/null 2>&1; }
trap cleanup EXIT

docker volume create --label rowboatfix=1 "$VOL" >/dev/null
# Seed a synthetic work dir with the candidate's own node: ingestion sources
# DISABLED (the incident mitigation), one stamped email mirror, one note.
docker run --rm --network none --user root --entrypoint sh -v "$VOL":/data --label rowboatfix=1 "$IMAGE" -c '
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
  printf "# Synthetic Person\n\nsynthetic note that must survive a restart\n" > /data/.rowboat/knowledge/People/Synthetic.md
  chown -R 10001:10001 /data'

SHA_CFG_BEFORE=$(docker run --rm --network none --label rowboatfix=1 --entrypoint sh -v "$VOL":/data "$IMAGE" -c 'sha256sum /data/.rowboat/config/knowledge_sources.json | cut -d" " -f1')

start() { # start [name] [volume]
  docker run -d --name "${1:-$NAME}" "${RUN_FLAGS[@]}" -v "${2:-$VOL}":/home/rowboat "$IMAGE" >/dev/null
}
wait_healthy() { # wait_healthy [name]
  local n=${1:-$NAME}
  for _ in $(seq 1 90); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$n" 2>/dev/null)" = healthy ] && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$n" 2>/dev/null)" = true ] || return 1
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

echo "== production-compatible runtime conditions (image + running container)"
echo "run flags: ${RUN_FLAGS[*]}"
insp() { docker inspect -f "$1" "$NAME"; }
x() { docker exec "$NAME" "$@"; }
is_bookworm() { x sh -c '. /etc/os-release && [ "$VERSION_CODENAME" = bookworm ]'; }
is_node22() { x node -e 'process.exit(process.versions.node.startsWith("22.")?0:1)'; }
app_dir() { [ "$(insp '{{.Config.WorkingDir}}')" = /app ] && x test -f /app/rowboat-server.cjs; }
runs_as_10001() { [ "$(x id -u)" = 10001 ] && [ "$(x id -g)" = 10001 ]; }
workdir_on_home() { [ "$(x printenv ROWBOAT_WORKDIR)" = /home/rowboat/.rowboat ] && insp '{{range .Mounts}}{{.Destination}} {{end}}' | grep -q '/home/rowboat '; }
port_3220() { [ "$(x printenv ROWBOAT_SERVER_PORT)" = 3220 ] && x node -e 'fetch("http://127.0.0.1:3220/health").then(r=>r.json()).then(j=>process.exit(j.ok?0:1)).catch(()=>process.exit(1))'; }
healthcheck_defined() { docker image inspect "$IMAGE" --format '{{json .Config.Healthcheck.Test}}' | grep -q '/health'; }
caps_dropped() { [ "$(insp '{{.HostConfig.CapDrop}}')" = '[ALL]' ] && [ "$(x sh -c 'grep -E "^(CapBnd|CapEff):" /proc/1/status | cut -f2' | tr -d '\n')" = 00000000000000000000000000000000 ]; }
no_new_privs() { insp '{{.HostConfig.SecurityOpt}}' | grep -q no-new-privileges && x grep -Eq 'NoNewPrivs:[[:space:]]*1' /proc/1/status; }
two_cpus() { [ "$(insp '{{.HostConfig.NanoCpus}}')" = 2000000000 ] && x cat /sys/fs/cgroup/cpu.max | grep -q '^200000 100000'; }
three_gib() { [ "$(insp '{{.HostConfig.Memory}}')" = 3221225472 ] && [ "$(x cat /sys/fs/cgroup/memory.max)" = 3221225472 ]; }
# No startup log line is produced either way (the analytics module is only consulted when an event is
# captured), so this is a CONFIGURATION assertion, not a runtime observation: the opt-out env is set, no
# PostHog project key is in the environment or embedded in the bundle (the key is read from the environment
# at runtime, analytics/posthog.ts), and --network none makes any egress impossible regardless.
telemetry_off() { [ "$(x printenv ROWBOAT_TELEMETRY_DISABLED)" = 1 ] && [ "$(x printenv DO_NOT_TRACK)" = 1 ] && [ -z "$(x printenv POSTHOG_KEY)$(x printenv VITE_PUBLIC_POSTHOG_KEY)" ] && ! x grep -Eq 'phc_[A-Za-z0-9]{20,}' /app/rowboat-server.cjs; }
probe_sees_posthog() { x grep -q 'us.i.posthog.com' /app/rowboat-server.cjs; }
workdir_owned() { x sh -c 'cd "$ROWBOAT_WORKDIR" && [ "$(stat -c %u:%g . server-key | sort -u)" = 10001:10001 ]'; }
check "image platform is linux/amd64" test "$(docker image inspect "$IMAGE" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
check "base is Debian 12 (bookworm)" is_bookworm
check "node is v22" is_node22
check "application directory is /app (working dir /app, server bundle present)" app_dir
check "image user is 10001:10001" test "$(docker image inspect "$IMAGE" --format '{{.Config.User}}')" = 10001:10001
check "the server process runs as uid 10001 / gid 10001" runs_as_10001
check "work dir is /home/rowboat/.rowboat on the mounted /home/rowboat" workdir_on_home
check "server port is 3220 (env, and /health answers on exactly 3220: no silent port fallback)" port_3220
check "health check is defined by the image and targets /health" healthcheck_defined
check "all capabilities dropped (CapDrop=[ALL], empty bounding and effective sets)" caps_dropped
check "no-new-privileges is set and in force (NoNewPrivs: 1)" no_new_privs
check "2 CPUs enforced (NanoCpus and cgroup cpu.max)" two_cpus
check "3 GiB enforced (HostConfig.Memory and cgroup memory.max)" three_gib
check "telemetry is off by configuration (opt-out env set; no PostHog key in the environment or the bundle)" telemetry_off
check "control: the bundle probe can see PostHog strings (so an embedded key would be found)" probe_sees_posthog
check "work dir files are owned by 10001:10001" workdir_owned
# Control: the capability / no-new-privileges probes DO see a difference when the flags are absent, so the two
# checks above can fail. (A non-root process has no effective capabilities either way; the bounding set differs.)
flags_absent_differ() {
  local out; out=$(docker run --rm --network none --label rowboatfix=1 --entrypoint sh "$IMAGE" -c 'grep -E "^(CapBnd|NoNewPrivs):" /proc/self/status' 2>&1)
  echo "$out" | grep -E '^CapBnd:' | cut -f2 | tr -d 0 | grep -q . && echo "$out" | grep -Eq 'NoNewPrivs:[[:space:]]*0'
}
check "control: without --cap-drop/no-new-privileges the same probe reports a non-empty bounding set and NoNewPrivs 0" flags_absent_differ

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

echo "== resource use (3 GiB / 2 CPU limits)"
docker stats --no-stream --format 'memory={{.MemUsage}} cpu={{.CPUPerc}} pids={{.PIDs}}' "$NAME"
check "not OOM-killed" test "$(docker inspect -f '{{.State.OOMKilled}}' "$NAME")" = false

echo "== clean shutdown"
docker stop -t 30 "$NAME" >/dev/null
EXITCODE=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
echo "exit code: $EXITCODE"
check "stops cleanly (exit 0, handled SIGTERM)" test "$EXITCODE" = 0
check "no lock file left behind that blocks a restart" docker run --rm --network none --label rowboatfix=1 --entrypoint sh -v "$VOL":/data "$IMAGE" -c 'ls /data/.rowboat | grep -qi "\.lock$" && ls /data/.rowboat | grep -i "\.lock$" && exit 1 || exit 0'

echo "== positive control for the ingestion check: the SAME mirror with the source ENABLED must be picked up"
CVOL=${VOL}_ctl; CNAME=${NAME}-ctl
docker volume create --label rowboatfix=1 "$CVOL" >/dev/null
docker run --rm --network none --user root --entrypoint sh -v "$CVOL":/data -v "$VOL":/src:ro --label rowboatfix=1 "$IMAGE" -c '
  mkdir -p /data/.rowboat/config /data/.rowboat/gmail_sync && cp /src/.rowboat/gmail_sync/synthetic.md /data/.rowboat/gmail_sync/
  printf "%s" "{\"sources\":[{\"id\":\"gmail\",\"provider\":\"gmail\",\"enabled\":true,\"artifactDir\":\"gmail_sync\",\"syncMode\":\"file\",\"scopes\":[]}]}" > /data/.rowboat/config/knowledge_sources.json
  chown -R 10001:10001 /data'
start "$CNAME" "$CVOL"
sleep 45
CLOGS=$(docker logs "$CNAME" 2>&1)
check "control: an ENABLED source IS picked up (so the disabled-source check can fail)" bash -c "echo \"\$1\" | grep -q 'new/changed files in gmail'" _ "$CLOGS"
docker rm -f "$CNAME" >/dev/null 2>&1; docker volume rm "$CVOL" >/dev/null 2>&1


echo "== first boot on a brand-new, empty home volume (the persistent home is created by the image's ownership)"
FVOL=${VOL}_fresh; FNAME=${NAME}-fresh
docker volume create --label rowboatfix=1 "$FVOL" >/dev/null
start "$FNAME" "$FVOL"
check "fresh volume: container reaches healthy (work dir created on first boot)" wait_healthy "$FNAME"
check "fresh volume: home, work dir and auth key are owned by 10001:10001, key is private (0600)" docker exec "$FNAME" sh -c 'cd /home/rowboat && [ "$(stat -c %u:%g . .rowboat .rowboat/server-key | sort -u)" = 10001:10001 ] && [ "$(stat -c %a .rowboat/server-key)" = 600 ]'
docker rm -f "$FNAME" >/dev/null 2>&1; docker volume rm "$FVOL" >/dev/null 2>&1

echo; echo "RESULT: $PASS passed, $FAIL failed (image $IMAGE)"
[ "$FAIL" -eq 0 ]
