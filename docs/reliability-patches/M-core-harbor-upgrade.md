# M. The coordinated Core and Harbor upgrade (2026-12-11)

Owns: the one upstream commit both Core and Harbor are built from, what changed since the
previous candidate, which corrections are retained, how the Harbor image is built, the
rehearsal of Harbor's nine pending database migrations (method, results, locks, failure and
recovery), the compatibility of this Core with this Harbor, what was validated about a deployment's
private startup entrypoint (without describing it), and the three rollback paths.
Why upstream's changes matter (the base before this one) is in
[K](K-upstream-synchronization-and-harbor-upgrade.md); the corrections themselves are in
[B](B-correction-inventory.md); the generic cutover plan is in
[F](F-deployment-and-rollback-runbook.md) §12. Everything here ran in isolated containers on
synthetic data. Nothing was run against a production system, nothing is deployed, and
nothing here authorizes a deployment.

## 1. The base
**Final base (2026-12-12): upstream `2c41ab5f9b432d8df257ac7f45a03453d1325288`** (02:03 UTC, merge of #1639). The branch `integration/core-harbor-2c41ab5`
is an ordinary merge of it into `integration/core-harbor-51ccd2be` (no rebase, no rewrite: all 36 commits of the earlier branch stay ancestors with
their SHAs). The two upstream commits since `51ccd2be` (#1639 "one Tabs, a real space menu, dialog sizes, settings rows and one shortcut
registry") change 119 files: 115 in the renderer, `menu.ts` in the desktop main process, and a new shortcut registry with its test in `shared`.
**Nothing in `apps/harbor`, the headless Core server, a protocol, a manifest, a lockfile, the Dockerfile or a migration**, and no file a
correction touches (zero overlap): the corrections' cumulative diff against upstream is byte-identical before and after the merge (same SHA-256),
and the difference between the two branch tips is exactly upstream's own `51ccd2be..2c41ab5` diff. `shared` is built into the Core image, so
the Core image's content changes; the Harbor image's layers do not (only its revision label). The paragraphs below describe the previous base
and still hold for everything they cover.

Before that, the branch `integration/core-harbor-51ccd2be` was cut from upstream `main`, fetched immediately before the branch was cut and again before the gates; both times it was
`51ccd2be2e7a3495b51020ea558850cec2053543` (2026-12-11 18:59 UTC, merge of #1638), with no commit beyond it. It supersedes `b7eaaa07df88bca7d7fac06de309ad29c0eda2ad` (09:42 UTC, merge of #1630), the base of the
branch `integration/core-harbor-b7eaaa07`, which is kept unchanged. The 18 commits between them change 17 files: 16 in the renderer
(the Spaces thread and header, the composer's image tiles, the Huddle orb palette, activity placeholders) and one design document:
**nothing in Harbor, Core, `shared`, the protocol, a manifest, a lockfile, the Dockerfile or a migration**, so everything validated at
`b7eaaa07` about the database, the API and the images still applies, and was re-run on the new commit.
Since the earlier candidate's base (`893c923b`, [K](K-upstream-synchronization-and-harbor-upgrade.md) §1) upstream adds 45 commits and changes 200 files (at `b7eaaa07` it was
27 commits and 192 files: 172 in the renderer, 7 in Harbor's server, 2 in Harbor's protocol, 4 in the mobile app, 3 in `shared`,
1 in the desktop main process, and documents). **No manifest, lockfile or Dockerfile
changed** (no dependency change, in either workspace). No file the corrections touch changed
(zero overlap).

What matters for the database and the API is small and is all in Harbor:
- **Thread search** (`SearchKind` gains `'threads'`; a new `ThreadSearchHit`; `SearchResults.threads` defaults to `[]`;
  the search tool's description names it).
- **Migration `085-session-title-search`**: a GIN full-text index on `messages.session_title`.
  The B-tree `messages_session_idx` already exists and does not serve a text search.
- Message links in `shared`, and one IPC file in the desktop main process (not in the headless image).

## 2. The corrections (retained unchanged, none retired)
The branch `integration/core-harbor-51ccd2be` (kept unchanged; the final branch merges upstream into it) starts from the clean upstream commit and replays, in their original order with
`git cherry-pick -x`, the previous candidate's 31 commits (15 of them change 17 production files, +1,663/-125 lines; the rest are tests, validation tooling and
documents) and the three commits of that candidate that carry the Harbor tooling and this document (34 commits); none conflicted. **Verified:** `git range-diff` pairs all 34 and shows only the added
provenance line in each message; the cumulative diff of the corrections against the base is byte-identical on the old and the new
branch (same SHA-256), and the difference between the two branch tips is exactly upstream's own `b7eaaa07..51ccd2be` diff. Upstream
has no equivalent of any correction (they touch Outlook, the email mirror, AI retry and the attachment parser; upstream's changes
touch none of it), so [G](G-patch-retirement.md) retires nothing. The `fix/outlook-send-integrity`
investigation is a separate workstream and is not in this branch (no email-sending, draft-cleanup or local
usage-accounting change). **Expected future conflicts:** none at this base; the files with the most upstream
traffic are the headless assembly and the Outlook sync, where the corrections are concentrated.

## 3. Harbor: how the image is built
`ops/rowboat-fix/harbor/build-harbor.sh <repo> <commit>` exports the commit with `git archive`,
checks that the exported Dockerfile is byte-identical to the committed one, and builds
`apps/harbor` with **upstream's Dockerfile unmodified** (linux/amd64), adding only labels
(`org.opencontainers.image.revision` = the commit, the base image digest). The Dockerfile's base is
the moving tag `node:22-slim`; the digest actually used is recorded in the build log and the label.
**Image labels** (both images): `org.opencontainers.image.revision` is the commit the image was built from, `org.opencontainers.image.source` the
public repository URL, `io.rowboat-fix.upstream-base` the upstream commit, and the base image digest is recorded. **No label names a release, a tag or a
version that does not exist**: an earlier Core candidate carried a label naming a release reference that had never been created; it was removed, and
nothing marks either image as released. Both images are built from the same final commit, so the two revision labels are identical.
Every runtime fact the Dockerfile does not pin (environment, ports, networks, proxy, PostgreSQL and the
identity provider) belongs to the deployment and is deliberately not baked in.

**The deployment starts Harbor through a private startup entrypoint that is not in this repository** and is never part of an image or
a release asset. Its contents are deliberately not described here. What was run against this exact image is in section 5a.

## 4. The migration rehearsal
`ops/rowboat-fix/harbor/rehearsal.sh` runs PostgreSQL 17.12, a synthetic OIDC server and a test
runner on a private network.
1. **Baseline.** The previous release's own Harbor build (upstream `62a5f2cd`, 76 migrations through
   `077-message-browser-login`) migrates an empty database and serves one org; the candidate Core's real client seeds
   three spaces (two private, one open), two people, threads with replies and session titles, a topic and three files. Then a synthetic
   backfill marker (`backfill:017-mentions:…`) and agent-connection thread records (two with a `workspaceId`, one
   without) are added. The result has 51 tables and `messages_session_idx`; the five core tables (members, spaces, memberships, messages, events) have rows.
2. **Official migrations only.** The candidate's own `migrate(db, {upTo})` applies each of the nine pending migrations in
   turn; no migration is edited, reordered or replaced. Synthetic Slack rows are inserted between the stages so
   082's restructuring has something to restructure.

| Migration | What it does | Result on the baseline | Table locks it holds (observed) |
|---|---|---|---|
| 067 slack-prepare-org-members | drops three foreign keys *if they exist*, on tables that may not exist | **safe no-op**: schema and every row unchanged (those tables do not exist in the baseline); ledger row added | none on user tables |
| 078 space-agent-wake-ups | two new tables, one index | created, empty | new tables only; a brief share-row-exclusive lock on `spaces` (foreign key) |
| 079 org-slack-imports | three new tables with `org_id`, foreign keys to `members` and `spaces`, a unique index on `(org_id, dedupe_key)` | created; the unique index rejects a duplicate import | new tables; share-row-exclusive on `members` and `spaces` |
| 080 verified-profile-email | one new table | created | new table; share-row-exclusive on `members` |
| 081 slack-email-links | one new table, one partial index | created | new table; share-row-exclusive on `members`, `spaces` |
| 082 slack-suggestion-review | renames `verified_profile_emails`→`profile_emails` and `slack_email_links`→`slack_suggestions`; drops `issued_at`, `approved_by`, `notify_on_match`, `notice_id`; adds `member_ids`, `name`, `deactivated`, `dismissed_match`; one `UPDATE` backfilling `member_ids` | all rows kept; `member_ids` filled from the newest *imported* job for the space and `[]` for a space whose job failed | access-exclusive on the tables it alters, **including `members`** (metadata only, milliseconds) |
| 083 connection-thread-workspace | index on `agent_connection_threads (org_id, data->>'workspaceId') where data ? 'workspaceId'` | built, valid | **share lock** on the table (blocks writes, not reads) for the build |
| 084 memberships-by-member | index on `memberships (member_id, space_id)` | built, valid | share lock on `memberships` |
| 085 session-title-search | GIN index on `to_tsvector('simple', session_title)` where `session_title is not null` | built, valid; the planner uses it (with sequential scans disabled, as the table is tiny); both seeded titles are found | share lock on `messages` |

**Data preservation.** After all nine: nothing of the baseline schema is removed or altered (every baseline table, column with its
type, nullability and default, index and constraint is still present, unchanged); every one of the 50 non-ledger baseline tables has the same row
count and the same content digest (an `md5` of the ordered row text); every baseline ledger row (id **and** `applied_at`) is unchanged, including
the backfill marker; exactly the nine pending ids were added once each, in application order; running the ladder again
applies nothing. The schema gains seven tables (`profile_emails`, `slack_import_jobs`, `slack_import_sources`,
`slack_profile_links`, `slack_suggestions`, `space_agent_wake_runs`, `space_agent_wake_ups`: 47 columns, 18 constraints and 13 indexes between
them) and three indexes on existing tables (083-085). No migration adds a backfill marker. (Start-up still runs Harbor's idempotent asset-search backfill, as the previous release did.)

**Durations.** Each migration's wall time on the baseline was 49-89 ms; most of that is the runner re-walking the 77 already-applied
entries (one transaction and advisory lock each), so it is an upper bound for the migration itself. On a scratch copy with 200,000 rows
each in `agent_connection_threads`, `memberships` and `messages` (10% with a session title), the builds took 127 ms (083), 791 ms (084)
and 148 ms (085) (the same order as the previous candidate's two runs of the same tooling). The scratch rows are copies of one seeded row with unique keys, so they share one
`workspaceId`, one space and one title pattern: the figures are lower bounds for realistic data. A concurrent single-row writer
to the table being indexed was blocked for 87, 742 and 118 ms (most of each build); a concurrent reader of **that same table** never waited more than
3 ms. These are the non-`CONCURRENTLY` builds the migrations specify. The release in use has a few rows in these tables, so production is
expected to take milliseconds; that is an expectation, not a measurement of production.

**Failure and recovery** (every case starts from a clone of the baseline; the runner commits each migration in its own
transaction under an advisory lock, so a run is **not** atomic as a whole):
- *C1, a migration cannot run* (081's table is pre-created): the run fails; 067, 078-080 stay committed; 081 and later are
  absent from the ledger; nothing of 081 is left; after the cause is removed a re-run completes and the final schema equals an
  uninterrupted run's, with every original row unchanged.
- *C2, failure in the middle of a migration* (082's third statement fails after its rename and column drop ran): the
  **whole migration** rolled back (the rename and the dropped column are undone), it is not in the ledger, 083-085 did not run;
  after the cause is removed a re-run completes and equals the uninterrupted run.
- *C2b, failure after the `UPDATE`* (the rename target of 082's fifth statement already exists, with Slack rows present so the `UPDATE`
  had work): the `UPDATE`, the added column and the earlier rename and column drop are all rolled back, the rows are byte-identical, and after the
  cause is removed a re-run completes, equals the uninterrupted schema and backfills `member_ids`.
- *C3, two Harbors starting together*: both finish, every migration is in the ledger once, the schema equals the uninterrupted run.
- *C4, a backend killed during 085's index build* (at 200,000 rows): the run fails (the database client emitted one error event
  that nothing handles; Node ends a process on an unhandled `error` event, but the rehearsal did not run a Harbor process through this, so
  whatever supervises Harbor must be expected to restart it), no invalid index and no ledger row remain, and
  the next start builds a valid index and records 085.

Negative control (`test-rehearsal-control.sh`, scripted): the rehearsal run with the *candidate* as the release in use fails with named `FAIL`
lines, because its baseline already has the nine migrations, so the gate does not pass on an empty comparison. The rehearsal rebuilds both
Harbor trees and the Core client from the synced sources before it runs, so the `dist` it calls is the dist of those sources.

## 5. Core and Harbor together
**Image lifecycle** (`ops/rowboat-fix/harbor/lifecycle.sh`, PostgreSQL 17.12, synthetic OIDC server, internal network):
the release-in-use Harbor image (**an upstream-equivalent rebuild of `62a5f2cd`, not the production image, which carries the owner's private deployment configuration**) serves the baseline (17 checks); the candidate image migrates it at start (ledger +9) and passes
the full API check (41 checks); after `docker restart` the ledger is byte-identical and the check passes again; the same under a
read-only root filesystem with all capabilities dropped and `no-new-privileges` (an illustrative profile; the owner's approved profile is not known
here). Upstream's image sets no `USER`: the container runs as root, and the blob volume was written as root.

**What the 41 checks cover**, all through the candidate Core's own client: health; no token, a garbage token and a valid
token of a non-member are refused; an unknown org host is refused; space visibility (a non-member never lists the private Design space);
per-space search; org-wide search; thread search by session title and by body; asset hits; the search tool route and `/mcp`
(`tools/call`, `tools/list`, unauthenticated refusal); Huddle's `search_space`; file listing, reading and upload; thread navigation;
posting then finding a new message at once. **Every hit that can be tied to a known message or file names its true space; a member of
Engineering and the open space never receives a Design hit, title, snippet or path; a search narrowed to a space one is not in is
refused (403).** Negative controls inside the run (each must exit non-zero **and** print `FAIL` lines): the same check with the Engineering and Design ids swapped, and
the new-Harbor check pointed at the old image.

**Direction matrix** (`ops/rowboat-fix/scenarios/harbor-compat.sh`):

| Core | Harbor | Result |
|---|---|---|
| this candidate | this candidate | control run: 35 routes validated, 19 skipped (they need ids or bodies the probe cannot seed); the full API check above covers search, MCP and Huddle |
| this candidate | an upstream-equivalent rebuild of the release in use (`62a5f2cd`) | **per-space search breaks** (3 rows: its answers lack `spaceId`), 6 routes absent (org search, tool route, team, Slack), 28 the same |
| the release in use's Core (`deployment/stable`) | this candidate's Harbor | 32 routes the same, none breaking or different, 3 refused, 17 skipped (run with `PROBE_TREE` set to the candidate: the older tree has no probe script) |

So **Harbor must be upgraded first**, then Core. A Core from this branch must not run against the old Harbor. The same
old-Core-on-new-Harbor direction is what holds between the two steps of a cutover.

**What was not tested** (section 8): the real identity provider, the reverse proxy, the real
database size, live Slack, and any provider.

## 5a. The deployment's private startup entrypoint, run against this image
The deployment starts Harbor through a startup entrypoint that is private: it is not in this repository, not in any image and not in
any release asset, and what it does is deliberately not described here. It was run against this exact Harbor image by a private
harness kept outside every repository (the file verified by SHA-256 before each run and mounted read-only), on synthetic data only, in
containers under the owner's stated non-root hardening profile with the owner's own container health check (its exact command and timing,
as supplied; not reproduced here, and verified in the container's configuration). **128 checks passed, 0 failed.** What the run shows
that concerns Harbor and this image, and not the entrypoint's own logic:
- *Compatibility.* The image starts and becomes healthy under that profile; the existing organization's data is unchanged (a row digest
  of every baseline table); exactly the nine migrations apply; the schema afterwards is **identical** to the one the plain `migrate()`
  reference produces (tables, columns, indexes, constraints, sequences, triggers, functions, extensions, views), so the entrypoint adds
  no schema; the 41-check API run (section 5) passes through it; a blob written through the API is on disk, owned by the profile's uid,
  and reads back byte-identical after a restart; a restart reapplies nothing; SIGTERM ends it with exit code 0 in under a second.
- *Rollback and upgrade-again* (section 6) were repeated through it: the stand-in previous image on the migrated database, on a restored
  dump, and the candidate migrating the restored database again.
- *A fresh, empty database* bootstraps, passes the full 41-check run, and a restart changes nothing. **An edge case in upstream's own
  migrations:** on a fresh database migration `067-orgs-return` always creates a default organization from Harbor's deployment variables
  (`HARBOR_NAME`, `AUTH_ISSUER`, `APEX_DOMAIN` or `HARBOR_ADDRESS`). Left unset, or set to a name other than the host a bootstrap wants,
  it is an empty organization with no domain that nothing routes to. If `APEX_DOMAIN` (or `HARBOR_ADDRESS`) equals that host, the default
  organization takes the host first and a bootstrap that provisions its own organization for it cannot (reproduced with and without
  `AUTH_ISSUER`). No code change is needed: do not set those variables to the organization's host on the first boot of an empty database. An
  existing or restored database never runs 067 again.
- *Fresh install and disaster-recovery environment.* Requirement: **on the first boot of an EMPTY database do not set `APEX_DOMAIN` or `HARBOR_ADDRESS` to the
  host that a bootstrap will claim** (leave them unset, or set them to a different name; `AUTH_ISSUER` and `HARBOR_NAME` are harmless). Tested: unset, and a
  different name, bootstrap normally; equal to the host fails (reproduced with and without `AUTH_ISSUER`). Recovering from a `pg_dump` is **unaffected** whatever those
  variables hold, because the migration is already recorded as applied and never reruns (tested with all three set to the organization's values); an existing
  production database is likewise unaffected. Blobs are separate from the database and must be restored from a backup taken at the same time. The owner-held procedure
  is private.
- *Two `migrate()` calls* (a caller's own, then Harbor's start-up one): the second leaves the ledger byte-identical and issues no write
  except the idempotent `create table if not exists schema_migrations`; Harbor's own start-up call after it changes nothing. A caller that
  reads the organization directory before Harbor's start-up migration needs its own call on an empty database (the lookup fails without
  it); on an existing database it is redundant. Nothing was removed.
- *Concurrent first boots.* Two instances started together on an empty database both came up healthy with one organization (the leg does
  not establish that they raced on the check-then-create). That window was therefore **forced** directly: three simultaneous
  `createOrg` calls for one host leave exactly one organization and refuse each loser whole (`already routes`).
- *Interrupted and failing migrations.* A Harbor killed (SIGKILL) while its last migration was blocked on a lock (86 of 87 ledger rows)
  left no open transaction, and the ledger was still 86 rows after the lock was released (the migration in flight did not commit); the next
  start completed to the reference schema. A migration made to fail stopped the start with a non-zero exit, and after the cause was removed
  the next start completed to the reference schema.
- *Stopping during start-up.* An entrypoint that installs its signal handler only after start-up has finished ignores SIGTERM until then (Node as the
  container's first process has no default signal action), so a stop in that window ends in SIGKILL after the grace period (Compose's default is 10 s;
  the window was 0.7 s on a migrated database). Every interruption tested is **transaction-safe and recoverable**: a stop while a migration was blocked left the
  ledger exactly as far as the last committed migration, no open transaction, and the next start completed to the reference schema; a stop during the
  one-transaction bootstrap of an organization left nothing of it behind (no organization, domain, member, identity or space) and the next start created it
  correctly. A longer `stop_grace_period` would not help (the signal is ignored regardless) and none is needed; an init process (`init: true`) makes the early stop
  immediate (exit 143) without changing any of this and a stop after start-up stays a clean exit 0. The limitation is documented, not redesigned.
- *No secret in logs:* neither the synthetic sealing key nor the database password appears in the log of the main run, the fresh,
  concurrent, interrupted or failing boots.
- *Negative controls* of the harness: a stub that exits immediately and a stub that only answers `/healthz` each make it fail (18 and 11
  failing checks, exit 1). They cover the main scenario only; some later legs have their own controls, others do not.
**Limits.** The image has no `curl`, `wget` or `nc` (none was added): the owner's health check uses `node`, which it has. `/healthz` answers 200 as soon as the
server listens, so health proves "listening", not "serving every org". The path and command the deployment uses were taken from the owner's description, not observed.

## 6. Rollback (three different things)
Reverting an image does **not** revert the database. Verified on the lifecycle run:
1. **Core image.** As [F](F-deployment-and-rollback-runbook.md) §3 and §10. Independent of Harbor *while Harbor is still the
   upgraded one* (the old Core reads the new Harbor).
2. **Harbor image, database not restored.** The release-in-use image starts on the *migrated* database and passes its operations
   check (17 checks); it leaves the ledger untouched, does not remove the nine migrations and the seven new tables, and ignores
   them. Use it when the new Harbor misbehaves but the data written since is wanted. Features that need the new Harbor stay absent.
3. **Harbor after the migrations, with the database restored.** The only schema rollback: stop Harbor, restore the dump taken
   *before* the upgrade into the database (fresh or recreated), start the previous image. Everything written since the dump is
   lost. Rehearsed: a custom-format dump of the baseline restored into a **fresh PostgreSQL 17.12** reproduced the row counts and
   the ledger (ids and timestamps) exactly; the previous image started on it and passed its check; and the candidate image then
   migrated that restored database again to the same final state (so a retry is possible).
The lifecycle legs above use a stand-in for the previous Harbor image. The rollback legs were then **re-run with the exact image the release in use runs**
(exported and transferred privately by the owner; the harness refuses to run unless the loaded image has exactly the expected ID and platform), with the
deployment's private startup entrypoint as the command: the old image started healthy on the migrated database and on the restored one, left both ledgers
untouched and passed its operations check, and the candidate then migrated the restored database again to the reference schema (80 checks, none failing).
There is no down-migration and none should be written. The owner-operated backup and restore procedure (what to capture, how to
verify it, the order of the restore) is private and lives outside this repository; it was rehearsed against synthetic containers
only. **A Core backup is not a Harbor backup** and the reverse.

## 7. Tooling (reproducing this)
In `ops/rowboat-fix/harbor/`: `rehearsal.sh`/`.mjs` (section 4), `baseline.mjs`, `seed.mjs`, `fake-as.mjs` (a synthetic OIDC
authorization server that mints tokens for anyone: private test networks only), `build-harbor.sh`, `lifecycle.sh`,
`lifecycle-seed.mjs`, `api-check.mjs`, `test-rehearsal-control.sh`. All of it runs offline except `pnpm install` during an image build, uses no production
volume, credential or address, and labels what it creates `rowboatfix=1`. The harness of section 5a is private and is not in this repository.

## 8. Not done, and open prerequisites
- The private startup entrypoint was run against this image on synthetic data (section 5a), not in the deployment: the real identity
  provider, reverse proxy and Compose file were not exercised; the health check was reproduced from the owner's description.
- The Harbor image build came entirely from the build cache (`apps/harbor` is byte-identical between `b7eaaa07` and `2c41ab5`), so its
  layers are those of the previous build with a new revision label.
- The lifecycle legs' previous image is an upstream-equivalent rebuild; the exact-image rollback legs (section 6) ran once, against the Harbor image of the
  previous commit and again against the final one. Nothing was accessed on the deployment's server.
- The identity provider, reverse proxy, wildcard host routing and TLS of the real deployment were not exercised (a generic RFC 8414
  server stood in for the identity provider).
- Production's actual table sizes, load and concurrent users were not measured.
- The base image of the Harbor Dockerfile is a moving tag; the digest used is recorded per build.
- No live provider, mailbox or Slack diagnostic was run, and automatic ingestion remains paused.
