# D. Test and verification report

All authoritative runs executed **inside disposable Docker containers**
(`ops/rowboat-fix/`), `--network none` after dependencies were installed, no
production data or credentials, no Docker socket. External services (Microsoft
Graph, model providers) were **mocked**; nothing here is live-provider evidence.

## Environment
Toolchain image `rowboatfix-dev:node22`, id
`sha256:21ed5c07dc92d173a2b7f644106cb697f802bcce82df457d7e5055a09897cd5d`;
Debian 13, Node v22.23.5, pnpm 10.20.0, git 2.47.3; containers capped at 8 CPUs
/ 12 GB; vitest 4.1.7 with `--maxWorkers=6`. Upstream base
`23968a3865204236284f2e504801ac096dfe8865`.

## Baseline (unmodified base, container `baseline`)
| Step | Result |
|---|---|
| builds (shared, spaces-client, core) | exit 0 |
| `vitest run` core | 110 files, **1150 / 1150** pass |
| `typecheck:core`, `lint` | exit 0 |
First attempt on Debian 12 showed 1 failure (`git worktree add --orphan` needs
git ≥ 2.42): an environment gap, fixed by moving the image to Debian 13.

## Candidate (`deployment/stable`)
| Check | Result |
|---|---|
| full gate, run 1 and run 2 | 118 files, **1268 / 1268** pass; typecheck, lint exit 0 |
| per-branch gates (final commits) | email-mirror 1162, outlook-delta 1176, ai-retry 1224 — all green, typecheck + lint clean |
| existing Harbor suites (`pnpm -r typecheck`, `pnpm -r test`) | exit 0; 92 files, 1220 pass, 1 skipped (upstream skip) |
| `apps/x` `npm test` (shared, spaces-client, core, client, server, renderer, mobile) | exit 0; 240 files / 2044 pass (+ 4 / 73) |
| `npm run typecheck` (all packages), `npm run lint` | exit 0 |
| rehearsal candidate on newer upstream (`2828c931`) | cherry-picks clean; 117 files, **1262 / 1262** pass |

New tests: 118 − 110 = 8 files, 1268 − 1150 = **118 tests** added to core.

### Regression tests fail on the base
- `sync_outlook_mirror.test.ts`: 2 of 3 fail on the base (bytes change each cycle).
- `sync_outlook_delta.test.ts`: 18 of 21 (first version) failed on the base; the
  review-added tests (id-only items) fail on the pre-fix code.
- `build_graph_backoff`/metrics: the base issues 2400 calls where the candidate
  issues 1 (below).

### Scenarios (mocked providers, real files)
| | Scenario | Result |
|---|---|---|
| A | normal mailbox: init → extract once → replays and idle cycles → one genuine reply | pass (`reliability_integration.test.ts`) |
| B | previously synchronized mailbox: stamped mirrors, processed state, legacy cursor, existing note | pass: nothing rewritten, nothing requeued, cursor kept |
| C | **real process kill** of built `dist/` mid-initialization, new process resumes | pass: killed (exit 137) after page 3; restart's first request is page 3, cursor usable (`logs: scenario-c`) |
| D | quota with a 12-source backlog | pass: 1 call, backlog and notes kept, resumes after reset |
| E | deterministic invalid schema | pass: ≤4 calls in 20 min; recovers on config or content change |
| F | production mitigation: all sources disabled | pass: not processed, config byte-identical, Outlook mirroring continues |
| G | rollback: **unmodified base** opens copies of candidate state (interrupted init + quota pause; completed init) | pass: readable, no crash, unknown fields preserved, completed cursor continues incrementally, nothing requeued |
| H | release-candidate container lifecycle | see below |
| I | existing suites (Harbor, apps/x all workspaces) | pass (table above) |

Scenario G caveat: the graph state keys files by absolute path; the fixture was
re-rooted when relocated (otherwise every file looks new — an artifact of
copying, not of rollback). Rolling back before initialization completes makes
the old build start its own (defective) full sync again.

### Scenario H — release candidate image
`ops/rowboat-fix/rc-smoke.sh`: 19 checks, 0 failures on the development image
(health, protected route returns 401 unauthenticated, authenticated RPC reads
seeded knowledge, ingestion disabled stays disabled **with a positive control**
that an enabled source is picked up, no errors, restart persistence, server key
and config byte-identical, clean stop exit 0, no lock left, `--network none`,
no ports, not privileged). The commit-specific candidate image and its result
are in the release notes for the tag (an image cannot record the commit that
contains this document).

## Baseline vs candidate measurements (mocked; invocation counts, not tokens)
Identical harness files (`scenarios/metrics/`) on both trees.
| Metric | Baseline | Candidate | Method |
|---|---:|---:|---|
| Full sync passes, 10 cycles, unchanged mailbox | 10 | 1 | Graph fake: `latest` returns a paged first response |
| Mirror rewrites (mtime changes) | 45 | 0 | 5 conversations × 9 cycles |
| `classified_at` changes | 45 | 0 | |
| `note_creation` turns | 50 | 5 (one per email) | mocked runtime |
| Model calls, quota, 12 pending, 200 cycles (~50 min) | 2400 | 1 | fake clock |
| Model calls in 5 min after a restart (quota active) | 240 | 0 | state persisted |
| Model calls, invalid schema, 80 cycles (20 min) | 960 | 4 | |
| Wire attempts, classifier, HTTP 400 / 401 / non-retryable 429 | 2 / 2 / 2 | 1 / 1 / 1 | `generateObjectSafe(retry, boundedRetry)` |
| Wire attempts, SDK-retryable 429 / 503 | 6 / 6 | 3 / 3 | |
| Wire attempts, malformed 200 output | 2 | 2 | reinforced retry still helps here |
These are mocked counts. **No production token saving is claimed.**

## Flaky upstream tests (documented, reproducible on the base)
Several upstream tests have 5 s timeouts or cleanup races and fail
intermittently under CPU contention: observed `status-tracker.test.ts`
(timeout), `workspace.test.ts` (`ENOTEMPTY`, from an import-time background
writer in `config.ts` racing the test's recursive delete), `chatgpt-auth.test.ts`
(timeout). Evidence it is not caused by the patches: running only
`workspace.test.ts` on the **unmodified base** under CPU load failed 1 time in
40. Mitigation: `--maxWorkers` below the container CPU quota. An early
candidate version of `sync_outlook_delta.test.ts` re-imported the module graph
per test and raised the failure rate; it was rewritten to import once. After
that: 8/8 alternating full-suite runs passed on both trees, and the final gates
above passed twice in a row.

## Independent review (fresh context) and resolution
Findings and what was done:
| Sev | Finding | Resolution |
|---|---|---|
| P0 | delta init used `$select=id`; Graph encodes it in the token, so incremental rounds lose `conversationId`/`isDraft` and silently skip changes while the cursor advances | **fixed**: init selects `id,conversationId,isDraft`; id-only items are resolved, unresolvable ones don't advance the cursor; 4 regression tests |
| P1 | `structured.ts` and `codex.ts` changed behavior for Huddles, the chat permission classifier and interactive chat | **fixed**: Codex change reverted; `generateObjectSafe` change is opt-in (`boundedRetry`), only the three `knowledge_sync` callers opt in |
| P2 | failure budget never reset by progress | fixed |
| P2 | plain Codex 429 read as quota (adapter rewrites every 429 message) | fixed: structured signals (`resets_at`, `plan_type`, code) win over text |
| P2 | persisted deadlines unclamped | fixed (Outlook backoff, pending retry, cooldowns) |
| P2 | classifier success erased a provider pause's strikes | fixed |
| P2 | malformed/unknown failures paused the whole provider | fixed: config scope |
| P2 | other background AI loops not gated | **open, documented** (B) |
| P2 | whole-inbox walk before first mirror on large inboxes | **open, documented** (B) |
| P3 | `DeltaCursorError` wedged incremental sync | fixed (re-initializes) |
| P3 | mirror write not atomic | fixed (write-then-rename) |
| P3 | cooldown save failure has no in-memory fallback | open: if the work dir is unwritable the pause is not remembered |
| P3 | 403 always `auth`; Anthropic credit-balance 400 is `invalid_request` | open (bounded) |
Unverified by the reviewer and still unverified: live Graph behavior, and the
runtime's `[status N — body]` format (it lives in
`apps/harbor/packages/agent-runtime`, not `apps/x`; tests encode it).

## Not executed / not established
- No live Graph, mailbox or model-provider call; real Graph response for the old
  init request never captured; Codex strict-schema rejection unconfirmed.
- Gmail `processThread` end to end (not exported); Gmail covered via helper +
  stamp path.
- The deployment's own image recipe (not in the repo): the headless image here
  is generic and upstream-equivalent only.
- Electron packaging smoke test (CI job `apps-x-electron-package`) was not run.

---

# Final hardening round (supersedes the numbers above where they differ)

## Changes in this round (all inside the existing branches)
In-memory fallback for unwritable cooldown state; the background-runner gate
(`runWhenPossible`/`startWhenPossible`) and event-routing gate; Outlook per-cycle
page budget, hard-limit blocked state, degraded refresh, no whole-inbox prune
while initializing; and the fixes from a **second independent review**.

## Candidate revalidation (final code, containers, network off)
| Check | Result |
|---|---|
| full gate on `deployment/stable`, runs 1 and 2 | 121 files, **1304 / 1304** pass; builds, `typecheck:core`, `lint` exit 0 (both runs) |
| per-branch gates (final commits) | email-mirror 1162; outlook-delta 1183; ai-retry 1250 — green, typecheck + lint clean |
| rehearsal: patches on newer upstream `85940ad8` (4 Spaces/Huddle commits, none touch patched files) | clean cherry-picks; 121 files, **1304 / 1304** pass |
| Harbor `typecheck` + tests | exit 0; 92 files, 1220 pass, 1 upstream skip |
| `apps/x` `npm test` (shared, spaces-client, core, client, server, renderer, mobile) | exit 0; 240 files / 2044 pass, + 4 / 73 |
| scenario C (real SIGKILL, built `dist/`) | killed (137) after page 3; restart's first request is page 3; cursor usable |
| rollback matrix (unmodified base opens 5 candidate states) | 6 / 6 pass (below) |
| baseline-vs-candidate metrics | unchanged from the earlier table (re-run on the final code) |
The broader suites (Harbor, `apps/x`) and scenarios were executed on **this**
code, not an earlier commit. The final candidate commit differs from the
evidence commit only in documentation (verified by exact diff, see the release
notes).

## New automated coverage (1304 − 1150 = 154 tests added to core vs. the 1150 baseline)
Cooldown persistence (unwritable state, in-memory enforcement, no storm,
flush on recovery, accurate error report, clean slate, corrupt file, far-future
deadline repair); background gate (failed outcome, thrown error, other provider,
request-specific failure, unnamed provider, model-only → default provider,
manual and opt-out paths, graph request-shape pause not blocking other runs and
not erased by a success); routing under quota; curation stamp while paused;
Outlook scale (150k and 1.05M messages: per-cycle bound, resume, blocked,
retry after the wait, operator recovery, failing degraded refresh, no prune).

## Rollback matrix (docs F §10)
All five corrected-build states, opened by the **unmodified base**: interrupted
initialization, completed initialization, pending conversation (older than 2
days: not retried → targeted recovery by dropping only `deltaLink`; within 2
days: self-heals), cooldown + processed mail (state intact; the old build
ignores the pause → keep ingestion paused), blocked inbox (readable, ignored).

## Second independent review and resolution
| Sev | Finding | Resolution |
|---|---|---|
| P1 | user-typed `@rowboat` instruction ran through the gated entry point and could be refused during a pause | **fixed**: `runWhenPossible(…, {backoff:false})`; test |
| P1 | gate and success-clear used the config key shared with graph extraction: one use case could blackout the others, and any success erased the graph builder's pause and strikes | **fixed**: generic gate checks the provider-wide pause only; no success-clear there; two tests |
| P2 | routing returned `[]` silently while paused | fixed: raises an error the event processor records on the event |
| P2 | live-note / background-task runners refired and logged failures every tick | fixed: a pause is a quiet deferral |
| P2 | curation stamped its daily timestamp, then failed for a day; pre-built job burned an interval | fixed |
| P2 | `pruneInboxCache` walked the whole inbox every cycle during init/blocked | fixed (skipped while `delta_init` is set); still unbounded on a large inbox in steady state (pre-existing, documented in J) |
| P2 | far-future deadline slid instead of ending | fixed: repaired once and persisted; NaN guard |
| P3 | observer exceptions could reject; stale memory after clean slate; failing degraded refresh had no spacing | fixed |
| P2 | `agent_notes`/`tag_notes`/`inline_tasks` loops log an error per poll while paused | **open**, documented (no provider call, no work lost) |
| P3 | `namedModel` ignores `options.agent`; `blocked.until`/`pages` unclamped against hand-edited state | open (no live caller; needs a hand-edited file) |
Not verifiable by the reviewer, and still not: the turn runtime's exact failed
`outcome.error` text (it lives in `apps/harbor/packages/agent-runtime`); how the
sync activity feed renders a synthetic `runId`.

## Still not established / not executed
No live Graph, mailbox or provider call; the live diagnostics are prepared but
not run (docs H). The deployment's own image recipe is not in the repo; the
generic headless image is **not** production-equivalent. Electron packaging
smoke test not run.

---

# Final targeted correctness round (three P1 fixes) — supersedes earlier numbers

Added as **new commits** on the published branches (`fix/outlook-delta`,
`fix/ai-retry`); no history was rewritten and nothing was force-pushed.

## What was fixed
| ID | Problem | Fix (code) |
|---|---|---|
| P1-01 | a conversation whose change could not be mirrored was skipped (mirror write error, pathological body, non-retryable Graph status) while the cursor advanced, and an exhausted pending entry was deleted | `sync_outlook.ts`: every such failure is recorded in `pending_conversations`; the cursor advances only if the record is durably saved; exhausted entries are kept (daily retry, retried at once on change); counts-only notice; `outlook_sync/requeue_pending` re-arms all entries; at most 200 entries and a full list fails the run without advancing; the 15-minute backfill honours the recorded schedule |
| P1-02 | a provider pause made the classifier return no verdict and both sweeps added the thread to an in-memory skip set until restart; Gmail fetched each thread before finding out | `classify_thread.ts` (`deferredUntilMs`, `classifierPausedUntil()`), `sync_outlook.ts` and `sync_gmail.ts` sweeps: nothing fetched/called/skipped while paused; resumes by itself |
| P1-03 | rollback recovery relied on deleting `deltaLink`, whose bounded full sync cannot recover older conversations | procedures A (roll forward briefly + `requeue_pending`) and B (mailbox-side nudge for the original build) in docs F, validated on isolated synthetic state |

## Regression tests (each fails on the published code where marked)
- Outlook recovery (`sync_outlook_recovery.test.ts`, 12 tests; **8 fail on the published code**): exhausted retries retained (not deleted), bounded to one try per day, reported once without ids, recovery on change, `requeue_pending` recovery without cursor change, unremovable requeue file cannot loop, failed mirror write recorded then mirrored after the disk recovers, failure that cannot be recorded does not advance the cursor and is replayed, 403 recorded, 404 not, full list fails loudly and never drops, entry size bound.
- Classification (**3 recovery tests fail on the published code**; 2 guards pass on both): Outlook end to end (real classifier + sweep; quota during new mail, no provider calls while paused, existing verdict and stamp untouched, deferred threads stamped after the pause without restart; genuine failure still skipped), Gmail enrichment path and unclassified-markdown path (no Gmail fetch while paused, thread not skipped, fetched after), classifier deferral signal.
- P1-03: producer scenario (recorded conversation drained by the corrected build via `requeue_pending`, cursor and other mirrors byte-identical) and consumer checks on the **unmodified base** (7/7): nudge recovers a 10-day-old conversation without cursor change or full sync; the base reads the drained state and re-queues only the one new conversation.
- Updated: the old test that asserted dropping after bounded attempts now asserts retention.

## Revalidation on the final code (Docker, network off)
| Check | Result |
|---|---|
| full gate on `deployment/stable`, runs 1 and 2 | 124 files, **1330 / 1330**; builds, `typecheck:core`, `lint` exit 0 (both runs) |
| per-branch gates | outlook-delta 1198; ai-retry 1260 — green, typecheck + lint clean |
| rehearsal on current upstream `85940ad8` (all fix commits + integration commits) | no conflicts; 124 files, **1330 / 1330** |
| Harbor typecheck + tests | exit 0; 1220 pass, 1 upstream skip |
| `apps/x` `npm test` (all workspaces) | exit 0; 2044 + 73 pass |
| scenario C (real SIGKILL, built `dist/`) | resumes at page 3 |
| baseline-vs-candidate metrics | unchanged |
| rollback: candidate produces 6 states; unmodified base consumes | 10 / 10 and 7 / 7 |

## Actual incremental footprint (published `ef008e1a` → this round)
3 production files, **+237 / −65** lines (163 code-only), including the fixes from
the review below: `sync_outlook.ts` (+161/−57), `classify_thread.ts` (+47/−2),
`sync_gmail.ts` (+29/−6). Tests +706 lines. No new production files, no
dependency, lockfile or protected-path change. Cumulative vs the base: 17 files,
+1493 / −91 (1046 code-only).

## Remaining accepted limitations (unchanged scope)
Scheduled agents without a named provider; meeting prep and summary; per-poll
log noise in three loops; steady-state whole-inbox pruning; knowledge-index
optimization; whether the (now corrected) Codex strict-schema mismatch caused the production 400s; no live Graph or
provider evidence; the deployment's own image recipe is not in the repo.
Specific to this round: a genuine (non-pause) classification failure is still
skipped until restart, as before; recorded Outlook conversations beyond 200 stop
sync loudly (by design, never silently).

## Independent review of this round and resolution
A fresh reviewer read the incremental diff (read-only). No P0.

| Sev | Finding | Resolution |
|---|---|---|
| **P1** | Gmail sweep: a thread deferred during a pause (unstamped markdown + importance-only cache) was sent down the full path, which short-circuits on the valid cache and never classifies, then skip-listed — so "classified after the pause" failed for Gmail's main path | **fixed**: such threads go to the sweep's enrichment pass (classified from cache, markdown stamped, no Gmail fetch); test with the exact scenario (fails on the previous code) |
| P2 | a thread whose own failure is provider-wide would be retried at every pause expiry forever, keeping AI paused almost continuously (regression of the deferral change) | **fixed**: three self-armed deferrals, then the sweeps stop retrying it; deferrals caused only by an already-active pause never count; tests on both providers (fail on the previous code) |
| P2 | a full recovery list stalled healthy mail in the same batch; the notice only went to the console | **fixed**: batch finished, distinct `RecoveryListFullError`, activity-feed notice |
| P2 | recorded conversations and `requeue_pending` were serviced only after a successful main step | **fixed**: serviced in every cycle (stands down while Graph is throttled) |
| P2 | test mocks lacked the new export, silently killing the classification sweep in several suites | **fixed** (integration commit); the integration test now asserts the sweep ran; the requeue scenario now exhausts the entry first so it cannot pass vacuously |
| P3 | stored failure text embedded the absolute work-dir path; silent requeue when nothing recorded | fixed |
| P2 | failures after the mirror write (snapshot cache, attachment list/download) are swallowed, so the entry is cleared | **accepted, not a regression** (pre-existing); a mirror without a snapshot is not recovered by anything |
| P2 | after a deferral only category/knowledge are restored; the fail-open `importance: important` is not replaced by the model's | **accepted** (pre-existing fail-open behavior; deferral makes it more common) |
| P3 | exhausted retry is daily (a >30 min Graph outage puts conversations on it); `loadState()` treats a read error as empty; a deterministic non-Graph error during the fetch phase still aborts the run; `getKgModel` throwing leaves sweeps skip-listing; per-tick "deferred" log line | accepted/documented |
One test of mine was vacuous (a module-level skip set made the bounded-retry
assertion pass trivially); it was found by the reviewer's analysis and my own
instrumentation, given its own conversation id, and now fails on the previous code.

# Final release preparation: Codex schema compatibility and production-compatible image

## Schema decision: implemented (own commit on `fix/ai-retry`)
OpenAI's strict structured outputs require every property in `required` and
express optional values as nullable. The classifier's `summary` and
`draftResponse` were `.optional()`, which the AI SDK sends as non-required
properties (the existing diagnostic test in `codex.test.ts` pins that shape).
They are now `z.string().nullable()` (required, `anyOf: [string, null]`), the
prompt says "use null" instead of "omit", and a one-line `z.preprocess` maps an
**omitted** key to null, so a provider that does not enforce the schema on the
wire (OpenAI-compatible JSON mode sends no schema at all; local models) and
leaves a field out validates exactly as before. Wrong types and missing
`importance`/`category`/`knowledge` are still rejected. Downstream code is
unchanged (`null`, `""` and omitted are all falsy at the two use sites). The
Codex adapter, `structured.ts`, dependencies, state and configuration are
untouched. The other five `generateObjectSafe` schemas have no optional fields.

Evidence (`classify_thread_schema.test.ts`, 28 tests): the real serialized
request from the actual provider adapters (codex, openai, anthropic, google,
ollama, openrouter, aigateway) lists all five properties in `required`, types the
two fields as nullable strings with their descriptions, and keeps
`additionalProperties: false` / Codex `strict: true`; each field's wire schema
equals a plain `.nullable()`'s apart from the description; the OpenAI-compatible
request carries no schema anywhere; the real `classifyThread` → `generateObjectSafe`
→ Codex adapter path against a stubbed endpoint covers a draft, no draft, both
null, keys omitted, empty strings, skip-draft (a returned draft is dropped; the
prompt asks for null) and a wrongly typed value (fail-open, unstamped, not
silently accepted). 13 of the first 20 tests fail on the previous classifier;
the rest are guards for behavior that had to stay.

**Not claimed:** no provider was called, so this is a standards-compliance
correction, **not** evidence that it resolves the production HTTP 400s
([H](H-controlled-live-diagnostics.md) §2 is the check). Known effects: a
backend that enforces the schema (e.g. Ollama's `format`) now emits both keys
(null allowed) where it could omit them; the `rowboat` flavor is the OpenRouter
provider (`gateway.ts`) and is covered by the openrouter case; zod floats
(`^4.2.1`), so the wire tests are the guard against a serialization change on
upgrade.

## Regression results (Docker, network off)
| Check | Result |
|---|---|
| `fix/ai-retry` gate (builds, vitest, typecheck, lint) | 119 files, 1288 tests, all steps exit 0 |
| `deployment/stable` gate, run twice | 125 files, 1358 tests, all steps exit 0 both times |
| Production code changed since the last full evidence | `classify_thread.ts` only (+17/−6); everything else is tests, `ops/` and docs |

Not re-run, because the code they cover is untouched by this round: the
rehearsal on a newer upstream (the selected base is deliberately not moved),
the process-kill scenario, the rollback matrix, the metrics harness, and the
Harbor / all-workspace suites.

## Production-compatible image
`ops/rowboat-fix/Dockerfile.headless-bookworm` is **reconstructed from the stated
deployment parameters** (it is not the deployment's own Dockerfile or Compose
file; see [F](F-deployment-and-rollback-runbook.md) §0 for the diff to do).
`rc-smoke.sh` runs it offline with synthetic data under 2 CPUs, 3 GiB, all
capabilities dropped and `no-new-privileges`, home at `/home/rowboat`, and asserts
the profile held (platform, Debian 12, node 22, `/app`, 10001:10001, port 3220
with no silent fallback, health check, capabilities, limits in the cgroup,
telemetry configuration), plus the lifecycle checks and a first boot on an empty
volume. The release image's identity and its check counts are recorded in the
annotated release tag, not here, so this document does not depend on the
commit it is part of.

Limits of this evidence: offline, so **no live provider, ACP, Harbor or mailbox
connectivity is validated**; the telemetry assertion is configuration-level (no
analytics log line is produced at idle, and no PostHog key is in the environment
or bundle); the first-boot check covers a named volume, not a bind mount owned by
another uid; the cgroup checks assume cgroup v2.

**Independent review (read-only, fresh context) of the schema commit and the ops
files** and what changed: P1 the telemetry "control" could never pass (the image
env is inherited) and the log line it looked for is never produced at idle:
replaced by the configuration assertion with a probe control; P2 the older
Trixie image's `VOLUME` nests under the new mount: `rc-smoke.sh` now targets the
Bookworm image only; P2 the capability probe could pass vacuously: both values must
now equal zero; P2 a comment and a test name claimed more than they asserted:
per-field comparison with a plain `.nullable()` and a raw-body check were added;
P2 `BASE_IMAGE` could be silently unused, the digest was not recorded and the
platform not asserted: guard, image label and post-build check; unlabelled helper
containers now carry the project label. The reviewer found no behavioral change
beyond the documented ones. Lint caught one more error in the new test after the
review; fixed before the final runs.

# Upstream synchronization (2026-12-09)

Evidence is for the integrated source `236d184e3` (`deployment/stable` after the
merge of upstream `85940ad8`); nothing under `apps/` changed afterwards, only
docs and ops tooling. Docker, network off except where stated. The decision and
the upstream facts are in [K](K-upstream-synchronization-and-harbor-upgrade.md).

| Check | Result |
|---|---|
| Builds (shared, spaces-client, core) | exit 0 |
| Core suite | 125 files, **1358 / 1358** |
| Harbor typecheck / tests | exit 0 / 94 files, **1238 passed, 1 skipped** |
| `apps/x`, every workspace (shared, spaces-client, core, client, server, renderer, mobile) | 242 files, 2066 passed, **2 failed** (below) |
| `apps/x` typecheck (all packages) / lint | exit 0 / exit 0 |
| Process kill during Outlook initialization (real SIGKILL of the built `dist/`) | restarts with a usable cursor, `delta_init` cleared, mirror intact |
| Rollback matrix: candidate writes 10 states, the **unmodified previous base** reads them | 10 / 10 produce, 7 / 7 consume |
| Metrics (call counts, same harness on base and candidate) | unchanged: quota storm 1 model call, invalid schema 4 in 20 min, malformed output 2 wire attempts |
| Production tree = the three corrections merged onto the new base, each present once | identical |
| Custom footprint against the new base | 17 files, +1510 / −97 (1054 code-only); unchanged by the base move |

**The two failures are upstream's, not a regression.** `my-tasks-view.test.tsx` and
`task-card.test.tsx` hard-code a due date of `2026-12-10` and expect the text
"Due Dec 10"; from Dec 10 in the machine's time zone the UI says "Due today". With
`TZ=America/Los_Angeles` (still Dec 9 when run) both files pass, 20 / 20. The
renderer, mobile, spaces-client, shared and Harbor trees are byte-identical to
upstream (`git diff` against the base is empty), so these tests fail the same way
on any checkout on or after that date until upstream changes the fixture.
A helper bug of ours also surfaced: `scenario-i.sh` aborted at the (clean)
typecheck step because its output filter matched nothing and `grep` exited 1 under
`set -e`; typecheck and lint were then run directly, and the helper is fixed.

**Harbor migration, real PostgreSQL 18.7 in an internal Docker network (no
external access), synthetic data.** One scenario, code level then image level:
| Step | Result |
|---|---|
| The Harbor code under test builds a database (76 numbered migrations) and seeds spaces, members, an agent, threads, a reaction, a recurring calendar entry | ok |
| New code applies the ladder | exactly `078-space-agent-wake-ups`; every pre-existing table has an identical content digest; both wake-up tables empty |
| Applying again | no-op, ledger rows including `applied_at` unchanged |
| Constraints | cascade foreign key to `spaces`, unique (space, entry, scheduled_for), status check present |
| Wake-up store, 8 concurrent callers | one winner for a rule, one winner for a run |
| **Observation:** two pending runs of one entry, 8 concurrent claimers | **both claimed** (two `running` rows): the guard is not race-free; keep Harbor at one instance |
| Recurrence (daily across a DST change, weekly Mon/Wed, monthly day 31 skipping February, ended repeat, past one-off, all-day) | next starts as expected |
| Archived space and a space without an agent | not woken; woken again once unarchived |
| Failed run | back to pending from a later time, not taken early, attempts counted; a stale `running` run is ended as failed, not re-run |
| **Previous Harbor code on the migrated database** | starts although its ladder ends at 077, reads data the new code wrote, writes, and deletes a space that holds wake-up rows |
| Back to the new code | clean no-op |
| Fresh database vs upgraded database | identical columns, constraints, indexes |
| **Official images, unmodified `apps/harbor/Dockerfile`** (the previous image seeds, the new image migrates, the previous image runs again) | 22 / 22; the Team route is 200 on the new image and 404 on the previous one; `pg_dump --schema-only` of the fresh and the upgraded database identical |

Both Harbor images are **upstream-equivalent**: they come from the official
Dockerfile, which runs as root, boots development authentication unless
`HARBOR_MODE=deployment` is set, and floats on `node:22-slim`. They say nothing
about the deployment's own Harbor packaging, which has not been supplied. The
scheduled-agent behaviors not listed above (the 30-minute timeout, the 12-hour
catch-up window, retry accounting through a real model failure) are covered by
upstream's own suites (Harbor above) or were read, not run with a live model.

**Not run:** live providers, Graph, Codex, ACP or Claude Code authentication, a
mailbox, a real Huddle, a phone, the Electron or web client against these
servers, multi-instance Harbor, and loading the exported image on another Docker
engine. A newer-upstream rehearsal was deliberately not repeated (the base is
frozen).

# Integration candidate on upstream `893c923b` (2026-12-10)
Everything below ran in disposable containers, network off after dependencies were installed, on synthetic
data, with the same toolchain image as above. Nothing touched a production system, a real mailbox or a provider.
The candidate is `integration/rc-20261210-893c923b` ([K](K-upstream-synchronization-and-harbor-upgrade.md) §1). The sections
above this one describe earlier candidates and bases; their numbers are not updated.
**The image built from the final commit and its smoke result are not recorded here:** an image cannot record the
commit that contains this document, so they are reported with the branch.

## Summary
| Check | Result |
|---|---|
| Core gate (builds, vitest, typecheck, lint) | pass: 127 files, **1474 / 1474** tests |
| Same suites on the **unmodified** upstream commit (control) | pass: every workspace, no failure of any kind |
| Release gate negative controls | 101 / 101; 43 of 43 mutations of the gate scripts caught (`test-release-gate-mutants.sh`, reproducible, with a baseline requirement); a real container with an intentionally failing step fails the gate (log kept) |
| Process kill during delta initialization (scenario C) | pass: killed (137) after page 3, restart resumes at page 3, usable cursor |
| Rollback matrix (scenario G): state written by the candidate, read by an **unmodified** older build | pass 7 / 7 on `62a5f2cd` (the source of the earlier release image, v1.1.4) and 7 / 7 on `23968a38` |
| Metrics harness, candidate against the unmodified upstream commit | the defects are still there upstream, the corrections still remove them (below) |
| Retirement test: the corrections' tests on the unmodified upstream commit | 195 fail, 94 cannot load, 43 pass: nothing is superseded |
| Harbor compatibility, both directions, both older builds | forward (new core, older Harbor): one breaking contract, per-space search, 28 and 29 answers validated; reverse (older core, new Harbor): none on routes, one event variant ignored by older clients; K §5 |
| Smoke-harness regression tests, existing | 104 / 104 |
| Every suite of both workspaces on the candidate | pass after a test-only timeout fix (first run: one of our own timing-marginal tests failed and the gate said so) |

## Core gate
`ops/rowboat-fix/full-gate.sh` (fail-closed, see below): shared, spaces-client and core builds, `vitest run
--maxWorkers=6`, `typecheck:core`, lint: all exit 0, verdict `RELEASE GATE: PASS`. 127 test files (111 on the
unmodified upstream commit; +16 files of the corrections), 1474 tests (1163 on the unmodified commit), none
skipped. By area, from the per-file results:
| Area | Files | Tests |
|---|---:|---:|
| Outlook attachments | 1 | 103 |
| Outlook sync (delta, recovery, scale, mirror, classification recovery, base, calendar) | 7 | 64 |
| Gmail (rate limit, sync, classification recovery) | 3 | 51 |
| Email mirror and classification stamps | 2 | 15 |
| Background AI: retry, cooldown, deferral, classifier schema, structured output, Codex, headless | 9 | 145 |
| End-to-end reliability scenarios (synthetic mailbox, replays, restarts, quota) | 1 | 10 |
| All other core suites | 104 | 1086 |
The upstream `chatgpt-auth` sign-out tests, which timed out intermittently on the previous base, pass (the fix
`bb8696349` is in this base).

## Release gate correctness (the reported defect)
**Defect.** The gate runner printed each step's exit code but never returned it, and the wrapper reported the status of
a final `grep`, so a failing typecheck produced a successful gate (found on 2026-12-10 by reading the step lines).
**Correction** (`ops/rowboat-fix/gate-lib.sh`, `full-gate.sh`, `gate-steps.sh`, `release-gate.sh`; C). **Evidence**
(`test-release-gate.sh`, docker-free):
- 101 / 101 controls over the real scripts (66 at first; the review below added the rest): each mandatory step (three builds, vitest, typecheck, lint) failing alone fails
  the gate and the other five still report; a step that exits 3, is not found (127) or is killed (137) fails; a step that
  prints success but exits 1 fails; forged PASS lines, a runner that appends its own PASS line, an early `exit 0`, an
  empty steps file, a dead container (exit 125), a container that exits 0 without running anything, and a genuine PASS line
  followed by a failing container exit or a contradictory log all fail; the release gate's truth table (gate, image build,
  smoke) passes only when all three pass, a smoke step that cannot run because the image did not build counts as failed,
  and an end-to-end run with only `typecheck:core` failing fails the release gate. A control reproduces the defect with the
  legacy runner (exit 0 although lint exited 1).
- 43 mutations of the gate scripts, run by `test-release-gate-mutants.sh` in scratch copies (finish ignoring failures, a step
  not recording its status, zero steps passing, a masked exit code, a step with no command or a shell function accepted, the
  wrapper skipping its PASS, container-exit or contradiction checks or accepting a forged line or a constant nonce or a container
  that is not offline, a step run raw or softened with a flag, a step dropped, no `gate_finish`, a scenario step in a subshell,
  smoke, build or gate results ignored, a skipped smoke counted as a pass, an unknown commit accepted, a tested tree at another
  commit, an export that fails or is empty or not removed, an image revision not compared, a wrong base, tag, recipe or smoke profile): **all 41
  caught**. Seven survivors of the first version of the controls (found by the review) and three that hid behind a later check were
  each turned into a specific assertion.
- **A real container**, not the stand-in: a steps file with an intentionally failing step run through the real `run.sh`
  produced `### GATE FAIL`, `container-exit=1`, `RELEASE GATE: FAIL` and wrapper exit status 1; the same path with passing steps
  produced `RELEASE GATE: PASS` and exit status 0 (the wrapper's own output and statuses are kept in the evidence logs).
- **The overall gate tests the commit it builds** (added after two review rounds): `release-gate.sh` exports the commit itself
  (`git archive`, the bytes the image is built from) and tests that export, so no worktree state can influence what is tested. A first
  version checked that a worktree was clean and at the commit; the second review showed that check failing open (git's own exit status
  ignored, ignored files, `assume-unchanged` flags and a nested directory all passed), so it was replaced by the export. The gate also
  requires the built image's revision label to equal that commit before any smoke test runs on it.
- The gate then caught a real failure the old one would have missed: see "Every suite of both workspaces".

## Scenario C: real process kill
The built core was killed (SIGKILL, exit 137) after page 3 of delta initialization. The state held `enumerating`,
resume at page 3; the restart's first request was page 3, no earlier page was repeated, and the final state has a usable
cursor and no checkpoint.

## Scenario G: rollback matrix
The candidate produced the six fixture states of the matrix (interrupted initialization with a quota pause, completed
initialization, a pending conversation with new mail, a provider cooldown, a blocked inbox, recovered); an **unmodified**
older build opened a copy of each. `62a5f2cd` (the source of the earlier release image, v1.1.4): 7 / 7. `23968a38`: 7 / 7.
Readable, no crash, unknown fields preserved, a completed cursor continues incrementally, nothing requeued; the rows
of F §10 that need an operator action are unchanged. The persisted formats of the candidate are those of
`deployment/stable` (`email/store.ts` and every state writer are byte-identical to the accepted lineage; the attachment
correction adds files and mirror lines only, B §6), so rolling back to `deployment/stable` reads state it wrote itself,
and the attachment compatibility experiment of 2026-12-10 (G) covers the one addition.

## Metrics: the defects remain upstream
The same harness on both trees (invocation counts, mocked providers; `ops/rowboat-fix/scenarios/metrics/`):
| Scenario | Unmodified upstream `893c923b` | Candidate |
|---|---:|---:|
| Full sync passes, 10 cycles, unchanged mailbox | 10 | 1 |
| Mirror rewrites / `classified_at` changes | 45 / 45 | 0 / 0 |
| Note-creation turns | 50 | 5 |
| Model calls during ~50 min of quota exhaustion, 12 pending sources | 2400 | 1 |
| Model calls in the 5 minutes after a restart | 240 | 0 |
| Model calls in 20 min on a deterministic invalid schema | 960 | 4 |
| Wire attempts on HTTP 400 / 401 / 429-non-retryable | 2 / 2 / 2 | 1 / 1 / 1 |
| Wire attempts on 429 / 503 the SDK may retry | 6 / 6 | 3 / 3 |

## Retirement test
(E: a correction is superseded only when its tests pass on upstream code without it.) The 19 test files of the
corrections were copied into a clean checkout of `893c923b` and run: 332 tests. **195 fail; 94 cannot run because the
production module does not exist upstream** (`background_ai_backoff`, `ai-error`, `markdown_mirror`); **43 pass**, which
are assertions of behavior that must not change (one whole file, `codex.test.ts`, 11 tests; part of others). Nothing is
superseded.

## Every suite of both workspaces (scenario I)
Harbor (typecheck, `agent-runtime` 6 files / 224 tests, `server` 103 files / 1322 tests with 1 skipped) and
`apps/x` (shared, spaces-client, core, client, server, renderer, mobile; all-package typecheck; lint) through the
fail-closed wrapper.
- **Unmodified upstream commit (the control): pass**, all five steps: shared 23 files / 273 tests, spaces-client 11 / 98,
  core 111 / 1163, server 5 / 30, renderer 253 / 2173, mobile 4 / 73. **No pre-existing failure** exists at this
  commit; the two renderer tests that hard-coded a 2026-12-10 date on the previous base pass.
- **Candidate, first run: the gate failed**, correctly: one core test, `sync_outlook_scale.test.ts` "after the wait,
  exactly one fresh attempt is made", timed out at 5000 ms (the old runner would have reported the run as passed; the core-only gate
  had passed on the same tree, and had once failed on this same case under contention). It is a weakness of **our own
  test**, not of upstream: the case takes 4.7 s on an idle machine, and on one CPU 2.2 s to 7.2 s, where it failed in 3 of 4 runs. Two
  more cases of ours ran at 3.9 s and 2.6 s. **Fix (test-only):** an explicit 30 s limit in those three files. At **half a CPU**
  the unfixed file fails deterministically ("timed out in 5000ms", 5.8 s) and the fixed file passes **in 6.1 s**, longer than the old
  limit, which is the direct evidence that the limit is what changed the result. The published `fix/outlook-delta` carries the same
  marginal test and is unchanged.
- **Candidate, after the fix: pass**, all five steps, verdict `RELEASE GATE: PASS`: Harbor typecheck, Harbor `agent-runtime` 6 files /
  224 tests and `server` 103 files / 1322 tests (1 skipped, as on the control); shared 23 / 273, spaces-client 11 / 98, **core 127 /
  1474** (the control's 111 / 1163 plus the corrections' 16 files and 311 tests), server 5 / 30, renderer 253 / 2173, mobile 4 / 73;
  all-package typecheck and lint exit 0. (A first attempt of this re-run was killed by a restart of the machine and its Docker
  daemon, container exit 125 "unexpected EOF"; it is an interruption, not a result, and the run was repeated in full.)

## Harbor compatibility
Two independent methods, both directions, both older builds: K §5. Forward, 60 probe rows (56 GET routes and 4 extra checks): 28
answers validated on both Harbors against `62a5f2cd` and 29 against `85940ad8` (4 more were identical refusals, 19 rows could not be
seeded); the static diff finds one breaking route (2 properties) among 160 shared routes. Reverse: 31 and 32 answers validated, 0
breaking routes. The tools have their own controls: `test-harbor-compat.sh` 18 / 18 and `scenarios/test-contract-diff.mjs` 30 / 30
(13 mutations of the comparison caught by `test-contract-diff-mutants.sh`); a tree diffed against itself reports no difference over 174 routes (log kept); the
control run against the new Harbor validates every answer it can.

## Existing tooling regression tests
`test-smoke-harness.sh` (the smoke harness against stub images with wrong configurations as negative controls): 104 / 104,
shellcheck and the python3 heredoc case skipped (not installed).

## Independent review
A fresh reviewer, given the requirements and the evidence locations but not my conclusions, read the branch read-only and without
containers: provenance, the gate, the compatibility tools, the documents, public-repo hygiene.
- **No P0** on code, provenance, the gate or secrets. All 15 replayed commits carry the same diff as their published origin; the
  17-file, +1663 / −125 footprint recomputes; the 66 gate controls and 10 probe controls ran; no secret, hostname, address or private
  path was added.
- **P1, all resolved:** (1) the documents said the corrections add no persisted format, but they add one work-directory file, optional
  `sync_state.json` fields and a marker file, now disclosed (K §4, B §7); (2) the release gate did not tie the tested tree to the built
  commit: `release-gate.sh` now refuses any other tree and checks the image's revision label; (3) the Harbor conclusions: a release-blocker
  section was added (K §5.1), the reverse direction was run for both older cores, a second caller of the per-space search (the Huddle's
  `search_space`) and the fact that the Slack channels are not served by the headless server were corrected; (4) the compatibility
  tools had blind spots and overstated counts: the comparison was rebuilt and tested, the counts now say how many answers were
  validated (28 and 29, not 32 and 33); (5) statements about which release a deployment runs were neutralised.
- **P2, resolved:** `gate_step` with no command or a shell function; the unreproducible "20 of 20" claim (41, in the repository); the
  default recipe that could not pass; assertions on arguments, the offline flag and the nonce; the upgrade/rollback script's identical-image
  guard and what its "writes a note" means; stale counts and statements (five documents, `yauzl`, the RPC channel, the self-diff log).
- **Verification pass** (the same reviewer re-checked the fixes): the tree check of the first fix still failed open and could be
  bypassed (git's own exit status ignored; ignored files, `assume-unchanged` flags and a nested directory all passed), so the gate now
  tests an export of the commit; a few of my own statements about what a deployment runs remained and were neutralised; the persisted
  items were mis-described in one place (the attachment files and link lines are new against the previous candidate, and `blocked` lives
  inside `delta_init`); the mutation runner had no baseline and could report "all caught" for a broken harness (it now requires the
  controls to pass first and a control to fail for each mutant); `eval` and `source` evaded the shell-function guard; two counts were
  wrong; the default build did not pin its base image (it now requests a digest pin); the contract comparison lacked `multipleOf`,
  `uniqueItems`, object bounds and `propertyNames` (added; the protocol uses none of them). All resolved.
- **Left as carried, for the owner to decide:** two operations notes carried from the accepted smoke-harness branch (L, and F §0)
  state the image's version label (`npm_package_version=1.1.4`) and that telemetry is off in the deployment; they are already public
  on that branch, so they are unchanged here. Say if they should be removed from this branch.
- **Left as accepted:** the attachment correction processes inline-only messages and starts attachment downloading, and the classifier
  correction changes the prompt text for required-nullable fields: accepted scope of the earlier rounds, unchanged here.

## Not established / not executed
- **Live providers, Microsoft Graph, ACP, a deployed Harbor, mailboxes, Huddle audio**: not touched; every result above
  is a simulation or a mock. The prepared live diagnostics (H) were not run.
- **The source commit of the Harbor a deployment runs** is not known to this repository; K §5 covers `62a5f2cd` and `85940ad8` and
  makes confirming it a release blocker (K §5.1).
- **Harbor migrations 067 and 079-084** were read, not run on PostgreSQL (F §12).
- The Harbor probe has 60 rows (56 GET routes and 4 extra checks), of which 41 could be seeded; the static diff covers every shared route, within its limits (K §5).
