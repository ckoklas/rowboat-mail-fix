# B. Correction inventory

Base: upstream `23968a3865204236284f2e504801ac096dfe8865`. Line counts are
measured `git diff --numstat` against the base; "code-only" excludes comment
and blank lines. Production code is reported separately from tests, docs and
tooling.

| Branch | Commit (candidate) | Prod files | New prod files | Prod lines | Code-only | Test files / lines |
|---|---|---:|---:|---:|---:|---:|
| `fix/email-mirror` | `fix(knowledge): preserve unchanged Gmail and Outlook email mirrors` | 4 | 1 | +51 / −12 | 26 | 3 / +289 |
| `fix/outlook-delta` | `fix(outlook): make delta initialization resumable and reliable` | 1 | 0 | +373 / −31 | 270 | 1 / +451 |
| `fix/ai-retry` | `fix(ai): bound background retries and respect provider cooldowns` | 7 | 2 | +585 / −7 | 422 | 6 / +694 |
| `deployment/stable` (all) | the three + 2 integration commits | 11 | 3 | +1009 / −50 | ~720 | 11 / +1702 |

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
  (gate + failure policy), `knowledge/classify_thread.ts` (gate),
  `email_labels.ts` / `email_importance_feedback.ts` (opt in).
- **State**: new file `knowledge_graph_backoff.json` (≤200 sources, ≤20
  cooldowns; own file so graph-state saves cannot clobber it).
- **Scope decisions**: Codex adapter and interactive chat untouched; Huddles and
  the chat permission classifier keep the old `generateObjectSafe` behavior
  (opt-in flag). The runtime's own SDK retries are unchanged, so one failing
  quota call still costs the SDK's 3 wire attempts, once per pause.
- **Not covered**: other background AI loops (agent notes, inline tasks, tag
  notes, event routing, curation) are not gated; the schema-rejection
  hypothesis is unresolved (see A).
- **Conflict risk**: medium (`build_graph.ts` call sites).

## 4. Integration commits (`deployment/stable` only)
1. Test fixture: the email-mirror Outlook test scripted the base's init
   (`$deltatoken=latest`); with the delta fix it must serve the new flow.
2. `reliability_integration.test.ts` and `ops/rowboat-fix/` tooling.
Neither contains production code.
