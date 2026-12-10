# L. Production log and version reference

What a healthy headless deployment shows that looks alarming but is expected, and how
to tell which build is running. Every row was traced to its code at the commit named in
[F](F-deployment-and-rollback-runbook.md); nothing here authorizes a change to a
running deployment. Reviewed 2026-12-10 against `deployment/stable` `67c40b36`.

## Which build is running

`/health` answers `{ok, name: "rowboat-server", apiVersion: 0, serverVersion}`.

- `serverVersion` is `process.env.npm_package_version`, `"0.0.0"` when unset
  (`apps/x/apps/server/src/standalone.ts`). A container has no npm to set it, so the
  production Dockerfile sets `npm_package_version=1.1.4` **on purpose**. It is the same
  for every build of this line: a compatibility label, not a build identity. It also
  appears in the WebSocket `hello`. (The analytics app-version label reads `ROWBOAT_APP_VERSION`
  or the same variable, `analytics/posthog.ts`; telemetry is off in this deployment.)
- No client in this repository reads `serverVersion` or `apiVersion` (the mobile app only
  checks that `/health` returns `ok`), so nothing depends on the value today. It is
  still left alone: changing it is a compatibility change with no benefit.
- **The build identity is the image's labels**, set at build time: `Dockerfile.headless-bookworm`
  sets `org.opencontainers.image.revision` (the full commit), `io.rowboat-fix.upstream-base` and
  `io.rowboat-fix.base-image`; a deployment's own build may add more (for example a release label). `ops/rowboat-fix/verify-deployed-revision.sh
  <container> <sha>` compares the revision label with the commit you expect and prints
  the image ID and `/health`; it is read-only.
- **Not recommended:** adding the revision to `/health`. The labels already carry it, no
  consumer needs it in the response, and it would add an application change (and a
  permanent difference from upstream) for information `docker image inspect` provides.

## "Missing file" requests that are expected

Clients (the renderer and the web app) ask the server for optional configuration with
`workspace:readFile`. Each caller treats failure as "not configured". The server's RPC router
(`apps/x/apps/server/src/router.ts`) logs **any** handler exception as
`[server] rpc workspace:readFile failed: ENOENT …` and returns HTTP 500, so an expected
absence appears as an error line.

| File | Requested by | Handled as |
|---|---|---|
| `config/recent-work-dirs.json` | `chat-input-with-mentions.tsx` `readRecentWorkDirs` | "File missing or invalid — no recents yet"; created on first use |
| `config/exa-search.json` | `chat-input-with-mentions.tsx` (search available?) | "not configured": web search stays unavailable until a key is set |
| `config/deepgram.json` | `voice-note-button.tsx`, on mount | `hasDeepgramKey = false` (voice-note transcription needs a key) |

The server-side readers of the same two files (`web.ts`, `voice.ts`) read them locally, handle
absence themselves and log nothing through the router.
| `config/workdir-<runId>.json` | `App.tsx` `loadRunWorkDir`, when a run is opened | `null`: runs that never chose a work directory (including every older run) have none |

Classification: **expected absence, handled correctly; a harmless logging issue** (an
expected condition logged at error level). No feature is broken, so no placeholder file
is created and none should be: an empty `deepgram.json` would turn "not configured" into
"configured with no key". Not changed: the router is upstream code, and quieting the
ENOENT case there would be an upstream-style change that needs its own focused test and
an owner decision.

## Integrations that are not connected

- The `gmail` id in `knowledge_sources.json` and the `gmail_sync/` directory are legacy generic
  names that the Outlook implementation also uses; they do not mean Gmail is in use.
- The Google backends are started independently of the email provider in use. `sync_gmail.ts`
  `init` and `sync_calendar.ts` `init` each loop every 30 seconds, ask for Google credentials
  and, in a deployment with none, log `Google OAuth credentials not available or missing
  required … scope. Sleeping...` and `Sleeping for 30 seconds...`. Two loops, four lines per
  30 s: about 480 lines an hour, roughly 700 KB of log text a day. **Expected and harmless.**
  It does not touch Outlook, and no credentials are needed or requested.
- A deployment that has not enabled Granola or Fireflies shows `[Granola] Sync disabled in
  config` (`knowledge/granola/sync.ts`): the expected message.
- **Quieter logging, if wanted:** log the "credentials not available" line once per
  state change (and once on start) instead of every pass, with the control flow (skip the
  sync, sleep 30 s) untouched. That is two small hunks in `sync_gmail.ts` and
  `sync_calendar.ts`, both high-churn upstream files, so it is not made here: there is no
  functional defect, and the owner decides whether 700 KB a day is worth a patch.
  Connector configuration is not changed by any of this.
