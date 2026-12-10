# I. Background AI request coverage

Question: which unattended services can independently keep sending requests to
a throttled AI provider, and which now honor the shared pause
(`knowledge/background_ai_backoff.ts`)? Interactive requests are never gated.

Mechanism: one persisted, bounded pause per provider (quota, throttling, auth,
transient) and per request shape (unavailable model, repeated deterministic
rejection). Entry points that apply it: `runWhenPossible` / `startWhenPossible`
(the documented entry points for background agent runs), the graph builder,
the email classifier, and event routing.

| Service | Trigger | Path | Protected? | Notes / rationale |
|---|---|---|---|---|
| Knowledge extraction (note creation) | 15 s loop | `runWhenPossible` + graph policy | **Yes** | first failure stops the queue; per-source deferral |
| Voice-memo extraction | same loop | same | **Yes** | |
| Note curation | daily, ≤8 notes | `runWhenPossible` | **Yes** (provider pause) | does not stamp its daily timestamp while paused, so a pause cannot skip the whole day |
| Email classification (incl. the Outlook and Gmail sweeps) | every new/changed thread, sweep ≤15/tick | classifier gate | **Yes** | own request-shape scope; fails open as before. A pause is reported as a deferral: the sweeps fetch nothing, call nothing and never add the thread to their skip set, so deferred threads are classified by the first sweep after the pause ends (no restart) |
| Email label / importance-rule extraction | on demand within sync | `generateObjectSafe` | Partial | opts in to bounded retry; no pause gate (low volume) |
| Note tagging | interval | `runWhenPossible` | **Yes** | provider pause only when the provider is named (it is) |
| Agent notes | interval | `runWhenPossible` | **Yes** | |
| Inline tasks | interval | `runWhenPossible` | **Yes** | |
| Pre-built scheduled jobs | schedule | `runWhenPossible` | **Yes** | a pause is a deferral, not a failed run: the job stays due |
| Live notes (scheduled/event) | schedule + events | `startWhenPossible` | **Yes** | a note that pins only a model id means the app-default provider, resolved the same way the runner does; manual "run now" is ungated (user-initiated) |
| Background tasks (scheduled/event) | schedule + events | `startWhenPossible` | **Yes** | same provider resolution; manual trigger ungated; a pause returns quietly (no failed-run analytics) |
| Event routing (live notes, background tasks) | per event × consumer × 20 targets | `routeBatch` | **Yes** | highest burst risk after the graph; stops after the first provider-wide failure; while paused it raises an error the event processor records on the event (the processor never retried failed events, before or after) |
| Scheduled agents (`agent-schedule`) | schedule | `startWhenPossible` | **No** (not covered) | they use each agent's own configured model and do not name a provider; guessing could pause the wrong one. Follow-up: have the runner resolve and pass the provider |
| Meeting prep brief | 15 min tick, once per meeting | direct `generateText` | No | a failure is swallowed and the note is still written once; bounded by meetings, not by cycles |
| Meeting summary | once at meeting end | direct | No | event-driven, one call per meeting |
| Chat title generation | per new chat | direct | No | interactive |
| Chat permission classifier, deck review, dictation formatting, image/parsing tools | user action | direct | No | interactive; deliberately unchanged |
| User-typed `@rowboat` instruction in a note | user action | `runWhenPossible(…, {backoff:false})` | **Opted out** | interactive: never refused during a pause, and its failures arm nothing (second-review finding) |
| Spaces / Huddles agents | Harbor-hosted | — | No | protected component |
| Calendar / mail / Granola / Fireflies / Slack sync | timers | non-AI | n/a | not AI; Outlook/Gmail/Granola have their own rate-limit cooldowns |

**Request-storm capability ranking** (materially able to recreate the incident):
graph extraction (fixed) > event routing (fixed) > classifier sweep (fixed) >
scheduled agents / pre-built / live-note / background-task runs (fixed unless
unnamed provider) > tagging / inline tasks / agent notes (fixed).

**Remaining exclusions:** scheduled agents without a named provider; direct
one-per-event callers (meeting prep/summary); everything interactive or in
Harbor. Residual cost of the exclusions is bounded by schedule or by event
count, not by a retry loop.

**Known noise (not a request storm):** `agent_notes`, `tag_notes` and `inline_tasks` run on short polling loops and log an error each poll while paused (no provider call is made, no work is marked processed). A quiet skip would need an edit in each loop; left as a follow-up.

**Behaviour while paused:** a gated run fails fast with
`BackgroundAiCooldownError` (no provider call). Callers log it as their usual
failure; they keep their own scheduling, so some log noise continues until the
pause ends.

**Pause scope:** the generic gate (agent runner, routing) checks the *provider-wide* pause only. Account-wide kinds pause the *provider*; request-specific
kinds pause only `provider:model` (and the classifier uses its own scope), so
one rejected request shape cannot stop unrelated work.
