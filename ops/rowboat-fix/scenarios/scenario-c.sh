set -u
# TREE: the tree in the validation volume to run (default: stable). The scenario runs the BUILT core of that tree.
TREE=${TREE:-stable}
cd /work/$TREE/apps/x && npm run shared >/dev/null 2>&1; npm run spaces-client >/dev/null 2>&1; npm run core >/dev/null 2>&1
DIST=/work/$TREE/apps/x/packages/core/dist
WD=$(mktemp -d /tmp/scenario-c-XXXX)
cp /work/scenario-c.mjs /tmp/scenario-c.mjs
node /tmp/scenario-c.mjs $DIST $WD 1; echo "phase 1 exit code: $? (137 = SIGKILL)"
echo "--- state after the kill"; node -e "const s=JSON.parse(require('fs').readFileSync('$WD/outlook_sync/sync_state.json','utf8'));console.log(JSON.stringify({hasDeltaLink:!!s.deltaLink,phase:s.delta_init?.phase,pages:s.delta_init?.pages,resumeAtPage3:s.delta_init?.next_link?.endsWith('P3')}))"
node /tmp/scenario-c.mjs $DIST $WD 2; echo "phase 2 exit code: $?"
echo "--- requests"; cat $WD/requests.log | sed 's#https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/##' | sed 's/%24/$/g' | cut -c1-110
echo "--- final state"; node -e "const s=JSON.parse(require('fs').readFileSync('$WD/outlook_sync/sync_state.json','utf8'));console.log(JSON.stringify({usableCursor:s.deltaLink?.endsWith('TERM'),delta_init:s.delta_init??null}))"
echo "--- mirror"; ls $WD/gmail_sync | head
