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
