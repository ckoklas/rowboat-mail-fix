# G. Patch retirement

Retire a correction when **its tests pass on upstream code without its
production changes** (see [E](E-upstream-maintenance-runbook.md)). Until then
keep it. Each patch can be dropped independently; the integration fixture
commit is only needed while both `email-mirror` and `outlook-delta` are carried.

| Patch (commit title) | Retire when upstream… | Tests that must pass first | Notes |
|---|---|---|---|
| `fix(knowledge): preserve unchanged Gmail and Outlook email mirrors` | merges #1313 or #1509 (or equivalent) so unchanged mirrors are not rewritten for **both** providers | `email/markdown_mirror.test.ts`, `sync_outlook_mirror.test.ts`, `classification_stamp.test.ts` | If upstream only fixes Gmail (#1509), keep the Outlook call-site change |
| `fix(outlook): make delta initialization resumable and reliable` | follows `@odata.nextLink` to a terminal delta link, avoids `$deltatoken=latest`, and does not advance a cursor past unprocessed changes | `sync_outlook_delta.test.ts`, `sync_outlook_recovery.test.ts`, `sync_outlook_scale.test.ts`, `sync_outlook.test.ts` (PR #1156 cooldown) | Also covers cursor URL validation, atomic state writes, bounded retry of transient 5xx — upstream may fix only part; keep what is missing |
| `fix(ai): bound background retries and respect provider cooldowns` | stops the reinforced retry for provider errors, defers failing graph sources, and pauses on quota | `ai-error.test.ts`, `structured.test.ts`, `background_ai_backoff.test.ts`, `build_graph_backoff.test.ts`, `classify_thread_backoff.test.ts`, `classify_thread_backoff.test.ts`, `sync_outlook_classify_recovery.test.ts`, `sync_gmail_classify_recovery.test.ts`, `headless_backoff.test.ts`, `routing_backoff.test.ts`, `codex.test.ts` | Separable parts: Codex stream-failure status mapping; classifier gate; `generateObjectSafe` gating |
| `fix(ai): send the email classifier's summary/draftResponse as required nullable fields` | sends `summary`/`draftResponse` required-and-nullable (or otherwise strict-compatible) itself | `classify_thread_schema.test.ts`, `classify_thread_backoff.test.ts` | One production file; independent of the other `fix(ai)` commits |
| `fix(outlook): list attachments without selecting the file-only contentId property` | no longer selects `contentId` on the `/attachments` collection (or documents and uses the type-cast form) | `sync_outlook_attachments.test.ts` (its Graph emulator rejects the original query) | independent of the three patches above; the next two build on it |
| `fix(outlook): examine inline-only messages and keep an unembedded inline image as an attachment` | resolves `cid:` images of a message whose `hasAttachments` is `false` (for example by gating on the HTML reference, as Gmail's path already does) and lists an inline image unless it was actually embedded | `sync_outlook_attachments.test.ts` (inline-only, embedded-only and "no request" tests) | stacked on the listing fix and on the safeguards commit's lines. Revert newest first (see "Independently revertible" below): reverted alone at the branch tip it conflicts. After a newest-first revert the listing fix keeps working. No data migration |
| `fix(outlook): bound automatic attachment downloads` | the Outlook path has its own size limit, writes attachments atomically and refuses empty or undecodable content | `sync_outlook_attachments.test.ts` (resource safeguards, on-demand download) | reverts cleanly when it is the newest remaining commit of the stack; alone at the branch tip it conflicts with the later same-name and embedding commits (checked 2026-12-10). The limit (25 MiB) is an owner decision. Existing files are never touched; removal needs no data migration |
| `fix(outlook): give attachments that share a name on one message their own cached file` | names the files of same-named attachments of one message by attachment id (or otherwise guarantees one file per attachment) for Outlook | `sync_outlook_attachments.test.ts` ("attachments that share a name on one message") | reverts cleanly on its own (checked 2026-12-10, and the suite passes with it removed). Unique names keep their old paths; files saved under a suffixed name stay on disk, unreferenced. No data migration |
| `fix(outlook): embed inline images only up to 2 MiB` | bounds the size of an inline image it embeds in the cached HTML | `sync_outlook_attachments.test.ts` ("inline images above the embedding limit") | reverts cleanly on its own (checked 2026-12-10). The 2 MiB value is an owner decision. Snapshots already cached keep what they contain |
| `fix(outlook): refuse malformed base64 attachment content instead of saving a corrupted file` | validates attachment base64 before writing it (or otherwise cannot save damaged content as a file) | `sync_outlook_attachments.test.ts` ("malformed base64 content never becomes a file") | reverts cleanly on its own (checked 2026-12-10). Files already saved are untouched |
| `Revert "fix(outlook): rebuild snapshots cached while attachment listing failed"` | not a patch to retire: it undoes an earlier commit that bumped the **shared** `SNAPSHOT_PARSER_VERSION` | `sync_outlook_attachments.test.ts` (no-bump tests) | the bump must not be reintroduced for Outlook alone: Gmail reads the same constant |
| `test(integration): serve the resumable delta init …` | either of the two patches above is retired | `sync_outlook_mirror.test.ts` | Test fixture only |

After retiring a patch: remove its production changes **and** its test files,
rerun the full gate and scenarios, and note the upstream commit that supersedes
it in the release notes. `knowledge_graph_backoff.json` and the optional
`outlook_sync/sync_state.json` fields are inert once the code that writes them
is gone and can be left or deleted.

## Attachment patches: upstream compatibility record (2026-12-10)

| Question | Answer |
|---|---|
| Production files | `apps/x/packages/core/src/knowledge/sync_outlook.ts` only (+152 / −27 against the base; 87 / 25 code-only). `email/store.ts` and every Gmail file are untouched |
| Dependencies, schema, migrations, durable formats | none. No SQL, no Harbor, no turn schema, no authentication or provider routing, no configuration schema, no sync-state or cache format change |
| Persistent data the patch writes | files under `gmail_sync/attachments/` (already the directory Gmail uses; a same-named twin's file name carries a hash of its attachment id) and the existing Markdown mirror and snapshot cache entries, in the existing formats |
| Merge conflicts with upstream | upstream has not changed `sync_outlook.ts` since 2026-10-13. Open PR #1313 changes two places in it (the import list and one line of `processConversation`), which do not overlap these hunks. A future upstream fix of the same functions would conflict textually in `listAttachmentMetadata`, `saveAttachmentToDisk`, the attachment block of `parseConversationSnapshot` and `downloadAttachment` |
| Independently revertible | the safeguards commit reverts alone; the inline-only/embedded commit reverts after it (they touch the same lines), and the listing fix is the base of both; the same-name, 2 MiB embedding and base64 commits each revert **alone** at the branch tip (one at a time in scratch clones, 2026-12-10: clean, and the attachment suite passes on each result). The older commits (safeguards, inline-only/embedded, listing fix) revert alone only when nothing newer touches their lines: at the tip each conflicts. Reverting **newest first** (comment correction, base64, embedding limit, same-name, safeguards, inline-only/embedded, listing fix) applied cleanly at every step and ended with `sync_outlook.ts` byte-identical to the previous candidate's base `67c40b361` and `email/store.ts` unchanged; the whole branch is independent of the other three patches (it shares no file with them except `sync_outlook.ts`, where the hunks are in different functions) |
| Removal needs data migration | no. Files already saved stay as they are, and the unmodified code reads what the patch wrote. **Experiment (2026-12-10, simulated provider):** the patched code synchronized a nine-conversation account; the unmodified `deployment/stable` `sync_outlook.ts` then ran two replay cycles against the same work directory. Every snapshot cache entry was byte-identical afterwards (cache hits: no rebuild, no AI classification), the saved attachment files were kept, the cursor was unchanged, nothing was queued, and the on-demand download found a saved attachment. The one difference: that code cannot list attachments (the original defect), so on a replay it rewrote the Markdown mirror of the six conversations that have non-inline attachments **without their link lines** (and re-stamped `classified_at`); no file was deleted. An upstream build that lists attachments correctly would not do that, but this was not run |
| Upstream issue or PR | none for the attachment defect (searched 2026-12-10: the repository's PRs, issues, branches and the files' history; no match for `contentId`, `hasAttachments` or Outlook attachments). Related and unmerged: #1313 and #1509 (mirror rewrites; not attachments) |
| Retire when | upstream's `listAttachmentMetadata` no longer selects `contentId` on the collection, its snapshot parser examines messages that carry only inline images, and its download path bounds and atomically writes attachments, keeps same-named attachments in separate files, bounds what it embeds and validates base64, **and** `sync_outlook_attachments.test.ts` passes against upstream's code (each commit separately when only part is fixed) |
| Remaining uncertainty | the corrected query is verified against a simulation of the documented Graph behavior, not against the live service (the probe in [H](H-controlled-live-diagnostics.md) §3 is prepared, not run). Whether a *future* upstream build (with its own attachment fix) will be unaffected after this patch's files exist is expected (no format changed; the experiment above used the old code, not a fixed upstream) but cannot be shown until such a build exists |

## Path back to unmodified upstream (assessment 2026-12-10, base `893c923b`)
The goal is to carry nothing. Footprint is code-only production lines against the base; the four figures sum to the
measured +1138 / −108 ([B](B-correction-inventory.md) §7). Nothing is retired today: the metrics harness run on the
**unmodified** upstream commit still shows every defect (10 full-sync passes against 1, 45 mirror rewrites against 0,
2400 model calls during a quota pause against 1, 960 against 4 for an invalid schema, twice the wire attempts for
non-retryable errors; D).

| Correction | Footprint | Upstream status (2026-12-10) | What would let it go | Expected order |
|---|---:|---|---|---|
| Email mirror idempotency | 26 | #1313 (both providers) and #1509 (Gmail only, draft) open and unmerged; issue #1480 open | #1313 merged, or #1509 plus an Outlook equivalent; our `markdown_mirror.test.ts`, `sync_outlook_mirror.test.ts` and `classification_stamp.test.ts` pass on upstream alone | **first**, and the only one with visible upstream work; if only #1509 lands, keep the Outlook call site |
| Outlook attachment handling | 84 | nothing: no issue, PR or commit (searched) | upstream stops selecting `contentId` on the collection, examines inline-only messages, bounds and atomically writes attachments (the conditions in the compatibility record above) | when upstream's own attachment support is exercised; low churn in `sync_outlook.ts` (last upstream change 2026-10-13) |
| Outlook delta initialization and recovery | 394 | nothing | follows `@odata.nextLink` to a terminal delta link, avoids `$deltatoken=latest`, never advances a cursor past an unprocessed change | unlikely soon; the largest single correction to one file |
| Background AI retry, cooldown, deferral, nullable classifier schema | 634 | nothing; open #846 changes `classify_thread.ts` and would conflict | stops the reinforced retry for provider errors, defers failing graph sources, pauses on quota, sends `summary`/`draftResponse` as required-nullable | last; the widest footprint (15 files) and the one a future model or provider change tests hardest |

Files the corrections change, and when upstream last touched them: `sync_outlook.ts` 2026-10-13 (#1156),
`sync_gmail.ts` 2026-09-08, `email/store.ts` 2026-08-18, `classify_thread.ts` 2026-09-08, `build_graph.ts`
2026-07-31, `structured.ts` 2026-07-30. Low churn is why the replay on a clean upstream commit had no conflict;
it is not a guarantee about the next one.

**Release tooling is not an upstream-able patch** and is not part of the production image: `ops/rowboat-fix/`
(the fail-closed release gate, the production-compatible smoke harness, the Harbor compatibility tools,
the upgrade and rollback smoke) stays in this repository as long as a release is built here, and goes
with the last correction. Dropping any correction needs no data migration; the rollback matrix is in
[F](F-deployment-and-rollback-runbook.md) §10.
