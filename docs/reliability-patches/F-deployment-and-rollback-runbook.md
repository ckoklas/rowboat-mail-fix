# F. Deployment and rollback runbook (plan — not an authorization)

Nothing here may be executed without explicit owner authorization. It assumes
an existing self-hosted headless Rowboat whose automatic knowledge ingestion is
**paused** (every source `enabled: false` in `config/knowledge_sources.json`).
Keep it paused until step 8.

Placeholders: `<core-container>`, `<core-image>`, `<workdir-mount>`,
`<candidate-sha12>`. Do not copy private identifiers into this public repo.

## 0. Dependencies that are NOT in this repository
- **The deployment's own image recipe is not in this repository, on purpose.**
  Upstream ships no production headless Dockerfile. The release image is built
  from the exact release commit with **the deployment's own Dockerfile and build
  context rules** (kept outside the repository), changing only: the Node base
  image pinned to a digest, `ENV SHELL=/bin/bash` (the headless terminal starts
  `$SHELL` or `/bin/zsh`, which the slim image does not contain), and OCI labels.
  `ops/rowboat-fix/Dockerfile.headless-bookworm` and `Dockerfile.headless` are
  generic reference recipes only. The image identity, archive checksum and the
  Dockerfile diff are recorded in the owner's local release manifest, not here.
- Other services in the deployment (Harbor and its database, identity provider,
  reverse proxies) are not changed by the corrections: `git diff --stat <base> <candidate> --
  apps/harbor` is empty. They are **not independent of the upstream base the candidate is
  built on**: a newer base changes what the core expects of Harbor (section 12, K §5).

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
[--health compose|image] [--port N] <candidate image>`. It runs the image offline under the hardened runtime profile
(2 CPUs, 3 GiB, all capabilities dropped, `no-new-privileges`, UID/GID 10001,
home at `/home/rowboat`) and checks: the profile held (platform, base, user, `/app`,
port 3220, capabilities, limits, telemetry configuration, with negative
controls), health, auth, restart persistence, clean stop, ingestion respected
(with a positive control) and a first boot on an empty home volume. The check
count and results of the release image are in the annotated release tag.
It validates nothing about live providers, ACP, Harbor or mailboxes.

### Health check and port: what the image defines and what the deployment does
Two things the first version of the script assumed are properties of the
**deployment**, not of the image (found when the harness was run against the
production image, 2026-12-10):

- **The health check lives in the Compose service.** The production Dockerfile
  defines no `HEALTHCHECK`; the service does. `--health compose` (the default)
  applies the same check to `docker run` and then verifies the **running
  container's effective check** (command, interval, timeout, retries, start
  period) with `docker inspect`. `--health image` is for an image that carries
  its own check, as the reference Dockerfiles do; it requires that check to exist.
  The Compose profile, which `smoke-lib.sh` generates and the harness test
  compares with this block (so the two cannot drift):

<!-- rc-compose-health:begin -->
```yaml
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:3220/health"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 60s
```
<!-- rc-compose-health:end -->

  `docker run --health-cmd` stores the same command as `CMD-SHELL`; the script
  compares the command text, so both spellings match. The check needs `curl` in
  the image (the production image installs it); the script fails in seconds
  instead of timing out if it is missing.
- **The port is the server's default, not a required variable.** The server
  listens on 3220 unless `ROWBOAT_SERVER_PORT` (or a `port` in the work dir's
  `config/server.json`; a fresh synthetic home has none) overrides it
  (`apps/x/apps/server/src/config.ts`). The production image sets no such
  variable and **none should be added to it**. `--port N` (default 3220) states
  what the image must be configured for: its `ROWBOAT_SERVER_PORT` if it sets
  one, otherwise the built-in default, which is 3220, so any other `--port`
  fails up front for an image with no variable. The check also fails if nothing
  answers `/health` on `N`, or if the server's start-up line shows a different
  port (it moves to the next port when `N` is taken, and logs the one it bound).
- **Docker's health status lags.** Under this profile it turns `unhealthy` only
  after 5 failed probes 30 s apart, so a server that hangs after boot would still
  read `healthy` for minutes. The script therefore also probes `/health` directly
  after the background ticks (5 s timeout), and its profile constants cannot be
  changed from the operator's environment.

Do not change the production Dockerfile to satisfy the harness; change the
harness. `ops/rowboat-fix/test-smoke-harness.sh` holds the regression tests for
both shapes (an image with its own check and variable, an image with neither),
including the wrong configurations.

### Moving the exact tested image (optional, no registry)
Build and test once, then transfer that image instead of rebuilding on the
target (a rebuild is not bit-identical):
```sh
docker save rowboat-headless-fix:<sha12>-bookworm -o rowboat-<sha12>-bookworm.tar
sha256sum rowboat-<sha12>-bookworm.tar > rowboat-<sha12>-bookworm.tar.sha256
# transfer both files by a channel you trust, then on the target:
sha256sum -c rowboat-<sha12>-bookworm.tar.sha256
docker load -i rowboat-<sha12>-bookworm.tar
docker image inspect rowboat-headless-fix:<sha12>-bookworm --format '{{.Id}}'   # compare with the recorded id (below)
```
The archive contains the application bundle and the dependency tree (no
credentials or data), so treat it like any build artifact. Keep it outside this
repository. The checksum proves the file arrived intact; the image id proves it
is the tested image.

**The image id depends on the engine's image store.** With the containerd image
store (the build host's configuration; recent Docker Engine releases default to it on fresh installs) `{{.Id}}` is the digest of the image index; with
the classic store it is the digest of the image config. The archive holds both a
legacy `manifest.json` (its `Config` entry names the config blob) and an OCI
`index.json`. On the build host record `{{.Id}}` **and**
`tar -xOf <archive> manifest.json` (the `Config` blob digest), and compare
whichever one the target engine reports. With the containerd store the archive
is about a fifth of the image's reported size (layers are stored compressed).
Saving the same image twice produced the same checksum here, and `docker load`
of the archive back into the same engine returned the same id; loading on a
different engine version was **not** tested.

## 5. Replace only the core container
Recreate `<core-container>` from `<candidate image>` with **identical**
configuration and the **same** volume mounts, networks and restart policy.
Do not recreate any other service in the deployment (Harbor, databases, identity
provider, proxies, relays).
No config migration is required: new state fields are optional and new files
are created on demand.

## 6. First checks (ingestion still paused)
- Which build is running (read-only): `ops/rowboat-fix/verify-deployed-revision.sh
  <core-container> <release-sha>` compares the **image's** `org.opencontainers.image.revision`
  label with the expected commit (a label given to the container at run time is
  ignored and reported) and prints the image ID, the other labels and `/health`. **`/health`'s `serverVersion` is not the build identity**: it is
  `npm_package_version`, which the production Dockerfile deliberately keeps at
  `1.1.4` (see [L](L-production-log-and-version-reference.md)).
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

**Image rollback restores the original code and leaves all data readable, but
"readable" is not "operationally correct" for every state.** Tested on isolated
copies with the **unmodified base** (`scenarios/rollback_consume.test.ts`):

| State the corrected build left | What the original build does | Action needed |
|---|---|---|
| New optional fields in `outlook_sync/sync_state.json` (`delta_init`, which also holds `blocked`, and `pending_conversations`) | ignored, carried along untouched | none |
| `knowledge_graph_backoff.json` | ignored | none — but see the cooldown row |
| Initialization **in progress** (checkpoint, no usable cursor) | re-initializes with its own defective `$deltatoken=latest` flow, then repeated full syncs | keep ingestion paused; the corrected build must be redeployed to finish |
| Initialization **completed** (usable cursor) | continues incrementally from the persisted cursor; already-processed mirrors are not requeued | none |
| `pending_conversations` entry, conversation **from the last 2 days** | the old build's own recent-mail backfill re-mirrors it | none |
| `pending_conversations` entry **older than 2 days** (including exhausted ones) | the identifiers are preserved, but the old build never retries them: that change is not mirrored until the conversation next changes | **targeted recovery: procedure A or B below** (never delete the delta cursor) |
| Provider cooldown recorded (`knowledge_graph_backoff.json`) | does **not** honor it: it resumes the original retry storm against a throttled provider | keep automatic knowledge ingestion **paused** after rollback |
| `blocked` inbox state | ignored; the old build runs its own (broken) initialization each cycle | keep ingestion paused |
| New email already processed into notes | graph state and notes are untouched and readable | none — this information is legitimately retained |

### Recovering recorded conversations (any age) — targeted, no cursor deletion

The corrected build never drops a conversation it could not mirror. Its entries
are in `outlook_sync/sync_state.json` under `pending_conversations` (each with
`attempts`, `retry_at`, `last_error`, and `exhausted` once fast retries are spent;
at most 200, ~150 bytes each). They are retried with backoff, then once a day. The
sync activity feed and the log show a notice (counts only, no ids) when any are
exhausted. Both procedures below were validated on isolated synthetic state.

**A. Roll forward briefly, drain, then roll back (recommended; works for any age).**
Run the corrected image against the same work directory with ingestion still
paused, fix the underlying cause if there is one (for example free disk space), and
create the empty file `outlook_sync/requeue_pending` in the work directory. On the next
sync cycle (≈30 s) every recorded conversation is re-armed and retried immediately;
the file is consumed. Wait until `pending_conversations` is gone from the state
file, then roll back if needed. The cursor and every other mirror are untouched
(tested: byte-identical), and the original build then reads the result and
re-queues nothing that was already processed (only the newly mirrored
conversation is new to the knowledge graph).

**B. Original build only (no roll-forward possible).** Make the conversation
re-enter Outlook's change feed from the mailbox side (for example flag then unflag
the message, or mark it unread then read). The original build's next delta round
reports it and mirrors it, whatever its age. No state edit, no cursor change, no full sync
(tested). Do this only for the conversations you need.

**If the recovery list is full** (200 conversations recorded, the log and the sync
activity feed say "recovery list is full"): healthy mail in the same batch is still
mirrored, but the cursor is held and the same batch replays until entries are
resolved. Read `last_error` for each entry in `outlook_sync/sync_state.json`, fix the
cause, and create `requeue_pending`. Entries that can never succeed (for example a
conversation Graph permanently refuses) can be removed from `pending_conversations`
while the container is stopped; that discards only that one recorded change.

Do **not** recover by deleting `deltaLink`: the original full sync is bounded to the newest
messages, so it cannot recover older conversations, and it discards the cursor.

Procedure: stop `<core-container>`, recreate it from the retained `<core-image>`
with the same configuration and volumes. **Keep ingestion paused when rolling
back.**

Do **not** restore the whole work directory from backup: that would discard
legitimately created information (processed graph state, new notes, newer
mirrors) and make processed files re-extract. If one file is corrupt, restore
that file alone and record exactly what is lost (`knowledge_graph_state.json`:
files processed since the backup are re-extracted; `outlook_sync/`: the cursor
is lost and the next initialization starts over). The graph state stores
absolute file paths, so keep the work directory mounted at the same path.

## 11. Owner-authorized diagnostics (not performed)
These need live access and were deliberately not done:
1. **Capture the real Graph response** for the old initialization request from
   a test mailbox (status, presence of `@odata.nextLink`/`@odata.deltaLink`,
   no tokens) to confirm defect 2 in [A](A-root-cause-and-upstream-assessment.md).
2. **Two Codex structured-output calls** ([H](H-controlled-live-diagnostics.md)
   §2) using a disposable account, to see whether the backend rejects
   non-required properties under `strict: true`. The classifier now sends the
   required-nullable shape (probe B); a rejection of A with an acceptance of B
   confirms the correction was the relevant one. Until then it is a documented
   standards-compliance fix, not a verified cure for the production 400s.

## 12. Harbor and the coordinated upgrade (plan — not an authorization)
*The rehearsed migrations 067 and 078-085, the tested Core and Harbor combination and the three rollback paths are in [M](M-core-harbor-upgrade.md); the "not rehearsed" statement for 067 and 079-084 below is superseded by it.*

What changed upstream and why it matters here is in [K](K-upstream-synchronization-and-harbor-upgrade.md) §4-5.
**The core image is not independent of Harbor (corrected 2026-12-10; this section said otherwise).** A core built
from upstream `893c923b` or later cannot read the per-space search answers of a Harbor built before the org search:
per-space Spaces search fails until that Harbor is upgraded. Everything else that could be probed works against a
Harbor built from `62a5f2cd` or `85940ad8`, and the features that need a newer Harbor (org search, huddle tools,
Slack import, Team map, scheduled wake-ups) are absent until it is upgraded. The reverse direction has no such
break: an older core (the previous candidate's, or `62a5f2cd`'s) reads every route of the new Harbor (one new live event is
ignored). The source commit of the Harbor a deployment runs is not known to this repository and must be confirmed by the
operator before a core built from `893c923b` is deployed (K §5.1).

**Order (from the tested compatibility, not assumed).** (1) Backups. (2) If per-space search is used: **Harbor
first, as a separate step** (an older core reads the new Harbor), then the core image, with ingestion still
paused. If it is not used, the core image on its own is acceptable and Harbor can follow whenever the owner wants
wake-ups, the org search or the Team map. (3) Desktop/web clients last: a *new* renderer against an *old* Harbor
shows a failing Team map and a failing org search (404) on every refresh, the reverse is harmless. Upgrade no
client before its Harbor.

**Backups (verify each).**
- Harbor: a PostgreSQL dump taken with the server's major-version tools
  (`pg_dump -Fc`) is a consistent snapshot of the database without stopping
  anything; a copy of the live data directory is **not**. Also keep the migration
  ledger (`select id, applied_at from schema_migrations`), the blob store
  (S3 bucket or `BLOBS_DIR` volume) and Harbor's environment/config, and the
  running image's tag **and id**.
- Rowboat core: the work directory is written continuously; a copy of a running
  one is not a transactionally consistent backup. Keep ingestion paused, quiesce
  (stop the core container briefly) for the copy, and keep the copy off the volume.
- Do none of this against production without the owner's go-ahead; nothing here
  was done.

**Harbor cutover facts.** Migrations apply **at process start with no opt-out**,
so the moment the new Harbor starts on the production database every pending migration is applied: 078 and,
from the 2026-12-10 base, 067 (inserted in the middle of the list) and 079-084 (K §4). 083 and 084 build indexes
on **existing** tables (`agent_connection_threads`, `memberships`) without `CONCURRENTLY`: writes to those tables
wait for the build, whose length depends on their size.
Run exactly one instance (upstream's stated limit; see K for the concurrent-claim
observation). Wake-ups stay inert until an entry is saved with the flag and a
space-agent model is configured; **to keep them off at first, do not configure the
space-agent model** (`HARBOR_BILLING_*` / `HARBOR_SPACE_AGENT_MODEL_*`).

**Rollback.**
- *Core image:* as sections 3 and 10; unchanged by this release.
- *Harbor image:* for 078 the previous image starts on the migrated database and serves
  every read and write tested (disposable PostgreSQL 18, real previous image;
  results in D). The new tables **remain**; they are empty unless wake-ups were
  used, and the previous code ignores them and does not block deleting a space.
  **Migrations 067 and 079-084 were not rehearsed**: do that on a disposable copy of a
  database restored from the production dump before any cutover.
- *Schema:* there is no down-migration and none should be written. Restoring the
  pre-upgrade dump is the only schema rollback, and it loses everything written
  since; dropping the new tables by hand is possible but only worthwhile after
  confirming nothing uses them (082 renames and alters tables that 079-081 create, so
  they must be dropped or kept as a set).
- *Effects that outlive a rollback:* wake-ups that already ran (messages posted,
  model spend, apps read, other agents mentioned). The flag stays in the entry's
  data while the rule rows are not maintained by the old code, so rules and entries
  can disagree if entries were edited under the old code: clear the flags (or turn
  the space agents off) **before** rolling Harbor back if wake-ups were enabled.
- Never delete the Outlook delta cursor, and never restore the whole Rowboat work
  directory, as a general recovery: section 10 has the targeted procedures.

**Essential checks after a cutover** (the rest are optional feature checks):
core and Harbor health; existing sign-in; existing Spaces, conversations and
Huddles open; MCP tools and the ACP integration respond; for Outlook, delta state
present and incremental sync running with ingestion deliberately resumed only
as in section 8; no growth of the pending-conversation list. Optional: mobile
connection, the Team map, a scheduled wake-up in a test space once the model is
configured and the owner decides to enable them. The two standalone live
diagnostics (section 11) are not prerequisites.

**Information needed to build a production-equivalent Harbor image** (the
repository cannot supply it; none of it is requested here):
1. Is the running image the official Dockerfile unmodified, or a modified copy or
   pipeline, and which exact base (the official one is the moving tag `node:22-slim`)?
2. Where does the image live and how is it deployed and stopped (SIGTERM handling)?
3. The environment variable *names* and sources: is `HARBOR_MODE=deployment` set
   (without it the container boots development authentication); `APEX_DOMAIN`,
   `AUTH_ISSUER`, `PORT`, the pool size; which of the internal, integration, web,
   billing, space-agent-model, maritime and blob variables are set.
4. The PostgreSQL version and where it runs, connection and TLS settings, and the
   existing backup/restore procedure.
5. The blob store (S3 or a volume).
6. The front door: proxy or load balancer, wildcard host routing and certificates,
   WebSocket (`/v1/live`) upgrade and timeouts, public URLs.
7. How the secrets are injected and whether the sealing key ever rotated.
8. How many instances run, and any health check or log shipping.
9. Which Harbor commit is deployed, and whether it carries any non-upstream commit
   (the source of a deployed Harbor was assumed to be upstream `62a5f2cd`; only its ancestry
   was verified).
Until those are answered, a Harbor image built from the official Dockerfile is
**upstream-equivalent**, not production-equivalent.

## 13. Running a script inside the running container (`docker exec`)
`docker exec` forwards your terminal's stdin to the process **only with `-i`**.
Without it a heredoc is silently dropped: `python3 -` reads an empty program,
exits 0 and prints nothing, which looks like "the diagnostic found nothing".

```sh
# correct: -i attaches stdin
docker exec -i <core-container> python3 - <<'PY'
import json, sys
print(json.dumps({"python": sys.version_info[:2]}))
PY

# wrong: no output, exit 0 (documented here as the counterexample)
docker exec <core-container> python3 - <<'PY'   # rc-allow-no-stdin: shows the broken form
print("never runs")
PY
```
- `-it` is for an interactive terminal; do not use it when piping or redirecting
  (no TTY). `docker compose exec` attaches stdin by default; add `-T` when there
  is no terminal.
- A diagnostic should treat empty output as a failure, not as "nothing found":
  `out=$(docker exec -i <core-container> python3 - <<'PY' ... PY) && [ -n "$out" ]`.
- `ops/rowboat-fix/check-docker-exec-stdin.sh` scans `ops/` and `docs/` for
  `docker exec` commands that read stdin without `-i` (heredoc, `<`, a pipe, or
  `python3 -` / `node -` / `sh -s`); an `-i` that belongs to the container's own
  command (`grep -i`) does not count. The harness test runs it.

