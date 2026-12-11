# B. Correction inventory

Base of sections 1-6: upstream `85940ad884f708ceee724f11e596f57aa3af62de` (moved on 2026-12-09 from `23968a38`; no file the corrections change was touched, so every number below is identical against either base, see [K](K-upstream-synchronization-and-harbor-upgrade.md)). **Section 7 is the same set re-based onto upstream `893c923b472ac8a09338bdc954834c6327a64ebe` (2026-12-10)**, with its exact footprint; no file the corrections change was touched by upstream's 75 commits since either, so the per-correction numbers also hold there. Line counts are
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

## 6. `fix/outlook-attachment-metadata` (independent; starts from `deployment/stable` `67c40b36`, 2026-12-10)
- **Production**: one file, `sync_outlook.ts` (+153 / −28 against the base; 84 added and 25 removed code-only lines;
  by commit: listing fix +29/−7, inline and embedded +23/−16, size safeguards +46/−6, same-name attachments +43/−8,
  2 MiB embedding limit +12/−3, base64 validation +16/−5, a comment correction +4/−3; the counts overlap where a later
  commit rewrote an earlier line).
  `email/store.ts` is **not** touched (an earlier commit bumped the shared parser version; it was reverted, see
  below). No new production file, dependency, state field, schema or protected-path change. Tests: one new file,
  `sync_outlook_attachments.test.ts`. Tooling: `ops/rowboat-fix/diagnostics/graph-attachment-probe.mjs` with its
  offline test (prepared, not run: [H](H-controlled-live-diagnostics.md) §3).
- **Defect**: [A](A-root-cause-and-upstream-assessment.md) §5. `contentId` was selected on a collection of the
  base `attachment` type, which does not define it.
- **Graph query** (decided on the documentation; no live request was authorized):
  | Option | Verdict |
  |---|---|
  | Select `microsoft.graph.fileAttachment/contentId` in the list | **not used**: not documented for `/attachments`; only community reports, one unverified. The probe's request 3 can settle it. |
  | List base-type properties only; read `contentId` from the single-attachment response | **chosen**. Documented: the single GET returns `contentId` and `contentBytes` for a file attachment (`attachment-get`), and a base-property `$select` is shown on the single GET (`outlook-large-attachments`). Not documented: a `$select` on the *collection* beyond "OData query parameters are supported", and `@odata.nextLink` paging there. The probe's requests 2 and 4 settle both. |
  | Drop `$select`, or `$expand`, or fetch the MIME message | rejected: the list would return every `contentBytes`; `$expand=attachments($select=…)` is reported to ignore the select; MIME carries all bytes |
- **Behavior**: the list is `$select=id,name,contentType,size,isInline`. `contentId` is read only for an `isInline`
  image attachment (of 2 MiB or less by its listed size) of a message whose HTML body contains `src="cid:…"`, from the
  same single-attachment GET that returns the bytes: one request per such image. Ordinary attachments, the Markdown
  mirror links, and the "email body survives an attachment failure" behavior are unchanged; the on-demand download
  differs only as the safeguards below say (atomic write, nothing written for empty content).
- **Inline-only messages** (2026-12-10). Graph's `hasAttachments` does not count inline attachments, so a message
  whose only attachments are inline images reports `false`, and the snapshot parser, which gated on that flag,
  never looked at it: its `cid:` references stayed. The parser now also looks at a message whose HTML contains
  `src="cid:…"` (the same test that already decides whether to resolve inline images; Gmail uses it too). A
  message with neither signal still costs **no** attachment request, and a message whose `cid:` has no attachment on
  it costs one listing and no download. The mirror writer keeps its `hasAttachments` gate: it skips inline parts
  anyway. The cost of correctness: every message of a reply chain that carries an inline signature logo now costs
  one listing and one image download when its conversation is processed (this is what the Gmail path already does
  for every message). Residual gap, not detectable without a request per ordinary message: an `isInline`
  attachment that the HTML does not reference, on a message with `hasAttachments: false`.
- **Embedded means embedded** (2026-12-10). An inline image is left out of the attachment list only when it was
  actually baked into the HTML: its content id is referenced by the body **and** its bytes decode to something. An
  image whose download fails, whose bytes are missing, empty or malformed, or that is over the embedding limit
  (below) stays in the list and is available on demand; the body is untouched. Bytes already fetched for the
  embedding check are reused for saving the file, so one image costs one request, not two.
- **Safeguards for automatic downloads** (2026-12-10). Fixing the listing starts attachment downloading in
  production for the first time, so the background sync is bounded, with the smallest change that does it:
  | Concern | Reviewed | Now |
  |---|---|---|
  | Memory, large files, disk | a download holds the base64 JSON, its string and the decoded buffer together; Exchange Online lets an administrator raise a message to 150 MB (Gmail receives up to 50 MB; this constant does not apply to Gmail) | `AUTO_ATTACHMENT_MAX_BYTES` = 25 MiB: bigger attachments stay in the snapshot as metadata and are fetched on demand; the on-demand download is not limited. The listing's `size` avoids the request; the real decoded length is enforced too |
  | Reported sizes | Graph's `size` has been reported to differ from the real length | `size` is advisory (shown as reported, used only to skip a request); nothing is rejected for a mismatch; the decoded length decides |
  | Incomplete writes | every caller treats "the file exists" as "complete"; a full disk or a crash left a truncated file under the final name for good | write to a temporary name, then rename (the pattern of `writeEmailMarkdownIfChanged`); the temporary file is removed on failure |
  | Malformed bytes | `Buffer.from(text, 'base64')` never fails: it skips characters outside the alphabet and decodes a truncated tail, so damaged content was saved as a complete-looking file | `decodeAttachment` validates the text first (below); nothing is written for content that is missing, empty or malformed, and an inline image is not embedded from it |
  | Size of the HTTP response | the limit is applied to the **decoded** content and to Graph's listed `size`; the response is already a fully parsed JSON string by then | **documented, not changed**: see "What the limit does not bound" below |
  | Repeated failed downloads | bounded: a failing attachment costs one request per processing of its conversation in the mirror pass and one in the snapshot pass; an unchanged replay costs one (the snapshot is cached) | unchanged; no ledger |
  | Duplicate names | two attachments with one name on one message shared one file (the first one's bytes) | **fixed** for Outlook (below); Gmail keeps its own naming |
  | Cumulative disk use, cleanup, quotas | nothing evicts or limits the attachment folder (same as Gmail) | **reported, not built** (it would be a cache-management subsystem); existing files are never deleted |
- **Attachments that share a name** (2026-12-10). The disk name is `<hash of the message id>_<cleaned file name>`, so two
  attachments of one message with the same name resolved to one file: the first download won, every `existsSync` check
  then served its bytes for the other attachment, and the snapshot gave both the same `savedPath`. Now:
  - a name that is unique within its message is **exactly the old name**, so every existing path and every cached
    snapshot that refers to one stays valid;
  - every member of a group that shares a name gets `_<12 hex of sha1(attachment id)>` before its extension
    (`image.png` becomes `image_ab12cd34ef56.png`). None keeps the plain name: if one did, the result would depend on
    the order Graph lists the attachments in, and a reordering could serve one attachment the other's file;
  - groups are formed on the disk name (so names that clean to the same text, or whose first 100 characters agree,
    are caught) compared case-insensitively and NFC-normalised, so a case-insensitive filesystem (macOS, Windows)
    cannot merge `Report.pdf` and `report.PDF`;
  - the mirror, the snapshot and the on-demand by-name fallback all call the same function on the **whole listing**
    (including inline images), so whether an image was embedded cannot move another attachment's path;
  - the identifier is Graph's own attachment id: no new persistent field, schema or migration. Removing the commit
    returns to the old naming; files already saved under either scheme stay on disk and are simply not referenced.
  - An attachment id that appears twice in one listing (a repeated page) counts once: a unique name keeps its plain name.
  - Limits: the by-name fallback of an on-demand download (used when the stored attachment id is stale) finds a twin
    only if the listing still reports the id its path was built from; otherwise it answers "Attachment not found in
    message." and never serves another file. A file that an *earlier* build left under the shared plain name is never
    used for a twin (no earlier build wrote one: the listing failed in every earlier candidate, and this
    work had not been released before this change). The 12-hex suffix is a hash of a per-message id: a collision between two attachments of one
    message is possible in principle and negligible in practice, and so is an attachment whose own name is exactly
    another one's suffixed name (`x_<12 hex>.pdf`; its sender cannot know the Graph id the hash comes from). No code
    checks for either.
- **Embedding limit: 2 MiB** (2026-12-10). `INLINE_EMBED_MAX_BYTES` is separate from the 25 MiB download limit, which is
  unchanged. A data URL goes into the cached snapshot and travels with every render of the message, so embedding is
  checked on the listed size (no request for a larger image) and again on the decoded length (the listed size is
  advisory). An image above 2 MiB is not an error: it is not embedded, its `cid:` reference stays in the HTML, it stays
  in the attachment list with its name, type, size, message id and attachment id, it follows the ordinary download rules
  of a listed attachment (saved by the snapshot pass when it is 25 MiB or less: one request, made by the save pass, or by
  the embedding check when the listing under-reported its size, whose bytes the save pass then reuses; never fetched
  automatically above 25 MiB) and can be fetched on demand either way. The search path, which downloads
  nothing, does not fetch it at all. There is still no total per message: ten images of 2 MiB each can be embedded.
- **Base64 validation** (2026-12-10). `decodeAttachment` accepts standard base64, padded or not, with CR and LF ignored
  (MIME line breaks; a space or tab is not), and refuses anything else: a character outside `A–Z a–z 0–9 + /` (so the
  URL-safe alphabet, a data-URL prefix, an HTML error page, a space and a stray character), padding that does not
  complete the last group or is too long, and a one-character tail. The unused bits of the last character are not
  checked: they carry no data, so they cannot change the decoded bytes. During development the rules were fuzzed
  (600 000 inputs) against an independent hand-written decoder: no disagreement on acceptance or on the decoded bytes
  (the script is not kept in the repository; the committed tests pin each rule). What it cannot detect: damage that
  leaves valid base64, in particular truncation exactly at a group boundary; the listed `size` is the only other
  signal and it is advisory. It applies to the automatic save, the embedding check and the
  on-demand download (which now reports "Attachment had no usable data."). Gmail still decodes with `Buffer.from`.
- **What the limit does not bound** (2026-12-10). The 25 MiB automatic limit decides whether the sync *asks* for an
  attachment (on its listed size) and whether it *keeps* one (on its decoded length). It does **not** bound the HTTP
  response: `OutlookClientFactory.graphFetch` reads the whole body with `res.json()` before any code of this patch sees
  the content, so an attachment whose listed size is wrong, or one that is fetched on demand (which is not limited), is
  held in memory as base64 text (about 4/3 of its size), as the parsed string and as the decoded buffer at the same
  time. By estimate (not measured), a 150 MB attachment (the Exchange Online maximum) can need several hundred MB of heap.
  Bounding that needs a streaming download or a ranged request, which is a different architecture and is **not
  implemented**: the listed `size` is the practical guard and the 25 MiB limit is not a guarantee about memory.
- **Snapshot parser version: not bumped.** An earlier commit raised `SNAPSHOT_PARSER_VERSION` from 3 to 4 so that
  conversations cached while the listing failed would rebuild on their next visit; it was reverted by an ordinary
  commit. The constant is **shared with Gmail**, so the bump would have invalidated every cached snapshot of both
  providers and made each re-run the AI classification on its next visit, and any full Outlook resynchronization
  would have re-classified every unchanged conversation. It is not needed for correctness: new and changed
  conversations are right from the first run.
- **Messages already synced without attachments** (nothing is forced; nothing is reset): the cached snapshot of
  a conversation is reused while Graph reports no change to it (same `lastModifiedDateTime` of every message, same
  parser version). When Graph reports a change (a new reply, or a read, flag or move change, which moves
  `lastModifiedDateTime`), the conversation is rebuilt on its next delta: its snapshot gains attachments and inline
  images, its mirror gains the links (the mirror writer has no cache: it also repairs on any replay of the
  conversation), and it is classified once, as any changed conversation is. Search does not repair them: it serves
  the cached inbox snapshot. Old conversations nobody touches stay without attachments in the snapshot until they
  change; the attachment remains in Outlook itself. A bounded, resumable backfill (re-queueing affected conversations
  through the existing `pending_conversations` store: persisted, 5 attempts, 10 per cycle, no cursor change) is
  possible but is **not implemented**: it would be an owner decision, bounded by the number of mirrored
  conversations (one listing, one download per non-inline attachment and one classification each).
- **Known limits, all pre-existing and not changed here** (each was probed against the code during review):
  - A listing that fails transiently (429, 5xx) is swallowed and the snapshot is cached without attachments as if
    fresh; the mirror heals at the next visit of the conversation, the snapshot at its next change.
  - Item and reference attachments are listed in the snapshot with a path that is never written (they have no
    bytes), and each pass spends one request per such attachment on a download that returns nothing.
  - An attachment with a zero-length body is retried on each processing (there is nothing to save, so nothing to
    find on disk).
  - Gmail's naming is unchanged: two same-named attachments of one Gmail message still share one file.
  - Content-id matching is an unanchored `cid:<id>` substring test (also in the Gmail path): if one content id is a
    prefix of another and the HTML refers only to the longer one, both images count as embedded and the shorter
    one's bytes corrupt the longer reference. Outlook content ids carry a long unique suffix, so this is unlikely.
  - Inline images are embedded up to 2 MiB each with no total per message. Gmail's own embedding has no size limit of
    its own.
  - A process kill between writing the temporary file and renaming it leaves `<name>.<pid>.tmp` in the attachment
    folder; nothing sweeps it (it is not read by anything). The Gmail path still writes in place into the same folder.
  - The search path (`searchThreads`) parses every conversation it has no cached snapshot for, without saving
    attachments: each message with a `cid:` reference costs one listing and one download per inline image there too, and the
    bytes are not kept.
- **What deploying this activates**: attachment downloading has never run in any earlier candidate, because every listing
  returned 400. After it, each message with a real attachment (and each inline image that a message refers to) is
  fetched when its conversation is processed: files up to 25 MiB are saved into `gmail_sync/attachments/` and the
  non-inline ones are listed in the Markdown mirror (inline images above 2 MiB are saved there too instead of being
  embedded, but only the snapshot lists them: the mirror skips inline parts); the knowledge graph then sees the new mirror lines. Disk use grows with attachment
  volume and is not evicted.
- **Not changed**: no document extraction from attachments (the knowledge graph still reads the Markdown mirror
  only); the delta cursor; the classifier; Gmail.
- **Conflict risk**: low to moderate. Upstream has not touched `sync_outlook.ts` since 2026-10-13; the open PR #1313
  edits `sync_outlook.ts` too (the mirror and classification-stamp call sites). The hunks here are in
  `listAttachmentMetadata`/`saveAttachmentToDisk`/`decodeAttachment`, `parseConversationSnapshot` (the attachment block)
  and `downloadAttachment`; PR #1313's two hunks in that file are the import list and one line of `processConversation`
  (checked 2026-12-10), so they do not overlap. Retirement and revert: [G](G-patch-retirement.md).

## 7. The integration candidate on upstream `893c923b` (2026-12-10)
Branch `integration/rc-20261210-893c923b`: the upstream commit, then these corrections
replayed unchanged with `git cherry-pick -x` (the origin is the commit on the published branch;
no commit was edited or conflicted), then integration tests, tooling and documents.

| Correction | Origin commits (published branch) |
|---|---|
| Email mirror idempotency | `ec36c45a2` (`fix/email-mirror`) |
| Outlook delta synchronization and recovery | `e7cf3d791`, `937e764d4` (keep failed conversations recoverable), `ab47d1dc0` (service recovery in every cycle) (`fix/outlook-delta`) |
| Background AI retry, cooldown, deferral | `554a94b94`, `07ed96772` (defer classification during a pause), `37ff16432` (deferred Gmail threads) (`fix/ai-retry`) |
| Required-nullable classifier schema | `a02290005` (`fix/ai-retry`) |
| Outlook attachments | `7b507d774`, `9447ba6b7`, `2308d05db`, `87001c0e2`, `36bd5f99b`, `8e0b21900`, `62c1defe0` (`fix/outlook-attachment-metadata`; the bump `da1da6b24` and its revert `9a4c018c2` cancel and are not replayed) |
| Integration test fixtures and end-to-end scenarios | carried from the same lineage: the Outlook mirror fixture serves the resumable delta init, the classify mocks export the helpers the AI-retry correction adds, `reliability_integration.test.ts` |
| Release tooling | `ops/rowboat-fix/` from `fix/production-smoke-harness`, plus this branch's fail-closed gate and the Harbor compatibility tools |

**Retired: none.** Upstream has not implemented any of them ([K](K-upstream-synchronization-and-harbor-upgrade.md) §3).
**Conflicting: none** with the 75 upstream commits (zero file overlap); open upstream work that would
conflict later is listed in K §3.

**Exact production-code footprint against the upstream base** (not tests, docs or tooling; measured
with `git diff` against `893c923b`; "code-only" excludes comment and blank lines):

| File | Status | Lines | Code-only |
|---|---|---:|---:|
| `core/src/knowledge/sync_outlook.ts` | M | +727 / −86 | +492 / −74 |
| `core/src/knowledge/background_ai_backoff.ts` | new | +340 | +229 |
| `core/src/models/ai-error.ts` | new | +181 | +141 |
| `core/src/knowledge/build_graph.ts` | M | +101 / −4 | +78 / −3 |
| `core/src/knowledge/classify_thread.ts` | M | +94 / −8 | +56 / −8 |
| `core/src/runtime/assembly/headless-app.ts` | M | +79 / −5 | +54 / −3 |
| `core/src/knowledge/email/markdown_mirror.ts` | new | +46 | +21 |
| `core/src/knowledge/sync_gmail.ts` | M | +31 / −7 | +22 / −7 |
| `core/src/models/structured.ts` | M | +16 / −2 | +5 / −2 |
| `core/src/events/routing.ts` | M | +13 | +9 |
| `core/src/background-tasks/runner.ts` | M | +12 / −1 | +11 / −1 |
| `core/src/knowledge/live-note/runner.ts` | M | +12 / −1 | +11 / −1 |
| `core/src/pre_built/runner.ts` | M | +6 | +5 |
| `core/src/knowledge/inline_tasks.ts` | M | +2 / −1 | +1 / −1 |
| `core/src/knowledge/email/store.ts` | M | +1 / −10 | +1 / −8 |
| `core/src/knowledge/email_importance_feedback.ts`, `email_labels.ts` | M | +1 / −0 each | +1 each |
| **Total** | 17 files (3 new, 14 modified) | **+1663 / −125** | **+1138 / −108** |

(all under `apps/x/packages/core/src/`). **No** dependency manifest, lockfile, `tsconfig`, Dockerfile,
configuration schema, SQL or migration, or Harbor file is changed; the 36 production and test paths are the only ones the
corrections touch. The corrections do persist four additive, optional things (a work-directory file, optional fields of
`outlook_sync/sync_state.json`, an operator marker file and the attachment files and mirror lines): they are disclosed in
[K](K-upstream-synchronization-and-harbor-upgrade.md) §4: the first three are unchanged from the previous candidate, the attachment
files and link lines are new against it, and all are covered by the rollback matrix. The footprint outside production: 19 test files
(16 new, 3 modified), 37 files of tooling under `ops/rowboat-fix/` and 13 documents under
`docs/reliability-patches/`; none of them is in the image.
