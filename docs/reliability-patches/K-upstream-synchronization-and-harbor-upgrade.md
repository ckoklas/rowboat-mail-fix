# K. Upstream synchronization (2026-12-09) and the Harbor upgrade

Owns: which upstream base the release is built on and why, what upstream added,
whether upstream superseded any correction, and what the Harbor side of the
upgrade involves. Test results are in [D](D-test-and-verification-report.md); the
cutover and rollback are in [F](F-deployment-and-rollback-runbook.md). Nothing here
was run against a production system.

## 1. The frozen base
Upstream `main` was fetched and verified at `85940ad884f708ceee724f11e596f57aa3af62de`
(2026-12-09) and **selected unchanged**; it is not being chased further. Reasons:
- Five commits since the previous base `23968a38` (#1556, #1534, #1496, #1567,
  #1568), none touching a file any correction changes (the path lists are disjoint).
- The same commit was applied to the corrections in an earlier rehearsal without
  conflict; every merge into the correction branches and the deployment branch was
  conflict-free.
- Nothing under `apps/x/packages/core`, `apps/x/apps/server`, `apps/x/apps/main`,
  `apps/x/apps/preload`, `apps/x/packages/client` or Harbor's `agent-runtime` changed
  between the source in production (`62a5f2cd`, v1.1.4) and this base. The core
  server's upstream delta is the shared and spaces-client packages it bundles.
- No regression or architectural blocker was found (suites in D).

**Branch mechanics.** Fork `main` fast-forwards to the base and carries no patch.
Each `fix/*` branch received one non-conflicting merge of the base (history
preserved, no rebase, no force). `deployment/stable` received one merge on its
published history. The production tree of `deployment/stable` was checked equal to
the three corrections merged onto the base (each correction present once); its
earlier history still contains the cherry-picked copies from the first
integration, which is why the merge is the safe way to move forward.

## 2. What upstream added
| Change | Where it lives | Needs updating | Migration / configuration |
|---|---|---|---|
| #1496 scheduled space-agent wake-ups | Harbor server and protocol only | **Harbor** (no core, desktop or mobile code) | official Harbor migration `078-space-agent-wake-ups`; a configured space-agent model (see 4.2) |
| #1534 Huddle: wake the agent when the call starts | renderer only (`hooks/use-huddle-work.ts`, `lib/huddle-ask.ts`) | desktop / web renderer | none |
| #1567 Graph tab, one clean canvas | renderer only | desktop / web renderer | none |
| #1568 Graph tab Team map | Harbor `GET /v1/spaces/:id/team` + protocol + spaces-client + shared + renderer | Harbor **and** renderer | none (reads existing columns) |
| #1556 people filter narrows | renderer and mobile, client-side | desktop / web / mobile | none; saved multi-person filters narrow on upgrade |
| #1559 (since the deployed source) new space connections start open to agents | Harbor server, spaces-client | Harbor | none; existing connections unchanged |

The headless Rowboat server serves none of the Graph, Team or wake-up features: its
RPC list has no graph or team channel, and the desktop and web builds call Harbor
directly.

## 3. Did upstream supersede a correction? No
- **#1509** (Gmail-only "skip unchanged mirror writes") is an **open draft**, not in
  the base. It implements only the compare-before-write half, for Gmail; the Outlook
  mirror write stays unconditional there. **#1313** (both providers, open since
  2026-11-05) is the closer equivalent and is also open and unmerged. **#1480** is
  an open issue. The email-mirror correction stays.
- No upstream commit or PR touches Outlook delta initialization, background-AI
  retry/cooldown, or strict structured-output schemas (the Outlook rate-limit
  cooldown #1156 is already in the base and is preserved untouched). Retirement
  conditions are unchanged ([G](G-patch-retirement.md)).
- Expect conflicts if #1509 lands (same new file name and exports as the
  correction) or #1313 lands (the same call-site lines in `sync_gmail.ts` and
  `sync_outlook.ts`).

## 4. Harbor
### 4.1 Migrations
Between `62a5f2cd` and the base there is **exactly one** new migration,
`078-space-agent-wake-ups` (a +43-line addition after 077; no earlier entry edited).
It is purely additive: two new tables, `space_agent_wake_ups` (PK space+entry) and
`space_agent_wake_runs` (status check, unique space+entry+scheduled_for), each with
a foreign key to `spaces` `ON DELETE CASCADE`, and partial indexes. No alter, drop,
backfill or touch of an existing table; the wake-up flag lives inside the existing
`calendar_entries.data` JSON.
- **Runner:** one transaction per migration under an advisory lock; a ledger id the
  code does not know is **ignored**; there is no down-migration. Migrations apply
  automatically **at every process start**, with no opt-out: starting the new Harbor
  on any database applies 078 to it.
- **Rehearsed on a real, disposable PostgreSQL 18** (see D): applying 078 changed
  nothing pre-existing and created empty tables (existing calendar entries did not
  become jobs); applying again is a no-op; the previous Harbor code started on the
  migrated database, served old and new data, and deleted a space that held wake-up
  rows (the cascade does not block it); a fresh database and an upgraded one reach
  an identical schema. The migration is additive, so an image rollback is safe at the
  data level; **the new tables stay** (schema rollback is a restore, not a
  down-migration).

### 4.2 Scheduled wake-ups (#1496): operational considerations
Verified by reading the code, with the store-level claims re-tested on real
PostgreSQL (D). Nothing was run with a live model.
- **Configuration.** A wake-up exists only when a calendar entry is saved with
  `wakesSpaceAgent: true`, through the HTTP route, the MCP calendar tools, or the
  space agent itself (its prompt tells it to for "every morning" requests). The entry
  must be timed and its space must have an agent. **Existing entries do not become
  jobs**: no backfill, no startup scan.
- **Model.** The worker only starts when Harbor has a space-agent model: either the
  billing gateway (`HARBOR_BILLING_URL`/`_KEY`, each agent billed to the admin who
  turned it on) or the deployment's own OpenAI-format endpoint
  (`HARBOR_SPACE_AGENT_MODEL_URL`/`_KEY`, model name `HARBOR_SPACE_AGENT_MODEL`,
  default "Auto"). With neither, no worker starts and no space can have an agent.
  This is separate from Rowboat core's provider settings and its cooldown
  protections, which do not extend to Harbor.
- **Who can create one.** Any space member, including any agent in the space.
- **Recurrence.** Daily, weekly (weekdays) and monthly with an interval and an end
  date, in the entry's own time zone including daylight-saving changes; at most one
  start per day per entry. After downtime, **one** catch-up run is made, for the
  *oldest* owed start, and only if it is under 12 hours late; later missed starts
  are dropped.
- **No duplicates.** A rule is taken by one compare-and-set; a start is one run
  (unique constraint); a run is claimed with `FOR UPDATE SKIP LOCKED` and a lease.
  Re-tested on real PostgreSQL with 8 concurrent callers: exactly one winner for a
  rule and for a run. **Observed, not assumed:** two *different* pending runs of the
  *same entry* claimed by concurrent workers were **both** claimed (the "one entry
  never overlaps itself" guard is not race-free across concurrent claimers). Upstream
  states Harbor runs as exactly one instance; keep it so.
- **Interrupted runs.** A run whose worker disappears is ended as failed after 35
  minutes (30-minute timeout plus 5), not retried, and only logged. A graceful stop
  mid-run cancels that run permanently.
- **Retries and failures.** Up to 3 attempts, 5 minutes apart. Only the terminal
  failure is announced: one fixed-text message from the space agent in the space.
  A run that fails after already acting (for example hitting its 50-model-call
  limit) is re-run from scratch, with possible duplicate side effects.
- **Unattended consumption.** Each run is one agent turn: at most 50 model calls and
  30 minutes, up to 3 tries per start. There is **no per-space, per-org or per-day
  cap and no global kill switch** (upstream's spec says "not built"). Controls: do
  not configure the space-agent model; turn the space's agent off; delete the entry
  or clear the flag; make the org read-only. The turn has the agent toolset, so it
  can mention other agents and read connected apps; a *new* browser connection
  defaults to no approval card for changes (#1559).
- **Not a voice call.** A wake-up starts a text agent turn with no thread and no
  history; nothing in Harbor starts a Huddle.
- **Boot caveat.** An org whose only runnable agent is a space agent is not built at
  boot, so its schedules start firing only after its first request following a
  restart.

### 4.3 Compatibility (by reading the code; nothing but the migration and store claims was run)
The wire change is additive (one optional field, one route); there is no
version negotiation (`apiVersion: 0` is read by no client); compatibility rests on
schema parsing, and unknown response fields are stripped.

| Pair | Works | What differs |
|---|---|---|
| new core + old Harbor | yes | nothing |
| old core + new Harbor | yes | nothing |
| new core + new Harbor | yes | nothing |
| old renderer + new Harbor | yes | no Team map; the wake-up flag is invisible |
| **new renderer + old Harbor** | partly | the Graph tab appears in every shared space and opens on Team, which gets a 404: "Could not load the team", re-requested on every refresh (Topics still works) |
| old or new desktop/web/mobile + any headless server | yes | the server's RPC surface is unchanged |
| any client + old Harbor, for wake-ups | feature absent | the flag is silently dropped |

**Minimum per feature:** wake-ups need the new Harbor and a configured space-agent
model; the Team map needs the new Harbor *and* the new renderer; the Huddle
pre-warm and the people filter need only the new client build. The core server
image needs no Harbor change and no client change.

### 4.4 Harbor packaging (what the repository can and cannot say)
The official `apps/harbor/Dockerfile` is identical at the deployed source and the
base (no dependency change). It builds on `node:22-slim` (a moving tag), runs as
root, has no health check, and **boots dev mode with development authentication
unless `HARBOR_MODE=deployment` is set** (which then requires `DATABASE_URL`,
`APEX_DOMAIN` and `AUTH_ISSUER`). It serves orgs at `https://<slug>.<APEX_DOMAIN>`
with WebSocket `/v1/live`. A production-equivalent Harbor image cannot be produced
from the repository alone; the information needed is listed in F.
