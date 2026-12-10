#!/usr/bin/env bash
# Helpers shared by rc-smoke.sh and test-smoke-harness.sh. SOURCED, never executed. No credentials, no production data.
#
# Why this exists (2026-12-10, production transfer review): rc-smoke.sh assumed two things the production image does not
# provide, and both were wrong for the deployment it was meant to gate:
#   1. an image-level HEALTHCHECK. The production Dockerfile defines none; its Compose service defines the health check
#      (curl -fsS http://127.0.0.1:3220/health, 30 s interval, 5 s timeout, 5 retries, 60 s start period).
#   2. ROWBOAT_SERVER_PORT=3220 in the environment. The server listens on 3220 by default
#      (apps/x/apps/server/src/config.ts DEFAULT_PORT); the variable is only an optional per-instance override.
# The functions below test what is true of the RUNNING container instead of what a Dockerfile happened to declare.

: "${RC_DEFAULT_PORT:=3220}"
# The production Compose health-check profile. Overridable ONLY so the harness tests can run in seconds; rc-smoke.sh never
# sets them, and the test suite asserts these defaults.
: "${RC_HEALTH_INTERVAL:=30s}"
: "${RC_HEALTH_TIMEOUT:=5s}"
: "${RC_HEALTH_RETRIES:=5}"
: "${RC_HEALTH_START_PERIOD:=60s}"

# --- health ------------------------------------------------------------------------------------------------------

rc_health_cmd() { printf 'curl -fsS http://127.0.0.1:%s/health' "${1:-$RC_DEFAULT_PORT}"; }

# "30s" -> nanoseconds (what `docker inspect` reports). Only the s and m units the profile uses.
rc_ns() {
  case "$1" in
    *m) echo $(( ${1%m} * 60 * 1000000000 )) ;;
    *s) echo $(( ${1%s} * 1000000000 )) ;;
    *) return 1 ;;
  esac
}

# The profile as `docker run` flags, one argument per line (read with: mapfile -t FLAGS < <(rc_compose_health_flags PORT)).
rc_compose_health_flags() {
  printf '%s\n' --health-cmd "$(rc_health_cmd "${1:-$RC_DEFAULT_PORT}")" \
    --health-interval "$RC_HEALTH_INTERVAL" --health-timeout "$RC_HEALTH_TIMEOUT" \
    --health-retries "$RC_HEALTH_RETRIES" --health-start-period "$RC_HEALTH_START_PERIOD"
}

# The same profile as the Compose service block. docs/reliability-patches/F quotes this verbatim and the harness test
# fails if the two drift apart.
rc_compose_health_yaml() {
  local port=${1:-$RC_DEFAULT_PORT}
  printf '    healthcheck:\n      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:%s/health"]\n' "$port"
  printf '      interval: %s\n      timeout: %s\n      retries: %s\n      start_period: %s\n' \
    "$RC_HEALTH_INTERVAL" "$RC_HEALTH_TIMEOUT" "$RC_HEALTH_RETRIES" "$RC_HEALTH_START_PERIOD"
}

# Does the IMAGE itself define a HEALTHCHECK? (The production image does not.)
rc_image_has_healthcheck() { local h; h=$(docker image inspect "$1" --format '{{json .Config.Healthcheck}}' 2>/dev/null) || return 1; [ -n "$h" ] && [ "$h" != null ]; }
rc_image_healthcheck_targets_health() { docker image inspect "$1" --format '{{json .Config.Healthcheck.Test}}' 2>/dev/null | grep -Eq '/health([^[:alnum:]_/-]|$)'; }
rc_image_has_curl() { docker run --rm --network none --label rowboatfix=1 --entrypoint sh "$1" -c 'command -v curl >/dev/null'; }

# The test command of the EFFECTIVE health check of a container, without the CMD / CMD-SHELL marker. Compose's list form and
# `docker run --health-cmd` produce the same command text.
rc_health_command() {
  docker inspect -f '{{range $i, $e := .Config.Healthcheck.Test}}{{if $i}} {{end}}{{$e}}{{end}}' "$1" 2>/dev/null \
    | sed -E 's/^(CMD-SHELL|CMD) //'
}

# Is the container's EFFECTIVE health check the Compose profile? (command, interval, timeout, retries, start period)
rc_effective_health_is_compose_profile() {
  local c=$1 port=${2:-$RC_DEFAULT_PORT} json
  json=$(docker inspect -f '{{json .Config.Healthcheck}}' "$c" 2>/dev/null) || return 1
  [ "$(rc_health_command "$c")" = "$(rc_health_cmd "$port")" ] \
    && grep -q "\"Interval\":$(rc_ns "$RC_HEALTH_INTERVAL")[,}]" <<<"$json" \
    && grep -q "\"Timeout\":$(rc_ns "$RC_HEALTH_TIMEOUT")[,}]" <<<"$json" \
    && grep -q "\"Retries\":${RC_HEALTH_RETRIES}[,}]" <<<"$json" \
    && grep -q "\"StartPeriod\":$(rc_ns "$RC_HEALTH_START_PERIOD")[,}]" <<<"$json"
}

# Is the container using the image's own health check, unmodified? (image profile)
rc_container_uses_image_healthcheck() {
  local ours theirs
  ours=$(docker inspect -f '{{json .Config.Healthcheck}}' "$1" 2>/dev/null) || return 1
  theirs=$(docker image inspect "$2" --format '{{json .Config.Healthcheck}}' 2>/dev/null) || return 1
  [ -n "$ours" ] && [ "$ours" != null ] && [ "$ours" = "$theirs" ]
}

# --- port --------------------------------------------------------------------------------------------------------

# The port the server is CONFIGURED to use: the ROWBOAT_SERVER_PORT override when the container has one, else the default.
rc_effective_port() {
  local v
  v=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | sed -n 's/^ROWBOAT_SERVER_PORT=//p' | head -1)
  if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -gt 0 ]; then echo "$v"; else echo "$RC_DEFAULT_PORT"; fi
}

# Consistent: an override, if present, equals the expected port; with no override the built-in default equals it. Never
# requires the variable to exist.
rc_port_config_consistent() { [ "$(rc_effective_port "$1")" = "$2" ]; }

# The server really answers /health on exactly that port (from inside the container, node only: no curl needed).
# A hung server must fail the probe, not hang the gate: the request is abandoned after 5 s.
rc_server_answers() {
  docker exec -e RC_PORT="$2" "$1" node -e 'fetch("http://127.0.0.1:"+process.env.RC_PORT+"/health",{signal:AbortSignal.timeout(5000)}).then(r=>r.json()).then(j=>process.exit(j.ok?0:1)).catch(()=>process.exit(1))'
}

# No silent fallback: the server's start-up line names the port it actually bound. When the configured port is taken the server
# moves on to the next one and logs THAT port (apps/x/apps/server/src/server.ts, standalone.ts), so a fallback shows up here.
rc_listening_log_ok() {
  local logs; logs=$(docker logs "$1" 2>&1)
  grep -Eq "listening on http://[^[:space:]]*:${2}([[:space:]]|\$)" <<<"$logs"
}

# The port an IMAGE would use, before anything runs: its ROWBOAT_SERVER_PORT if it sets one, else the built-in default.
# (A `port` in the work dir's config/server.json can also set it; a fresh synthetic home has none.)
rc_image_effective_port() {
  local v
  v=$(docker image inspect "$1" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^ROWBOAT_SERVER_PORT=//p' | head -1)
  if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -gt 0 ]; then echo "$v"; else echo "$RC_DEFAULT_PORT"; fi
}

# --- docker exec with stdin -------------------------------------------------------------------------------------------
# `docker exec CTR python3 - <<EOF ...` WITHOUT -i gives the process an empty stdin: the interpreter runs an empty program,
# exits 0 and prints nothing, which looks like a diagnostic that found nothing. Always attach stdin with -i
# (docker exec -i CTR python3 - <<'EOF'), and treat an empty result as a failure. check-docker-exec-stdin.sh enforces the -i.
