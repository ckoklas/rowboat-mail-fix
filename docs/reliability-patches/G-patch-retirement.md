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
| `fix(outlook): list attachments without selecting the file-only contentId property` | no longer selects `contentId` on the `/attachments` collection (or documents and uses the type-cast form) | `sync_outlook_attachments.test.ts` (its Graph emulator rejects the original query) | independent of the three patches above |
| `fix(outlook): rebuild snapshots cached while attachment listing failed` | never retired: a parser version only moves forward | `sync_outlook_attachments.test.ts` (snapshot version tests) | revert only before the attachment fix is deployed |
| `test(integration): serve the resumable delta init …` | either of the two patches above is retired | `sync_outlook_mirror.test.ts` | Test fixture only |

After retiring a patch: remove its production changes **and** its test files,
rerun the full gate and scenarios, and note the upstream commit that supersedes
it in the release notes. `knowledge_graph_backoff.json` and the optional
`outlook_sync/sync_state.json` fields are inert once the code that writes them
is gone and can be left or deleted.
