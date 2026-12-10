#!/usr/bin/env bash
# usage: harbor-compat.sh <new-tree> <new-worktree> <other-tree> [<other-tree>...]     (run from ops/rowboat-fix/scenarios)
#
# Can the core of <new-worktree> read the responses of a Harbor built from <other-tree>? Every tree name is a tree in the validation
# volume that setup-tree.sh installed and built (apps/harbor/packages/server/dist/main.js must exist). The Harbor of <new-tree> is
# the control (new client, new Harbor); each other tree is an older Harbor probed with the NEW protocol's schemas.
# See harbor-compat-probe.mjs for what is checked and what is not. Offline, loopback only, synthetic data, throwaway servers.
# Exit 0 only when no route is BREAKING or DIFFERENT; "absent" (a route the older Harbor does not have) is reported, not failed.
#
# The reverse direction (an OLD core reading a NEW Harbor, which decides whether Harbor can be upgraded first) is the same run with
# the roles swapped: the first tree is the one whose protocol and client are being tested (the old one), the others are the Harbors
# it talks to (the new one). The probe script itself lives in this tree: set PROBE_TREE to the tree that holds it (default: the first).
#   PROBE_TREE=rc ./harbor-compat.sh deployed <deployed-worktree> rc
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NEW=${1:?usage: harbor-compat.sh <new-tree> <new-worktree> <other-tree>...}
PROBE_TREE=${PROBE_TREE:-$NEW}
WT=${2:?usage: harbor-compat.sh <new-tree> <new-worktree> <other-tree>...}
shift 2
[ "$#" -ge 1 ] || { echo "name at least one other tree" >&2; exit 2; }
OTHERS="$*"
"$HERE/../run.sh" "$NEW" "$WT" --offline -- "
PROBE=/work/$PROBE_TREE/ops/rowboat-fix/scenarios/harbor-compat-probe.mjs
PROTO=/work/$NEW/apps/harbor/packages/protocol/dist/index.js
start() { # start <tree> <port> → leaves the server pid in SERVER_PID
  [ -f /work/\$1/apps/harbor/packages/server/dist/main.js ] || { echo \"tree \$1 has no built Harbor\" >&2; return 1; }
  (cd /work/\$1/apps/harbor/packages/server && PORT=\$2 node dist/main.js > /tmp/harbor-\$1.log 2>&1) &
  SERVER_PID=\$!
  for _ in \$(seq 1 60); do node -e \"fetch('http://127.0.0.1:\$2/v1/spaces',{headers:{authorization:'Bearer dev-gagan'}}).then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))\" && return 0; sleep 1; done
  echo \"Harbor of \$1 did not come up; log:\" >&2; tail -20 /tmp/harbor-\$1.log >&2; return 1
}
probe() { # probe <tree> <port>
  start \$1 \$2 || return 1
  node \$PROBE probe http://127.0.0.1:\$2 \$PROTO > /tmp/result-\$1.json; rc=\$?
  kill \$SERVER_PID 2>/dev/null; wait \$SERVER_PID 2>/dev/null
  return \$rc
}
probe $NEW 4300 || { echo 'control probe failed'; exit 1; }
echo \"control (new client, Harbor of $NEW): \$(node -e \"const r=require('/tmp/result-$NEW.json');const c={};for(const x of r)c[x.verdict]=(c[x.verdict]||0)+1;console.log(JSON.stringify(c))\")\"
status=0; port=4301
for T in $OTHERS; do
  echo; echo \"=== new core client vs the Harbor of \$T\"
  probe \$T \$port || { echo \"probe of \$T failed\"; status=1; port=\$((port+1)); continue; }
  node \$PROBE compare /tmp/result-$NEW.json /tmp/result-\$T.json || status=1
  port=\$((port+1))
done
exit \$status
"
