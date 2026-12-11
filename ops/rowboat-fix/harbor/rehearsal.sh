#!/usr/bin/env bash
# Runs the Harbor migration rehearsal (rehearsal.mjs) in isolated containers on SYNTHETIC data (2026-12-11).
# usage: rehearsal.sh <new-tree> <new-worktree> <old-tree> [report-path-in-volume]
#   <new-tree>/<new-worktree>  the candidate (its Harbor's OFFICIAL migrations are rehearsed; its client seeds the data)
#   <old-tree>                 a tree already in the work volume whose built Harbor is the release in use (the baseline generator)
# Containers: one PostgreSQL 17.12, one synthetic OIDC server, one test runner, on a private internal network. No production volume,
# credential, mailbox or hostname is involved. Everything created is labelled rowboatfix=1 and removed on exit (by name only).
set -euo pipefail
cd "$(dirname "$0")/.."
NEW=$1; SRC=$2; OLD=$3; REPORT=${4:-/work/rehearsal-report-$NEW.json}
SCALE=${SCALE:-200000}
NET=rowboatfix-harbor-rehearsal; PGC=rowboatfix-pg-rehearsal; ASC=rowboatfix-fakeas-rehearsal
IMG=${ROWBOATFIX_IMAGE:-rowboatfix-dev:node22}; VOL=${ROWBOATFIX_VOLUME:-rowboatfix_work}
PGIMG=postgres:17.12-bookworm
cleanup() { docker rm -fv "$PGC" "$ASC" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
# the dist that runs must be the dist of the synced sources: sync and rebuild both trees' Harbor and the candidate's client (offline)
./run.sh "$NEW" "$SRC" --offline -- '(cd apps/harbor && pnpm -r build >/dev/null) && (cd apps/x && npm run shared >/dev/null && npm run spaces-client >/dev/null) && test -f apps/x/packages/spaces-client/dist/index.js' || { echo "FAIL: the candidate tree did not build"; exit 1; }
if [ "$OLD" != "$NEW" ]; then ./run.sh "$OLD" "$(dirname "$SRC")/$OLD" --offline -- '(cd apps/harbor && pnpm -r build >/dev/null)' || { echo "FAIL: the old tree did not build"; exit 1; }; fi
docker network create --internal --label rowboatfix=1 "$NET" >/dev/null
docker run -d --name "$PGC" --network "$NET" --network-alias postgres --label rowboatfix=1 -e POSTGRES_PASSWORD=synthetic -e POSTGRES_USER=synth \
  --shm-size=256m "$PGIMG" >/dev/null
for i in $(seq 1 60); do docker exec "$PGC" pg_isready -U synth >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker run -d --name "$ASC" --network "$NET" --network-alias fake-as --label rowboatfix=1 -v "$VOL":/work:ro "$IMG" \
  node /work/$NEW/ops/rowboat-fix/harbor/fake-as.mjs /work/$NEW/apps/harbor/packages/server http://fake-as:9000 9000 >/dev/null
for i in $(seq 1 30); do docker logs "$ASC" 2>&1 | grep -q '^ready' && break; sleep 1; done
docker logs "$ASC" 2>&1 | grep -q '^ready'
set +e
docker run --rm --network "$NET" --label rowboatfix=1 -v "$VOL":/work "$IMG" env \
  OLD_SERVER_DIR=/work/$OLD/apps/harbor/packages/server NEW_SERVER_DIR=/work/$NEW/apps/harbor/packages/server \
  NEW_CLIENT_DIST=/work/$NEW/apps/x/packages/spaces-client/dist/index.js PGBASE=postgres://synth:synthetic@postgres:5432 ISSUER=http://fake-as:9000 \
  REPORT=$REPORT SCALE=$SCALE node /work/$NEW/ops/rowboat-fix/harbor/rehearsal.mjs
rc=$?
echo "rehearsal exit=$rc"
exit $rc
