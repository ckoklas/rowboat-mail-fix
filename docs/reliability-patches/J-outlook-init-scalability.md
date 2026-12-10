# J. Outlook delta initialization — scalability assessment

Measured with synthetic mailboxes (pages generated on demand, never retained):
150,000 messages (1,500 pages) and 1,050,000 messages (10,500 pages), mocked
Graph, fake clock, 30 s sync ticks. Tests: `sync_outlook_scale.test.ts`.

## Design (after hardening)
- Enumeration is metadata only (`$select=id,conversationId,isDraft`, 100 ids
  per page): no bodies, no classification, no AI.
- **At most 200 pages (20k messages) per sync cycle**; the rest resumes from
  the checkpoint on the next cycle.
- The checkpoint is a single continuation URL plus counters.
- A hard ceiling of 10,000 pages (≈1M messages) ends enumeration; see below.

## Findings
| Question | Result |
|---|---|
| Graph requests | exactly `messages/100` (1,500 for 150k; 10,000 for 1M), each page once, even across a restart |
| Work per cycle | ≤ 200 delta pages (asserted); previously the whole walk in one cycle |
| Time to first mirrored email | none until the cursor exists (required ordering: cursor before backfill). 150k ⇒ 8 cycles ≈ 4 min of ticks + page latency; 1M ⇒ 50 cycles ≈ 25 min + latency. Page latency dominates in practice (≈0.3 s ⇒ ~50 min for 1M) |
| Memory | O(200) per cycle: a set of ≤200 link hashes; no page retained. Heap growth over the 150k run asserted < 150 MB (test heap, includes fixtures) |
| Checkpoint size | < 2 KB at every step (asserted) |
| AI classification during enumeration | none (asserted); afterwards only the bounded newest-N backfill |
| Throttling | one request at a time; ~2,000 requests per 10 min at 0.3 s/page, below Graph's documented 10,000 per 10 min per mailbox; 429 uses the shared PR #1156 cooldown; the walk resumes after it |
| Restart recovery | resumes at the saved page (asserted: 600 pages saved, +200 next cycle; 1,500 fetches in total) |
| Transient failure | costs at most the failed page; progress resets the failure budget so long walks keep resuming |

## Beyond the limit (> 10,000 pages)
Previously (first candidate) the cap raised an error and the 15-minute backoff
retried forever from page 1. Now it records `delta_init.blocked`:
- no further enumeration for 7 days (asserted: zero extra delta requests across
  100 more ticks);
- the ordinary bounded newest-N refresh runs at most every 15 minutes
  (asserted ≤ 4 in 50 simulated minutes, ≥ 1), so recent mail keeps flowing;
- **one** warning in the log and the sync activity feed ("inbox too large for
  incremental sync; only the newest messages are kept up to date");
- exactly one fresh attempt after 7 days (asserted), which blocks again if the
  inbox is still too large;
- operator recovery: deleting `delta_init.blocked` from `outlook_sync/
  sync_state.json` (or shrinking the inbox) retries immediately.
No historical AI classification occurs and there is no endless full-sync loop.

## Residual limits (honest)
- The degraded mode keeps only the newest messages current: replies to older
  conversations are not picked up until initialization succeeds. That is the
  definition of "incomplete" and it is reported as such.
- `pruneInboxCache` (pre-existing, every cycle) lists the **entire inbox** at
  500 per page when a cache exists. On very large inboxes this is the dominant
  steady-state cost and is not touched by this work.
- The 100 ids/page figure is the requested `maxpagesize`; Graph's maximum for
  message delta is not documented, so larger pages were not assumed.
- Real Graph latency and throttling at this scale were not measured (mocked).
