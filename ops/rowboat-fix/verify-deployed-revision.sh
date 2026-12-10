#!/usr/bin/env bash
# READ-ONLY: which build is this container running?
#   usage: verify-deployed-revision.sh <container> <expected-git-sha> [port]
#   exit 0: the image's revision label matches AND /health answers   1: mismatch or no answer   2: usage
#
# It changes nothing: `docker inspect` of named fields, one `docker exec` that GETs /health. It prints no environment values,
# no credentials and no mount paths.
#
# Image version vs Git revision (2026-12-10): /health reports `serverVersion` = the npm_package_version environment variable
# (apps/x/apps/server/src/standalone.ts; "0.0.0" when unset). The production Dockerfile sets it to 1.1.4 on purpose, so it is
# a compatibility label that is the same for every build of this line, NOT a build identity. The build identity is the image's
# org.opencontainers.image.revision label (the full Git commit), set at build time; this script compares that label.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=smoke-lib.sh
. "$HERE/smoke-lib.sh"

CONTAINER=${1:-}; EXPECTED=${2:-}; PORT=${3:-}
if [ -z "$CONTAINER" ] || [ -z "$EXPECTED" ]; then echo "usage: verify-deployed-revision.sh <container> <expected-git-sha> [port]" >&2; exit 2; fi
if ! [[ "$EXPECTED" =~ ^[0-9a-f]{12,40}$ ]]; then echo "expected-git-sha must be 12 to 40 lowercase hex characters" >&2; exit 2; fi
docker container inspect "$CONTAINER" >/dev/null 2>&1 || { echo "no such container: $CONTAINER" >&2; exit 1; }
[ -n "$PORT" ] || PORT=$(rc_effective_port "$CONTAINER")

field() { docker container inspect -f "$1" "$CONTAINER" 2>/dev/null; }
# The IMAGE's labels, not the container's: `docker container inspect` merges in labels given at run time (docker run --label,
# Compose labels:), which can shadow or forge the revision of the image that is actually running.
IMAGE_ID=$(field '{{.Image}}')
label() { docker image inspect "$IMAGE_ID" --format "{{index .Config.Labels \"$1\"}}" 2>/dev/null; }
rc=0

echo "container:        $CONTAINER ($(field '{{.State.Status}}'))"
echo "image id:         $IMAGE_ID"
echo "image tag(s):     $(docker image inspect "$IMAGE_ID" --format '{{join .RepoTags " "}}' 2>/dev/null)"
REV=$(label org.opencontainers.image.revision)
echo "revision label:   ${REV:-<absent>}   (read from the image)"
echo "upstream base:    $(label io.rowboat-fix.upstream-base)"
echo "release label:    $(label io.rowboat-fix.release)   (only if the build sets one)"
RUN_REV=$(field '{{index .Config.Labels "org.opencontainers.image.revision"}}')
[ -z "$RUN_REV" ] || [ "$RUN_REV" = "$REV" ] || echo "WARNING: the container carries its own revision label ($RUN_REV) that differs from the image's; it is ignored"
if [ -n "$REV" ] && [ "${REV#"$EXPECTED"}" != "$REV" ]; then
  echo "REVISION: OK   the image was built from $EXPECTED"
else
  echo "REVISION: MISMATCH   expected $EXPECTED"; rc=1
fi

# /health must be a rowboat-server answering ok, not just any JSON from whatever listens on the port.
HEALTH=$(docker exec -e RC_PORT="$PORT" "$CONTAINER" node -e 'fetch("http://127.0.0.1:"+process.env.RC_PORT+"/health",{signal:AbortSignal.timeout(5000)}).then(r=>r.json()).then(j=>{console.log(JSON.stringify({ok:j.ok,name:j.name,apiVersion:j.apiVersion,serverVersion:j.serverVersion}));process.exit(j.ok===true&&j.name==="rowboat-server"?0:3)})' 2>/dev/null)
HEALTH_RC=$?
if [ "$HEALTH_RC" -eq 0 ] && [ -n "$HEALTH" ]; then
  echo "/health on $PORT:  $HEALTH"
  echo "                  (serverVersion is the package-version label, not the build: compare the revision label above)"
else
  echo "/health on $PORT:  NOT A HEALTHY rowboat-server ANSWER ${HEALTH:+($HEALTH)}"; rc=1
fi
echo "docker health:    $(field '{{if .State.Health}}{{.State.Health.Status}}{{else}}no health check configured{{end}}')"
exit "$rc"
