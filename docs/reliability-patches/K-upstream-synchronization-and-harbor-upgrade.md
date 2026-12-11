# K. Upstream synchronization and the Harbor upgrade

Owns: which upstream base the release is built on and why, what upstream added,
whether upstream superseded any correction, what upstream changed in databases,
dependencies and persistent formats, and whether the core of this tree can work with
a Harbor built from an older tree. Test results are in
[D](D-test-and-verification-report.md); the cutover and rollback are in
[F](F-deployment-and-rollback-runbook.md). Nothing here was run against a production
system.

## 1. The base (2026-12-10)
*Superseded on 2026-12-11 by the base in [M](M-core-harbor-upgrade.md) §1; this section is the record of the previous candidate.*

Upstream `main` was fetched and pinned at `893c923b472ac8a09338bdc954834c6327a64ebe`
(2026-12-10 16:38 UTC, "Merge pull request #1612 from rowboatlabs/spaces-skeleton-layout")
and **selected unchanged**. It is 75 commits ahead of the previous base
`85940ad884f708ceee724f11e596f57aa3af62de` (2026-12-09), which was itself ahead of the
earlier upstream release `62a5f2cd` (v1.1.4). Between the previous base and this one 391
files changed (renderer 285, Harbor server 53, Harbor protocol 9, core 11, spaces-client 9,
mobile 9, shared 3, server 1, five documents (two under `docs/`, and Harbor's `AGENTS.md`, `CONTRACT.md` and
`SPEC.md`), two CI files, one skill, the `apps/x` and Harbor lockfile and manifests, the README).

**Zero overlap.** No upstream commit since the previous base touches any of the 36
production and test paths the corrections change (`git log` over those paths is empty), and
none of the 75 commit messages or added lines concerns Outlook, mirrors, retry, cooldown,
structured output or attachments (the matches for `hasAttachments` and `contentId` are
Slack-import rows and a React `useId`).

**Branch mechanics (new, 2026-12-10).** The integration candidate is a new branch,
`integration/rc-20261210-893c923b`, started from the clean upstream commit rather than an
extension of `deployment/stable`. The corrections were replayed with `git cherry-pick -x`
from their independent branches, and every one applied without a conflict:
`fix/email-mirror` (1 commit), `fix/outlook-delta` (3: initialization, recoverability,
recovery in every cycle), `fix/ai-retry` (4: retry bounds and cooldown, deferral during a
pause, deferred Gmail threads, the required-nullable classifier schema) and
`fix/outlook-attachment-metadata` (7 code commits; the published-then-reverted
parser-version bump pair is net zero and is not replayed). Then, as separate commits: the
integration test fixtures and end-to-end scenarios (the only tests that exist for the
combination rather than for one fix), the ops tooling, the documents, the release-gate
correction and the Harbor compatibility tools.

**Completeness check.** For each of the 36 paths the corrections change, the file in the
candidate was compared with the accepted `fix/outlook-attachment-metadata` tip
(`deployment/stable` plus the attachment work): 31 are byte-identical, including every
production file, and the five that differ are test-only integration fixtures, which were then
carried from that same tip. Nothing from the recovery and classification hardening rounds was
dropped.

**The `chatgpt-auth` test fix** (`bb8696349`, three sign-out tests that timed out on a cold
import) is part of this base, so the intermittent failures seen on the previous base are
inherited as fixed, not carried by us.

## 2. What upstream added since the previous base
| Area | Change | In the headless core image? |
|---|---|---|
| Harbor | Slack ZIP imports with profiles and suggestions (#1381; migrations 067 and 079-082); the org's search `GET /v1/search` (#1589); `POST /v1/tools/:name` for the huddle backend; a link-preview card route; Replicas long turns, workspace identity and silent-turn handling (#1573, #1588, #1591); connector stream abort (#1574) | the protocol is bundled (types and schemas); the server is not |
| Core, shared, spaces-client, server | huddles get the space agent's tools and a manager (#1576, #1595); link previews reworked (`spaces/link-preview.ts`); one new RPC channel the headless server serves, `spaces:searchOrg` (the Slack import channels exist in the client and shared types but are not in the server's RPC list: they are client-machine capabilities); the live-socket watchdog finds a dead socket in ~40 s instead of ~95 s (#1580) | yes |
| Renderer, mobile | the Spaces UI: org search, Slack import, threads list, huddle UI, calendar, toasts, page frame | no (the image has no renderer) |
| Tooling | CI shards slow vitest suites (#1596); `apps/x/package.json` gains `build:libs` | no |
| Core test | the `chatgpt-auth` sign-out tests load the models catalog first (`bb8696349`) | tests only |

Earlier, between `62a5f2cd` and `85940ad8` (the previous synchronization): scheduled
space-agent wake-ups (#1496, Harbor only, migration 078), the Huddle pre-warm (#1534), the
Graph tab and Team map (#1567, #1568, Harbor and renderer), the people filter (#1556) and
open-by-default new connections (#1559).

## 3. Did upstream supersede a correction? No
- **Code:** zero file overlap (section 1) and no matching change in any of the 75 commits.
- **Retirement test** (E: a correction is superseded only when its tests pass on upstream
  code without it): the corrections' tests were copied into a clean checkout of the pinned
  commit and run; the counts are in D. They fail there, so nothing is superseded.
- **Open upstream work.** #1509 (Gmail-only "skip unchanged mirror writes", an open draft) and
  #1313 (both providers, open since 2026-11-05) are still open and unmerged, as is the issue
  #1480 they answer. Merged earlier and already in every base we used: #797 (the Outlook
  integration), #1156 (the Outlook rate-limit cooldown, kept untouched), #926, #869, #1224.
  A risk new since the last review: **#846** ("treat owner identity as an email set", open)
  touches `classify_thread.ts`, which the AI-retry corrections also change; expect a textual
  conflict if it lands. #1313 would conflict in `sync_gmail.ts` and `sync_outlook.ts` (the same
  call-site lines), and #1509 would collide with `email/markdown_mirror.ts` (the same new file
  name and exports as the mirror correction).
- No upstream issue or PR exists for the Outlook attachment defect, the delta initialization,
  or background-AI retry and cooldown (searched 2026-12-10).

## 4. Database, dependency and persistent-format changes
**Our corrections' own persisted additions (disclosed).** The corrections change no database, schema, dependency, configuration format
or manifest. They do persist the following, all additive and optional. The first three are part of the previous release candidate
(unchanged against it); the attachment files and link lines are **new against it** (written into the existing directory and the
existing mirror format, so no new format). All are covered by the rollback matrix (F §10, D):
- a new work-directory file `knowledge_graph_backoff.json` (provider cooldown and per-source backoff; bounded: at most 200
  sources and 20 cooldowns);
- optional fields in `outlook_sync/sync_state.json`: `delta_init` (the resumable initialization checkpoint; it also holds `blocked`,
  an inbox beyond the hard limit) and `pending_conversations` (the recovery list, at most 200 entries); an older build ignores
  them and carries them along;
- an operator marker file `outlook_sync/requeue_pending`, consumed on the next cycle;
- the attachment correction writes files under the existing `gmail_sync/attachments/` (a same-named twin's file name carries a
  hash of its attachment id) and link lines in the existing Markdown mirror.
**Everything below is upstream's own.**

**The core and everything the core image contains: none from upstream.** No new persisted file, directory
or configuration key in `apps/x/packages/core` or `apps/x/apps/server` (the link-preview cache
is an in-memory `Map`; the shared additions are types and pure functions), no change to a
stored schema, and no change to an `apps/x` manifest other than its scripts (`build:libs`
added; `test` and `typecheck` call it). The production Dockerfile's entry points (`npm run
deps`, `build:headless`) are unchanged.

**Harbor (a separate service; affected only when Harbor itself is upgraded):**
- **Dependencies:** `yauzl` and `@types/yauzl` added to `apps/harbor/packages/server`
  (`apps/harbor/pnpm-lock.yaml` gains those entries and `pend`). The image's Harbor build stage
  installs from that lockfile. **It has no effect on the core image.** The core has its own, older dependency on
`yauzl ^3.4.0` (`apps/x/packages/core/package.json`, used by `core/src/apps/installer.ts`, present at the previous base too), so the
server bundle has always contained `yauzl`, and the image does (checked in the built image: the string occurs in
`rowboat-server.cjs`, with no `yauzl` directory, since only `node-pty` is installed beside the bundle). Harbor's new `yauzl` is a different
manifest, and `apps/x/pnpm-lock.yaml` is unchanged between the two bases. No non-test code of the core, the server or the spaces-client
imports the Harbor *server* package (`@rowboat/harbor`; only the protocol and the agent runtime are linked in).
- **Migrations** (read from `migrations.ts`; not rehearsed on PostgreSQL this time). Seven
  entries are new against the previous base; against `62a5f2cd` there is also 078.
  | id | What it does | Touches an existing table? |
  |---|---|---|
  | `067-slack-prepare-org-members` | three `alter table if exists … drop constraint if exists` on Slack-import tables; **inserted in the middle of the list**, not appended | no (no-ops where the tables do not exist) |
  | `078-space-agent-wake-ups` | in the previous base; see section 6.1 | no |
  | `079-org-slack-imports` | creates `slack_import_jobs`, `slack_import_sources`, `slack_profile_links` with foreign keys to `spaces` and `members`, adds `org_id`, replaces a primary key, creates a unique index | no |
  | `080-verified-profile-email` | creates `verified_profile_emails` | no |
  | `081-slack-email-links` | creates `slack_email_links` and a partial index | no |
  | `082-slack-suggestion-review` | **renames** the tables of 080 and 081, **drops** columns of them, adds columns, and runs one `update` that backfills `member_ids` from job JSON | no: only tables created by 079-081 in the same release |
  | `083-connection-thread-workspace` | `create index … on agent_connection_threads` (an expression index) | **yes: a non-concurrent index build** |
  | `084-memberships-by-member` | `create index … on memberships (member_id, space_id)` | **yes: a non-concurrent index build** |

  Applied by the runner at every Harbor process start with no opt-out, one transaction per
  migration under an advisory lock, no down-migration. The two index builds (083, 084) block
  writes to those tables for as long as the build takes, which depends on their size (unknown
  here). 082 is the only data-modifying one and acts only on rows created after 079, so on a
  database upgraded from 078 it changes nothing that exists.
- **Wire:** 14 new routes (13 against the previous base), new event variants, and one
  existing response contract tightened (section 5).

## 5. Core and Harbor compatibility (new core, older Harbor)
**Verdict:** a core built from this tree **works with** an older Harbor for every route that
could be checked, **except the per-space search response**, which it cannot read; the features
that need a newer Harbor are simply absent. Harbor is not upgraded and its database is not
touched by anything here.

**Which Harbor?** The Harbor that a deployment runs cannot be read from this repository, and no server was accessed. The
assessment covers a Harbor built from `62a5f2cd` (v1.1.4, the upstream release before the corrections) and from `85940ad8`
(the previous base; its Harbor is byte-identical to `deployment/stable`'s). A Harbor older than `62a5f2cd` is **not covered**.
**The operator must confirm the source commit of the Harbor they run before deploying a core built from this tree** (a release
blocker until then, section 5.1).

**How it was checked.** The core validates every Harbor response against the contract schemas
of the protocol it was built with ("response failed contract validation"), so the question is
whether older answers satisfy the new schemas. Two independent methods, both offline and on
synthetic data (`ops/rowboat-fix/scenarios/`; the classifier's controls are
`test-harbor-compat.sh`):
1. **Live probe** (`harbor-compat.sh`): a real Harbor built from each older tree is started
   (dev mode, in-memory), seeded, and every seedable GET route of the *new* protocol is called
   and its answer validated with the new schema. 60 rows: 56 GET routes and 4 extra checks that need seeded data (search with
   hits, the tool route); 41 rows could be seeded, and of those the answers validated on **both** Harbors number 28 (against
   `62a5f2cd`) and 29 (against `85940ad8`). The other 13 of the 41 (12 against `85940ad8`) are 4 identical refusals (a 403 for the probe's member, a 404
   on both), which prove nothing, 6 entries for routes the older Harbor lacks (5 against `85940ad8`) and the 3 breaking entries.
2. **Static contract diff** (`protocol-contract-diff.mjs`): old versus new schema of every
   route (any method; request, response, parameters, query) and of the live event frames,
   classified by direction. 160 routes are in both protocols (161 against the previous base).

| Result | Live probe (41 routes answered) | Static diff (every shared route) |
|---|---|---|
| Same and readable | **28** validated on both against `62a5f2cd`; **29** against `85940ad8` | 159 of 160 without a breaking difference (120 identical, 39 with only optional property additions) |
| **Breaking** | **3 entries: `search`, `search:message-hits`, `search:asset-hits`, one cause** | **1 route, 2 properties** (below) |
| Absent on the older Harbor | `searchOrg`, `callTool`, two Slack-import routes and, against `62a5f2cd`, `getSpaceTeam` (5 routes; 4 against `85940ad8`) | 14 routes exist only in the new protocol (13 against the previous base) |
| Not exercised | 19 routes the probe cannot seed (hosting, connection and agent routes that need ids; `linkPreview`, which needs a network) | covered by the diff, within its limits |

**The one breaking contract.** `GET /v1/spaces/:spaceId/search`: upstream made `spaceId` a
**required** property of `messages[]` and `assets[]` hits (the org's search must say which space
a hit lives in). A Harbor built before that change does not send it, so the new core rejects
the whole answer. The headless server passes the `spaces:search` RPC straight through to Harbor,
so **per-space search in any Spaces client fails against such a Harbor** until Harbor is upgraded
or the core is not. **Two callers use it:** the `spaces:search` RPC and the huddle's `search_space` tool
(`spaces-client/src/huddle-tools.ts`, bundled into the core), so a Huddle's search fails against such a Harbor as well. The
agent-facing search tool that Harbor serves over MCP is Harbor's own and is unaffected.

**Absent, not broken.** The org search (`spaces:searchOrg`), the huddle backend's tool route
(`callTool`), the Slack import and its profile links, and the Team map answer 404 from an older
Harbor; the new core reports that as an error for that feature only. Live events: the new
protocol adds event variants; the new core reads every event an older Harbor sends.

**Limits of the two methods.** The probe reaches GET routes it can seed and nothing that needs a network, an id it cannot
create, or the live socket. The static diff compares JSON Schemas: it sees properties, types, enums, bounds, unions, records,
tuples and local references, and it does **not** see refinements and transforms, default values, or anything a Harbor checks in
code; its own tests (`scenarios/test-contract-diff.mjs`) were written after a review reproduced blind spots in its first version.
Both agree on the one breaking route, but neither proves that nothing else differs at run time.

| Pair | Works | What differs |
|---|---|---|
| **new core + old Harbor** (this release, Harbor not upgraded) | yes, except per-space search | per-space search fails; org search, huddle tools, Slack import and the Team map are absent |
| new core + new Harbor | yes | nothing: in the control run 35 of the 41 answered rows validate and the other 6 are refusals (403 or 404) for the probe's member |
| old core (`62a5f2cd`, or the previous candidate's `85940ad8` protocol) + new Harbor | yes | every shared route reads (static: 160 routes in both, 0 breaking; live probe: 31 answers validated against the `62a5f2cd` client, 32 against the `85940ad8` one, 0 breaking); the one thing it cannot parse is the live event `slack_profile_linked` (emitted only when a Slack profile is linked), which it drops without closing the socket (`spaces-client/src/live.ts`) |
| any desktop, web or mobile client + any headless server | yes | the server's RPC surface only gains `spaces:searchOrg` |

**The reverse direction (an older core reading the new Harbor)** was run the same two ways with the roles
swapped, for **both** older builds (`PROBE_TREE=rc ./harbor-compat.sh <old tree> <worktree> rc`; the diff with its arguments
swapped): 0 breaking routes. So **upgrading Harbor first is compatible with an older core** (`62a5f2cd` or the previous
candidate), and the upgraded Harbor is compatible with the new core; only the order "new core, old Harbor" costs per-space
search.

### 5.1 Release blockers for deploying a core built from this tree (none of them is a defect of the corrections)
1. **The Harbor a deployment runs must be identified.** Compatibility was established only for builds from `62a5f2cd` and
   `85940ad8`. Until the operator confirms the source commit of their Harbor, compatibility is not established and this is a
   blocker.
2. **Per-space search (and the Huddle's search) fails against any Harbor built before the org search**, which includes both
   builds above. It is not a blocker if nobody uses it, and it is one for a deployment that does.
3. Nothing else was found; the features that need a newer Harbor are absent, not broken.

**What the owner decides before deploying this core against the existing Harbor:**
(a) accept that per-space search is unavailable until Harbor is upgraded (if nobody uses it,
nothing is lost); (b) upgrade Harbor first or together, which is a separate authorization with
its own backups and the migrations in section 4 (F §12); (c) keep the previous core. A
compatibility patch (relaxing `spaceId` in the protocol) was **not** made: it would be a new
custom change to a contract file that Harbor and the core share, to preserve one older answer
shape, and upstream's direction is the opposite.

## 6. Harbor: wake-ups and migration 078 (verified 2026-12-09, unchanged since)
Verified at `85940ad8` by reading the code, with the store-level claims re-tested on real
PostgreSQL 18; **not re-verified** at the new base, where Harbor changed in unrelated areas
(Slack import, org search, Replicas, huddle tools).

### 6.1 Migration 078
Between `62a5f2cd` and `85940ad8` there is exactly one new migration,
`078-space-agent-wake-ups` (a +43-line addition after 077; no earlier entry edited). It is
purely additive: two new tables, `space_agent_wake_ups` (PK space+entry) and
`space_agent_wake_runs` (status check, unique space+entry+scheduled_for), each with a foreign
key to `spaces` `ON DELETE CASCADE`, and partial indexes. No alter, drop, backfill or touch of
an existing table; the wake-up flag lives inside the existing `calendar_entries.data` JSON.
- **Runner:** one transaction per migration under an advisory lock; a ledger id the code does
  not know is **ignored**; there is no down-migration. Migrations apply automatically **at every
  process start**, with no opt-out.
- **Rehearsed on a real, disposable PostgreSQL 18** (see D): applying 078 changed nothing
  pre-existing and created empty tables; applying again is a no-op; the previous Harbor code
  started on the migrated database, served old and new data, and deleted a space that held
  wake-up rows; a fresh database and an upgraded one reach an identical schema. The migration is
  additive, so an image rollback is safe at the data level; **the new tables stay** (schema
  rollback is a restore, not a down-migration).

### 6.2 Scheduled wake-ups (#1496): operational considerations
Verified by reading the code at `85940ad8`, with the store-level claims re-tested on real
PostgreSQL (D). Nothing was run with a live model.
- **Configuration.** A wake-up exists only when a calendar entry is saved with
  `wakesSpaceAgent: true`, through the HTTP route, the MCP calendar tools, or the space agent
  itself. The entry must be timed and its space must have an agent. **Existing entries do not
  become jobs**: no backfill, no startup scan.
- **Model.** The worker only starts when Harbor has a space-agent model: either the billing
  gateway (`HARBOR_BILLING_URL`/`_KEY`) or the deployment's own OpenAI-format endpoint
  (`HARBOR_SPACE_AGENT_MODEL_URL`/`_KEY`, model name `HARBOR_SPACE_AGENT_MODEL`). With neither,
  no worker starts and no space can have an agent. This is separate from Rowboat core's provider
  settings and its cooldown protections, which do not extend to Harbor.
- **Who can create one.** Any space member, including any agent in the space.
- **Recurrence.** Daily, weekly (weekdays) and monthly with an interval and an end date, in the
  entry's own time zone including daylight-saving changes; at most one start per day per entry.
  After downtime, **one** catch-up run is made, for the *oldest* owed start, and only if it is
  under 12 hours late; later missed starts are dropped.
- **No duplicates.** A rule is taken by one compare-and-set; a start is one run (unique
  constraint); a run is claimed with `FOR UPDATE SKIP LOCKED` and a lease. Re-tested on real
  PostgreSQL with 8 concurrent callers. **Observed, not assumed:** two *different* pending runs
  of the *same entry* claimed by concurrent workers were **both** claimed. Upstream states
  Harbor runs as exactly one instance; keep it so.
- **Interrupted runs.** A run whose worker disappears is ended as failed after 35 minutes, not
  retried, and only logged. A graceful stop mid-run cancels that run permanently.
- **Retries and failures.** Up to 3 attempts, 5 minutes apart. Only the terminal failure is
  announced. A run that fails after already acting is re-run from scratch, with possible
  duplicate side effects.
- **Unattended consumption.** Each run is one agent turn: at most 50 model calls and 30
  minutes, up to 3 tries per start. There is **no per-space, per-org or per-day cap and no
  global kill switch**. Controls: do not configure the space-agent model; turn the space's agent
  off; delete the entry or clear the flag; make the org read-only.
- **Not a voice call.** A wake-up starts a text agent turn with no thread and no history.
- **Boot caveat.** An org whose only runnable agent is a space agent is not built at boot, so
  its schedules start firing only after its first request following a restart.

### 6.3 Harbor packaging (what the repository can and cannot say)
The official `apps/harbor/Dockerfile` is unchanged between `62a5f2cd` and this base (the
lockfile gains `yauzl`). It builds on `node:22-slim` (a moving tag), runs as root, has no health
check, and **boots dev mode with development authentication unless `HARBOR_MODE=deployment` is
set** (which then requires `DATABASE_URL`, `APEX_DOMAIN` and `AUTH_ISSUER`). It serves orgs at
`https://<slug>.<APEX_DOMAIN>` with WebSocket `/v1/live`. A production-equivalent Harbor image
cannot be produced from the repository alone; the information needed is listed in F.
