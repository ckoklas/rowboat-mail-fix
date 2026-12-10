# B. Correction inventory

Base: upstream `85940ad884f708ceee724f11e596f57aa3af62de` (moved on 2026-12-09 from `23968a38`; no file the corrections change was touched, so every number below is identical against either base, see [K](K-upstream-synchronization-and-harbor-upgrade.md)). Line counts are
measured `git diff --numstat` against the base; "code-only" excludes comment
and blank lines. Production code is reported separately from tests, docs and
tooling.

| Branch | Commits | Prod files | New prod files | Prod lines | Code-only | Test files / lines |
|---|---|---:|---:|---:|---:|---:|
| `fix/email-mirror` | 1 | 4 | 1 | +51 / −12 | 26 | 3 / +289 |
| `fix/outlook-delta` | 3 | 1 | 0 | +558 / −56 | 394 | 3 / +1015 |
| `fix/ai-retry` | 4 | 15 | 2 | +901 / −29 | 634 | 11 / +1544 |
| `deployment/stable` (all) | 8 fix commits + integration | 17 | 3 | +1510 / −97 | 1054 | 18 / +3227 |

**Latest correctness round** (the three P1 fixes plus the fixes from their
independent review, added as new commits on the published branches): 3
production files, **+237 / −65** lines (163 code-only), +706 test lines —
`sync_outlook.ts` (+161/−57), `classify_thread.ts` (+47/−2), `sync_gmail.ts`
(+29/−6). No new production files, dependencies or protected-path changes.

**Schema and production-image round** (the latest): the classifier's
`summary`/`draftResponse` required-nullable correction is **1 production file**,
`classify_thread.ts` **+17 / −6** (8 code-only added lines), plus +226 test lines in
one new file; no new production file, dependency or protected-path change.
`ops/rowboat-fix/` gained `Dockerfile.headless-bookworm` and edits to
`build-rc.sh` and `rc-smoke.sh` (tooling, not production code).

History of the production footprint: first candidate +1009 / −50; after the
second review and the hardening round +1291 / −61. The growth (+282 lines) is
new required behavior and review fixes, not rework: cooldown in-memory
fallback and persistence reporting; the background-runner gate with its
opt-out; quiet-deferral handling in four runners and curation; event-routing
gate; Outlook per-cycle budget, hard-limit blocked state, degraded refresh.
Roughly 60% of the added lines are in `fix/ai-retry`.

No new dependencies, no lockfile or `package.json` change, nothing under
`apps/harbor`, authentication, MCP, Spaces, Huddles or mobile, no SQL, no change
to the knowledge-note format or graph hashing.

## 1. `fix/email-mirror`
- **Production**: `email/markdown_mirror.ts` (new: `writeEmailMarkdownIfChanged`,
  `stripLeadingFrontmatter` moved from `store.ts`), call sites in
  `sync_gmail.ts` and `sync_outlook.ts`.
- **Behavior**: unchanged body → file, mtime and `classified_at` untouched; a
  changed body is written bare (graph builder holds it until re-stamped); only
  ENOENT tolerated on the pre-read; write is write-then-rename.
- **Tests**: helper unit tests; Outlook `performSync` integration over a faked
  Graph (read/unread flip, genuine reply, repeated replays); Gmail-path cycle
  test over the real stamp and graph state. Gmail `processThread` is not
  exported, so Gmail is covered through the helper + stamp path, not end to end.
- **State**: none. **Conflict risk**: low (call-site lines).
- Attribution: adapted from upstream #1509 (NginxL) and #1313.

## 2. `fix/outlook-delta`
- **Production**: `sync_outlook.ts` only.
- **Behavior**: see commit message. Key design points — cursor captured before
  the bounded backfill and promoted after it; `$select=id,conversationId,isDraft`
  so incremental rounds carry what `deltaSync` needs (found by review; id-only
  items are also resolved defensively); resumable `delta_init` checkpoint;
  cursor URL validation; page cap and repeated-link guard; atomic state writes;
  bounded backoff; bounded `pending_conversations` retry for transient 5xx.
- **State** (all optional, ignored by older builds): `delta_init`,
  `pending_conversations` in `outlook_sync/sync_state.json`.
- **Known trade-offs**: initialization walks the whole inbox once at 100 ids per
  page before any mail is mirrored (≈1,000 requests for 100k messages); a
  `$filter` was rejected because filtered delta is capped at 5,000 messages and
  narrows ongoing sync. Inboxes beyond 10,000 pages (1M messages) never
  initialize. Retried conversations skip new-mail notifications.
- **Conflict risk**: highest of the three (large edit in one file, upstream
  edits it often).

## 3. `fix/ai-retry`
- **Production**: `models/ai-error.ts` (new), `knowledge/background_ai_backoff.ts`
  (new), `models/structured.ts` (opt-in `boundedRetry`), `knowledge/build_graph.ts`
  (gate + failure policy), `knowledge/classify_thread.ts` (gate; `summary` and
  `draftResponse` required-and-nullable, its own commit),
  `email_labels.ts` / `email_importance_feedback.ts` (opt in).
- **State**: new file `knowledge_graph_backoff.json` (≤200 sources, ≤20
  cooldowns; own file so graph-state saves cannot clobber it).
- **Scope decisions**: Codex adapter and interactive chat untouched; Huddles and
  the chat permission classifier keep the old `generateObjectSafe` behavior
  (opt-in flag). The runtime's own SDK retries are unchanged, so one failing
  quota call still costs the SDK's 3 wire attempts, once per pause.
- **Not covered**: other background AI loops (agent notes, inline tasks, tag
  notes, event routing, curation) are not gated; whether the required-nullable
  classifier schema resolves the observed HTTP 400s is unverified (see A).
- **Conflict risk**: medium (`build_graph.ts` call sites).

## 4. Integration commits (`deployment/stable` only)
1. Test fixture: the email-mirror Outlook test scripted the base's init
   (`$deltatoken=latest`); with the delta fix it must serve the new flow.
2. `reliability_integration.test.ts` and `ops/rowboat-fix/` tooling.
Neither contains production code.

## 5. Maintainability audit of the production code (final hardening)

Method: read every added construct; for each ask (a) which failure it prevents,
(b) whether an upstream abstraction already does it, (c) what is lost if
removed. Reductions were made only where nothing was lost.

**Done:** the gate and success bookkeeping were narrowed to the provider-wide
key after review (a request-shape pause from one use case no longer stops
others); one shared 1–15 minute backoff ladder in `sync_outlook.ts` (was two
copies with duplicated constants); the headless-runner observer split into two
small functions; `ConversationTransientError`/`DeltaCursorError` kept as the
only two new error types.

**Reused upstream abstractions:** `parseRetryAfter` (`retry-after.ts`), the
`GraphError` type, the PR #1156 cooldown (untouched), `graphFetch`,
`serviceLogger`, `emailMarkdownPath`, the existing frontmatter stripper
(moved, not duplicated), `WorkDir`. Nothing upstream persists cooldowns or
classifies provider errors, so those are new by necessity.

| Component | Lines (approx.) | Prevents | If removed | Verdict |
|---|---:|---|---|---|
| `sync_outlook`: walk + capture + promote + checkpoint | ~140 | the repeated full sync (the incident); crash recovery; cursor-before-backfill gap | defect returns | keep |
| `sync_outlook`: cursor URL validation, repeated-link guard | ~25 | bearer token sent to a foreign host; infinite loop | security + hang | keep |
| `sync_outlook`: `pending_conversations` retry list | ~80 | cursor advancing past a transient 5xx (invariant) | silent loss of a change | keep; **largest optional-looking piece**, mandated by "never advance past unprocessed changes" |
| `sync_outlook`: id-only resolution | ~18 | silent skip if a cursor carries fewer fields | loss on foreign cursors | keep (review P0 defence in depth) |
| `sync_outlook`: budget + blocked + degraded refresh | ~70 | unbounded per-cycle work; endless loop on huge inboxes | both return | keep (new requirement) |
| `sync_outlook`: atomic state, init backoff | ~35 | torn state file; request storm on repeated failure | both | keep |
| `ai-error.ts` | ~180 | text-only/blanket retry; needs structured + flattened-text parsing | no classification | keep; could shrink ~30 lines by dropping duck-typed status fields if only `APICallError` + the flattened text are ever seen |
| `background_ai_backoff.ts` | ~330 | storm after quota/400; restart storm | storm | keep; per-source deferral (~60) is what keeps one bad file from pausing a whole model for up to a day |
| in-memory fallback | ~45 | unwritable work dir silently disabling the pause | storm in that case | keep (new requirement) |
| `build_graph.ts` gate + policy | ~100 | the incident loop | storm | keep |
| `headless-app.ts` gate (+ `events/routing.ts`) | ~70 | every other unattended agent re-hitting a throttled provider | storm via other loops | keep; each is a handful of lines at an existing choke point |
| `classify_thread.ts` gate | ~30 | per-thread failing calls during a sync | storm via classifier | optional: removing it leaves classifier calls (bounded by new mail volume) unprotected |
| `structured.ts` `boundedRetry` | ~16 | doubled wire attempts on provider rejections | 2×–6× attempts | keep |

Complexity retained deliberately: persisted state with crash-safe writes, the
checkpoint/promote split, and the two backoff stores. Each exists because the
failure it prevents was observed or is a stated invariant; none duplicates an
upstream mechanism. What an owner could drop at a known cost is listed in the
"optional" rows above and in [G](G-patch-retirement.md).
