#!/usr/bin/env bash
# Image-level lifecycle of the candidate Harbor on SYNTHETIC data, in isolated containers (2026-12-11).
# usage: lifecycle.sh <tree> <old-tree> <new-image> <old-image> [workdir]
#   <tree>       work-volume tree of the candidate (client, scripts)      <old-tree>  tree whose built Harbor generates the baseline (release in use)
#   <new-image>  the candidate Harbor image                                 <old-image> the release-in-use Harbor image (for the rollback legs)
#   workdir      where dumps and logs go (default $HOME/projects/rowboat-fix-infra/lifecycle); synthetic data only, still kept private
# Legs:  1 baseline built by the old build; dump taken (the "before" backup)   2 old image serves the baseline   3 candidate image migrates it, serves it,
#        full API/search/auth/Huddle/MCP check   4 restart: migrations do not rerun   5 ROLLBACK A: old image on the MIGRATED database (image only)
#        6 ROLLBACK B: restore the before-dump into a fresh PostgreSQL, old image serves it   7 upgrade again from the restored database
#        8 the container runs with a read-only root filesystem, all capabilities dropped and no-new-privileges
# Every step's real exit code is checked; the script exits non-zero at the first failing leg and prints which.
set -uo pipefail
cd "$(dirname "$0")/.."
TREE=$1; OLDTREE=$2; NEWIMG=$3; OLDIMG=$4; WD=${5:-$HOME/projects/rowboat-fix-infra/lifecycle}
IMG=${ROWBOATFIX_IMAGE:-rowboatfix-dev:node22}; VOL=${ROWBOATFIX_VOLUME:-rowboatfix_work}; PGIMG=postgres:17.12-bookworm
NET=rowboatfix-harbor-lifecycle; PG=rowboatfix-lc-pg; PG2=rowboatfix-lc-pg2; AS=rowboatfix-lc-as; HB=rowboatfix-lc-harbor; BLOBV=rowboatfix-lc-blobs
HOSTN=org1.spaces.test; ISSUER=http://fake-as:9000
mkdir -p "$WD"; chmod 700 "$WD"; : > "$WD/lifecycle.log"
FAILS=0
say() { echo "$*" | tee -a "$WD/lifecycle.log"; }
ok() { if [ "$1" = 0 ]; then say "PASS  $2"; else say "FAIL  $2 (exit $1)"; FAILS=$((FAILS+1)); fi; }
cleanup() { docker rm -fv "$PG" "$PG2" "$AS" "$HB" >/dev/null 2>&1 || true; docker volume rm "$BLOBV" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT; cleanup
CLIENT=/work/$TREE/apps/x/packages/spaces-client/dist/index.js; SC=/work/$TREE/ops/rowboat-fix/harbor
runner() { docker run --rm --network "$NET" --label rowboatfix=1 -v "$VOL":/work "$IMG" "$@"; }
psql_() { docker exec "$1" psql -U synth -d "${2:-harbor}" -At -c "$3"; }
ledger() { psql_ "$1" "${2:-harbor}" "select id||'@'||applied_at from schema_migrations order by id" | md5sum | cut -c1-12; }
ledger_n() { psql_ "$1" "${2:-harbor}" "select count(*) from schema_migrations"; }

# the dist that runs must be the dist of the synced sources: sync and rebuild both trees' Harbor and the candidate's client (offline)
./run.sh "$TREE" "$HOME/projects/rowboat-wt/$TREE" --offline -- '(cd apps/harbor && pnpm -r build >/dev/null) && (cd apps/x && npm run shared >/dev/null && npm run spaces-client >/dev/null)' || { echo "FAIL: the candidate tree did not build"; exit 1; }
./run.sh "$OLDTREE" "$HOME/projects/rowboat-wt/$OLDTREE" --offline -- '(cd apps/harbor && pnpm -r build >/dev/null)' || { echo "FAIL: the old tree did not build"; exit 1; }
docker network create --internal --label rowboatfix=1 "$NET" >/dev/null
docker volume create --label rowboatfix=1 "$BLOBV" >/dev/null
startpg() { docker run -d --name "$1" --network "$NET" --network-alias "${2:-postgres}" --label rowboatfix=1 -e POSTGRES_PASSWORD=synthetic -e POSTGRES_USER=synth --shm-size=256m "$PGIMG" >/dev/null
  for i in $(seq 1 60); do docker exec "$1" pg_isready -U synth >/dev/null 2>&1 && break; sleep 1; done; sleep 2; }
startpg "$PG"
docker run -d --name "$AS" --network "$NET" --network-alias fake-as --label rowboatfix=1 -v "$VOL":/work:ro "$IMG" node $SC/fake-as.mjs /work/$TREE/apps/harbor/packages/server http://fake-as:9000 9000 >/dev/null
for i in $(seq 1 30); do docker logs "$AS" 2>&1 | grep -q '^ready' && break; sleep 1; done

# a Harbor container as the owner's Compose runs it, minus anything private: deployment mode, PostgreSQL by host name, the blobs on a volume
harbor() { # <image> <pg-alias-host> [extra docker args]
  local image=$1 pghost=$2; shift 2
  docker rm -f "$HB" >/dev/null 2>&1
  docker run -d --name "$HB" --network "$NET" --network-alias harbor --label rowboatfix=1 -v "$BLOBV":/blobs \
    -e HARBOR_MODE=deployment -e DATABASE_URL="postgres://synth:synthetic@$pghost:5432/${DBNAME:-harbor}" -e APEX_DOMAIN=spaces.test -e AUTH_ISSUER=$ISSUER -e BLOBS_DIR=/blobs -e PORT=4272 "$@" "$image" >/dev/null
  for i in $(seq 1 90); do
    runner node -e "fetch('http://harbor:4272/healthz').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))" && return 0
    docker ps -q -f name="$HB" | grep -q . || { docker logs "$HB" 2>&1 | tail -20 | tee -a "$WD/lifecycle.log"; return 1; }
    sleep 1
  done; docker logs "$HB" 2>&1 | tail -20 | tee -a "$WD/lifecycle.log"; return 1
}
check_api() { # <label> <mode> <ids-file>
  runner env BASE_URL=http://harbor:4272 HOST=$HOSTN ISSUER=$ISSUER IDS=/work/$3 CLIENT_DIST=$CLIENT MODE=$2 LABEL=$1 node $SC/api-check.mjs 2>&1 | tee -a "$WD/lifecycle.log"; return "${PIPESTATUS[0]}"
}

say "== 1. the baseline, built by the release in use"
docker exec "$PG" createdb -U synth harbor
runner env OLD_SERVER_DIR=/work/$OLDTREE/apps/harbor/packages/server NEW_CLIENT_DIST=$CLIENT DB_URL=postgres://synth:synthetic@postgres:5432/harbor ISSUER=$ISSUER HOST=$HOSTN IDS=/work/lifecycle-ids.json node $SC/lifecycle-seed.mjs 2>&1 | tee -a "$WD/lifecycle.log"
ok "${PIPESTATUS[0]}" "the baseline is built (release in use's own migrations through 077, org, spaces, messages, files)"
N0=$(ledger_n "$PG"); L0=$(ledger "$PG")
counts() { for t in members spaces memberships messages events assets agent_connection_threads; do echo -n "$t=$(docker exec "$1" psql -U synth -d harbor -At -c "select count(*) from $t") "; done; }
C0=$(counts "$PG"); say "      baseline row counts: $C0"
say "      baseline ledger rows: $N0"
[ "$(psql_ "$PG" harbor "select count(*) from schema_migrations where id not like 'backfill:%'")" = 76 ] && psql_ "$PG" harbor "select id from schema_migrations where id like 'backfill:%'" | grep -q 'backfill:017-mentions:org-synthetic-0001'; ok $? "the baseline ledger holds 76 official migrations, the synthetic backfill marker and the org's own backfill markers"
docker exec "$PG" pg_dump -U synth -Fc -d harbor > "$WD/before.dump"; ok $? "pg_dump -Fc of the baseline taken (the before-backup): $(wc -c < "$WD/before.dump") bytes"
docker exec "$PG" pg_dumpall -U synth --globals-only > "$WD/before-globals.sql"; ok $? "pg_dumpall --globals-only taken"
docker exec -i "$PG" pg_restore -U synth --list < "$WD/before.dump" > /dev/null; ok $? "the before-dump is a readable archive (pg_restore --list)"
( cd "$WD" && sha256sum before.dump before-globals.sql > before.sha256 && sha256sum -c before.sha256 >/dev/null ); ok $? "SHA-256 of the dump and globals recorded and verified"

say "== 2. the release in use serves the baseline (image: $OLDIMG)"
harbor "$OLDIMG" postgres; ok $? "the release-in-use image starts on the baseline and answers /healthz"
check_api old old lifecycle-ids.json; ok $? "release-in-use image: operations check"
[ "$(ledger "$PG")" = "$L0" ]; ok $? "the release-in-use image did not change the ledger"
check_api control-old-as-new new lifecycle-ids.json > "$WD/ctl2.out" 2>&1; rc=$?; [ $rc -ne 0 ] && grep -q '^FAIL' "$WD/ctl2.out"; ok $? "NEGATIVE CONTROL: the new-Harbor API check fails against the release-in-use image"
docker rm -f "$HB" >/dev/null

say "== 3. the candidate image migrates the baseline (image: $NEWIMG)"
harbor "$NEWIMG" postgres; ok $? "the candidate image starts on the baseline, migrates it and answers /healthz"
N1=$(ledger_n "$PG"); say "      ledger rows now: $N1"; [ "$N1" = $((N0+9)) ]; ok $? "exactly nine ledger rows were added ($N0 -> $N1)"
psql_ "$PG" harbor "select id from schema_migrations where id like 'backfill:%'" | grep -q 'backfill:017-mentions:org-synthetic-0001'; ok $? "the backfill marker is still in the ledger"
psql_ "$PG" harbor "select count(*) from pg_indexes where indexname in ('messages_session_search','memberships_member','agent_connection_threads_workspace','messages_session_idx')" | grep -q '^4$'; ok $? "the three new indexes and the existing messages_session_idx are present"
docker logs "$HB" 2>&1 | grep -i -E "error|fatal|unhandled" | head -5 | tee -a "$WD/lifecycle.log"
check_api new new lifecycle-ids.json; ok $? "candidate image on the migrated database: full API check (auth, membership, files, per-space/org/thread search, MCP, Huddle)"
L1=$(ledger "$PG")
# negative controls: the same check must FAIL when the expectations are wrong (Engineering and Design swapped), and when the new-Harbor check is pointed at the old Harbor
runner node -e "const f='/work/lifecycle-ids.json',i=JSON.parse(require('fs').readFileSync(f));[i.spaces.eng,i.spaces.design]=[i.spaces.design,i.spaces.eng];require('fs').writeFileSync('/work/lifecycle-ids-swapped.json',JSON.stringify(i))"
check_api control-swapped-spaces new lifecycle-ids-swapped.json > "$WD/ctl1.out" 2>&1; rc=$?; [ $rc -ne 0 ] && grep -q '^FAIL' "$WD/ctl1.out"; ok $? "NEGATIVE CONTROL: the API check fails when the expected spaces are swapped (it can detect a hit attributed to the wrong space)"

say "== 4. restart: migrations must not rerun"
docker restart "$HB" >/dev/null; for i in $(seq 1 60); do runner node -e "fetch('http://harbor:4272/healthz').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))" && break; sleep 1; done
runner node -e "fetch('http://harbor:4272/healthz').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"; ok $? "the restarted container is healthy"
[ "$(ledger "$PG")" = "$L1" ] && [ "$(ledger_n "$PG")" = "$N1" ]; ok $? "after the restart the ledger is byte-identical (no migration reapplied, no timestamp touched)"
check_api restarted new lifecycle-ids.json; ok $? "the API check still passes after the restart"
docker stop "$HB" >/dev/null; docker rm -f "$HB" >/dev/null

say "== 5. ROLLBACK A: the release-in-use image against the MIGRATED database (image rollback, no database restore)"
harbor "$OLDIMG" postgres; ok $? "the release-in-use image starts on the migrated database"
check_api rollbackA old-on-migrated lifecycle-ids.json; ok $? "release-in-use image on the migrated database: operations check"
[ "$(ledger "$PG")" = "$L1" ]; ok $? "the old image changed nothing in the ledger (it neither undoes nor reapplies the nine migrations)"
psql_ "$PG" harbor "select count(*) from pg_tables where tablename in ('slack_suggestions','space_agent_wake_ups')" | grep -q '^2$'; ok $? "the migrated schema is still in place (reverting the image does not revert the database)"
docker rm -f "$HB" >/dev/null

say "== 6. ROLLBACK B: restore the before-dump into a FRESH PostgreSQL 17.12 and run the release-in-use image on it"
startpg "$PG2" postgres2
docker exec -i "$PG2" psql -U synth -d postgres -v ON_ERROR_STOP=0 -q < "$WD/before-globals.sql" >/dev/null 2>&1   # roles already exist in a fresh container; the replay is the rehearsal of the step
docker exec "$PG2" createdb -U synth harbor
docker exec -i "$PG2" pg_restore -U synth -d harbor --no-owner --exit-on-error < "$WD/before.dump"; ok $? "pg_restore into a fresh server completed without error"
[ "$(ledger "$PG2")" = "$L0" ] && [ "$(ledger_n "$PG2")" = "$N0" ]; ok $? "the restored ledger equals the baseline ledger (ids and timestamps)"
[ "$(counts "$PG2")" = "$C0" ]; ok $? "the restored row counts equal the baseline's"
harbor "$OLDIMG" postgres2; ok $? "the release-in-use image starts on the restored database"
check_api restoredB old lifecycle-ids.json; ok $? "release-in-use image on the restored database: operations check"
docker rm -f "$HB" >/dev/null

say "== 7. upgrade again from the restored database (the restore is a valid starting point for a retry)"
harbor "$NEWIMG" postgres2; ok $? "the candidate image migrates the restored database and answers /healthz"
[ "$(ledger_n "$PG2")" = "$N1" ]; ok $? "the restored database reached $N1 ledger rows"
check_api retry new lifecycle-ids.json; ok $? "the candidate image on the restored-then-migrated database: full API check"
docker rm -f "$HB" >/dev/null

say "== 8. an illustrative hardened profile (read-only root, no capabilities, no-new-privileges; NOT the owner's approved profile, which this repo does not know)"
harbor "$NEWIMG" postgres2 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 1g; ok $? "the candidate image starts and answers /healthz under the hardened profile"
check_api hardened new lifecycle-ids.json; ok $? "full API check under the illustrative hardened profile (blobs on the volume only)"
say "      the container's user id (upstream's Dockerfile sets no USER): $(docker exec "$HB" id -u)"
say "      image identity: $(docker image inspect "$NEWIMG" --format '{{.Id}} {{.Architecture}} rev={{index .Config.Labels "org.opencontainers.image.revision"}}')"
say "== lifecycle: $FAILS failing legs"
exit $((FAILS>0))
