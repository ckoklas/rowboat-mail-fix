# A. Root cause and upstream assessment

Base for all analysis: upstream `23968a3865204236284f2e504801ac096dfe8865`
(`rowboatlabs/rowboat` main, 2026-12-09). Line references are to that commit.
"Confirmed" means demonstrated by code reading **and** a test that fails on the
base; "suspected" means consistent with the evidence but not established.

## Confirmed defects

### 1. Unchanged email mirrors are rewritten and re-stamped every cycle
- `sync_outlook.ts` `processConversation` and `sync_gmail.ts` `processThread`
  call `fs.writeFileSync(mirror, body)` unconditionally. The body carries no
  frontmatter, so the next step, `stampClassificationFrontmatter`
  (`email/store.ts`), finds no stamp and writes a fresh `classified_at`.
- `graph_state.ts` `hasFileChanged` compares mtime, then a SHA-256 of the whole
  file. A new `classified_at` changes both, so an unchanged email is queued for
  `note_creation` again.
- Reproduction: `sync_outlook_mirror.test.ts` (fails on the base: mirror bytes
  change on every unchanged cycle).
- Upstream: issue #1480 (Gmail) and #1239 (Outlook) are open; PR #1509 (Gmail
  only) and PR #1313 (Gmail + Outlook) are open and unmerged. This work adapts
  both.

### 2. Outlook delta initialization never yields a usable cursor
- `fetchLatestDeltaLink` requested `/me/mailFolders/inbox/messages/delta
  ?$deltatoken=latest` and kept only `@odata.deltaLink` of the first response.
- Microsoft Graph documents `$deltatoken=latest` for Entra directory resources
  and (as `token=latest`) OneDrive/SharePoint — **not** Outlook messages
  (delta-query-overview). Message delta is per folder, must be walked through
  `@odata.nextLink` to a terminal `@odata.deltaLink`, and a `$filter` on it is
  capped at 5,000 messages (message-delta, delta-query-messages).
- `@odata.nextLink` was never followed; an undefined cursor was persisted and
  the run was reported complete; the next cycle saw no cursor and started
  another full sync.
- The production counters in the incident (16 full syncs started and
  completed, 16 "missing delta link", 0 "acquisition failed") fit this: the
  request succeeded and returned no `@odata.deltaLink`. **The actual Graph
  response was never captured**, so this is consistent-with, not proven.
- Reproduction: `sync_outlook_delta.test.ts` (18 of 21 fail on the base).

### 3. Retry amplification in background AI
- `generateObjectSafe(retry: true)` (used by the email classifier) retried
  *any* error with a reinforced JSON instruction, including provider HTTP
  400/401/429 — and each call carries the AI SDK's own retries (up to 6 wire
  attempts per classification).
- `build_graph.ts` left a failed source eligible and continued to the next
  source; the 15 s loop re-attempted every pending source every cycle.
- The agent runtime flattens provider errors into text
  (`[status 429 — {body}]`, agent-runtime `errorMessage`), so a background
  caller cannot see a structured status.
- `codex.ts` `aggregateSseResponse` turned every in-stream failure into HTTP
  502, which the AI SDK retries.

### 4. Hazards found while fixing (all in `sync_outlook.ts`)
- `graphFetch` attaches the bearer token to any `https://` URL, and cursor
  URLs came straight from Graph responses or the state file.
- State was written non-atomically; a truncated file reads as "fresh state".
- A 5xx on one conversation fetch was skipped permanently while the cursor
  advanced past it.
- The delta page loop had no guard against a repeated `@odata.nextLink`.

### 5. Outlook attachments are never listed: HTTP 400 on `contentId` (2026-12-10)
- `sync_outlook.ts` `listAttachmentMetadata` requested
  `/me/messages/{id}/attachments?$select=id,name,contentType,size,isInline,contentId`.
  `contentId` is a property of the derived `fileAttachment` type, not of
  `microsoft.graph.attachment` (resource docs for both), so Graph answers
  `400 Parsing OData Select and Expand failed: Could not find a property named
  'contentId' on type 'microsoft.graph.attachment'` for a message with
  attachments. The error was reported from the production logs.
- Effect: the mirror writer, the snapshot builder and on-demand download all
  catch the failure, so no email body was lost, but no attachment was saved or
  linked from the mirror, no inline image was inlined (in a message that also has
  a real attachment), and the snapshot was cached without its attachments (and
  looked fresh to the parser-version check). Two further limits became visible
  once the listing was fixed, and are corrected on the same branch
  ([B](B-correction-inventory.md) §6): an inline-only message (Graph's
  `hasAttachments` is `false` for it) was never examined, and an inline image
  whose download failed was left out of the attachment list as if it had been
  embedded. Because the fix starts attachment downloading for the first time,
  the background download is also bounded (size limit, atomic write). Three
  further defects of the same code were corrected afterwards (2026-12-10, each
  its own commit): two attachments of one message with the same file name shared
  one cached file, so one was served the other's bytes; an inline image was
  embedded in the cached HTML as a data URL up to the 25 MiB download limit
  (about 33 MB of JSON per image; the limit is now 2 MiB); and
  `Buffer.from(text, 'base64')`, which never fails, saved damaged content (a
  stray character, a truncated tail, an error page) as a complete-looking file.
- No test reached it: every existing Outlook fixture sets `hasAttachments: false`.
- Reproduction: `sync_outlook_attachments.test.ts` (103 tests). Its synthetic
  mailbox sits at the HTTP boundary, so the real Graph client, sync, mirror,
  snapshot and download code run, and its Graph emulator applies the documented
  base-type rule: 92 of the 103 fail on the unfixed code (the eleven that pass assert behavior that must not
  change, for example that an ordinary message costs no attachment request, that a failed listing does not cost the
  conversation, that a file already on disk under its old name is reused, and that a replay rewrites nothing). The correction and its Graph-query decision are in
  [B](B-correction-inventory.md) §6.
- Upstream: no fix, issue or PR (see the table below).

## Suspected / unresolved
- **Provider schema rejection (HTTP 400 / "invalid schema").** The AI SDK sends
  the classifier schema as `text.format = {type:"json_schema", strict:true}`
  with `summary`/`draftResponse` in `properties` but not in `required`
  (pinned by a diagnostic test in `codex.test.ts`). OpenAI's strict structured
  outputs require every property in `required`, so a deterministic 400 is
  plausible. **Not established for the Codex backend**: no live call was
  authorized, so it is not known that this caused the observed errors. The
  classifier now declares both fields required-and-nullable (own commit on
  `fix/ai-retry`, see [B](B-correction-inventory.md) §3), which removes the
  mismatch with that documented rule; the Codex adapter is untouched. Whether
  this resolves the production 400s is **unverified**; the live check is
  [H](H-controlled-live-diagnostics.md) §2.
- The failures reported for a second Codex model id (502 turns) have no
  established cause; the id may be unavailable, but the counters do not show it.
- Partial execution: a `note_creation` turn that fails after writing notes is
  re-run later (at-least-once). A targeted reproduction was not built; the
  corrections remove the main source of repeated attempts but do not make note
  creation transactional.
- Incident counters overlap and use different bases; no failure rate or token
  saving is derived from them.

## Upstream status (checked 2026-12-09)
| Item | State |
|---|---|
| #1480, #1239 (issues) | open, no maintainer comment |
| #1509, #1313 (mirror PRs) | open, unmerged |
| #1156 (Graph throttling) | merged — preserved unchanged |
| Outlook delta initialization | no upstream fix or PR found |
| AI retry bounding / provider cooldown | no upstream fix or PR found |
| main since the base | one commit (`2828c931`, Spaces UI); touches none of the patched files |
| Outlook attachment `contentId` select | no upstream fix, issue or PR found; upstream `main` equals the frozen base `85940ad8…`, and no upstream branch differs (checked 2026-12-10) |

## Not changed (by design)
The shared agent runtime (Harbor package), model selection, interactive chat,
the PR #1156 cooldown, calendar sync, note format, the graph hashing algorithm,
and `curateNotes` (daily, at most 8 notes per run).
