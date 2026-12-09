# F. Deployment and rollback runbook (plan — not an authorization)

Nothing here may be executed without explicit owner authorization. It assumes
an existing self-hosted headless Rowboat whose automatic knowledge ingestion is
**paused** (every source `enabled: false` in `config/knowledge_sources.json`).
Keep it paused until step 8.

Placeholders: `<core-container>`, `<core-image>`, `<workdir-mount>`,
`<candidate-sha12>`. Do not copy private identifiers into this public repo.

## 0. Dependencies that are NOT in this repository
- **The deployment's own image recipe.** Upstream ships no production headless
  Dockerfile. `ops/rowboat-fix/Dockerfile.headless` is a generic,
  upstream-equivalent recipe (node 22, `build-headless.mjs`), used only to
  validate the candidate. The deployment's real build (base image, user,
  entrypoint, mounts, env) must be reproduced from **its own** recipe from the
  candidate commit and re-smoke-tested. Do not call a candidate
  production-equivalent until that is done.
- Other services in the deployment (Harbor and its database, identity provider,
  reverse proxies) are unaffected: `git diff --stat <base> <candidate> --
  apps/harbor` is empty.

## 1. Preconditions
1. Record what is running: image tag **and id**, source commit, container
   configuration (env, mounts, restart policy, networks), and confirm the
   persistent work directory is a mounted volume.
2. Review the commits the candidate adds beyond the running base
   (`git log <running-base>..<candidate>`); confirm no upstream change adds a
   migration or changes the state format.
3. Confirm ingestion is still paused and Outlook sync is healthy.

## 2. Backups (and verify them)
Stop nothing. Copy the work directory read-only with checksums, at minimum:
`config/`, `outlook_sync/`, `knowledge_graph_state.json`, `gmail_sync/`,
`inbox_lists/`, `knowledge/`, auth stores. Verify by listing and `sha256sum -c`
on a sample; keep it outside the container volume.

## 3. Retain the working image
Do not retag or delete `<core-image>`. Pull/build the candidate under a
commit-specific tag, e.g. `rowboat-headless-fix:<candidate-sha12>`. Never
overwrite an existing tag.

## 4. Validate the candidate image before touching production
On a separate host or a disposable network: `ops/rowboat-fix/rc-smoke.sh
<candidate image>` (19 checks: health, auth, restart persistence, clean stop,
ingestion respected, positive control).

## 5. Replace only the core container
Recreate `<core-container>` from `<candidate image>` with **identical**
configuration and the **same** volume mounts, networks and restart policy.
Do not recreate any other service in the deployment (Harbor, databases, identity
provider, proxies, relays).
No config migration is required: new state fields are optional and new files
are created on demand.

## 6. First checks (ingestion still paused)
- Container healthy; `/health` returns `name: rowboat-server`; interactive
  chat, model selection, MCP tools, Spaces/Harbor connection work.
- Existing notes, conversations, auth and `knowledge_sources.json` unchanged
  (`sha256sum` against the backup).
- Outlook: within a few sync cycles `outlook_sync/sync_state.json` must show a
  usable `deltaLink` and **no** `delta_init` (initialization completed).
  `delta_init.failures`/`retry_after` present means it is backing off — read
  the log for the Graph status (never paste cursor URLs anywhere).
- Next cycles are incremental: no new "starting full sync" lines.
- Unchanged mirrors stay unchanged: record `stat -c '%Y' gmail_sync/*.md`
  twice, 5+ minutes apart; only genuinely new/changed threads may differ.
- `Structured`/`Outlook` error counters are not climbing.

## 7. Stop conditions (any one → roll back, see below)
Unhealthy container; authentication regression; loss of access to existing
knowledge; repeated full sync lines; no cursor persisted after ~15 minutes
without a 429 explanation; mass mtime changes in `gmail_sync/`; unexpected
`knowledge_graph_state.json` shrinkage; Harbor/Spaces/Huddles/MCP regressions.

## 8. Controlled ingestion resumption (owner decision)
1. Estimate the backlog before enabling: count mirrors that are not in
   `knowledge_graph_state.json` (or whose hash differs). That is the number of
   `note_creation` turns to expect; each carries the full knowledge index
   (~90k input tokens in the reported incident), so budget accordingly.
2. Enable **one** source (`gmail`, which also covers Outlook) first; leave the
   meeting sources disabled. Disabling it again stops new cycles immediately.
3. Watch the first 10 minutes: turns started must not exceed the backlog; no
   repeated `Background AI … pausing` warnings; no growth of
   `knowledge_graph_backoff.json` beyond a handful of entries.
4. A provider quota/throttle now stops the queue at the first failure and
   shows `[GraphBuilder] Background AI quota … pausing provider … until <time>`.
   That is expected; pending work is kept. A deterministic rejection shows
   `deferring source`; two in a run pause that model's config.
5. Stop and re-disable if: turns exceed backlog + margin, the same source is
   attempted repeatedly, error rates climb, or token use is unexpected.
6. Only after a clean hour, enable the remaining sources.

## 9. Monitoring criteria after resumption
Per hour: turns, failed turns, 429/400 counts, input tokens by agent, full-sync
lines (expect 0), mirror rewrites (expect only new mail), size of
`knowledge_graph_backoff.json` (bounded: ≤200 sources, ≤20 cooldowns) and
`outlook_sync/sync_state.json` (`pending_conversations` ≤200, normally absent).

## 10. Rollback
**Image rollback is sufficient and safe** (verified in scenario G with the
unmodified base): stop `<core-container>`, recreate it from the retained
`<core-image>` with the same configuration. Persistent state needs no
conversion — the older build ignores `delta_init`, `pending_conversations` and
`knowledge_graph_backoff.json` and keeps them intact.
- **Keep ingestion paused when rolling back.** The old build still has the
  original defects (it ignores `delta_init`, re-initializes through
  `$deltatoken=latest`, repeats full syncs, rewrites mirrors).
- If initialization had **completed**, the old build continues incrementally
  from the persisted cursor. If it had not, the old build starts its own
  (defective) full sync again.
- Do **not** restore backed-up state over live state unless a file is
  corrupt: restoring `knowledge_graph_state.json` forgets legitimately
  processed files and causes them to be re-extracted; restoring `outlook_sync/`
  discards the cursor. If you must, restore one file and record the loss.
- The graph state stores absolute file paths; keep the work directory mounted
  at the same path.

## 11. Owner-authorized diagnostics (not performed)
These need live access and were deliberately not done:
1. **Capture the real Graph response** for the old initialization request from
   a test mailbox (status, presence of `@odata.nextLink`/`@odata.deltaLink`,
   no tokens) to confirm defect 2 in [A](A-root-cause-and-upstream-assessment.md).
2. **One Codex structured-output call** with the email classifier's schema
   (optional `summary`/`draftResponse`) using a disposable account, to see
   whether the backend rejects non-required properties under `strict: true`.
   If it does, the smallest fixes are `strictJsonSchema: false` for the codex
   flavor or `.nullable()` on those two fields; both change decoding
   guarantees and need their own review.
