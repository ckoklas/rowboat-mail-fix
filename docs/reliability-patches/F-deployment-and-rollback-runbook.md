# F. Deployment and rollback runbook (plan — not an authorization)

Nothing here may be executed without explicit owner authorization. It assumes
an existing self-hosted headless Rowboat whose automatic knowledge ingestion is
**paused** (every source `enabled: false` in `config/knowledge_sources.json`).
Keep it paused until step 8.

Placeholders: `<core-container>`, `<core-image>`, `<workdir-mount>`,
`<candidate-sha12>`. Do not copy private identifiers into this public repo.

## 0. Dependencies that are NOT in this repository
- **The deployment's own image recipe.** Upstream ships no production headless
  Dockerfile. `ops/rowboat-fix/Dockerfile.headless-bookworm` is a recipe
  **reconstructed from the stated deployment parameters** (node:22-bookworm-slim,
  pnpm 10.20.0, linux/amd64, `/app`, UID/GID 10001:10001, home `/home/rowboat`,
  work dir `/home/rowboat/.rowboat`, port 3220, telemetry off) and the upstream
  build sequence. It is **not** a copy of the deployment's Dockerfile or Compose
  file: diff it against the real ones before shipping the image it produces
  (`ops/rowboat-fix/Dockerfile.headless` is the older generic Trixie recipe,
  no longer exercised by `rc-smoke.sh`). Anything the diff shows (entrypoint,
  extra packages, env, health-check timing, read-only root, tmpfs) must be
  reproduced and smoke-tested again. One known gap to compare: the headless
  terminal starts `$SHELL` or `/bin/zsh` (`terminal/terminal.ts`), and the slim
  image has `bash` but no `zsh` and sets no `SHELL`; the deployment's recipe
  must say which it uses if the terminal is in use.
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
<candidate image>`. It runs the image offline under the hardened runtime profile
(2 CPUs, 3 GiB, all capabilities dropped, `no-new-privileges`, UID/GID 10001,
home at `/home/rowboat`) and checks: the profile held (platform, base, user, `/app`,
port 3220, capabilities, limits, telemetry configuration, with negative
controls), health, auth, restart persistence, clean stop, ingestion respected
(with a positive control) and a first boot on an empty home volume. The check
count and results of the release image are in the annotated release tag.
It validates nothing about live providers, ACP, Harbor or mailboxes.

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
| New optional fields in `outlook_sync/sync_state.json` (`delta_init`, `pending_conversations`, `blocked`) | ignored, carried along untouched | none |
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
