# H. Controlled live diagnostics (prepared, NOT executed)

Two questions remain that only live systems can answer. Both procedures need
explicit owner authorization, a disposable test account, and synthetic data.
The scripts refuse to run without an authorization variable (verified) and make
no request until all guards pass. Nothing here touches the production
deployment, its work directory or its credentials.

## 1. What does Graph return for the old initialization request?
Script: `ops/rowboat-fix/diagnostics/graph-delta-probe.mjs`.

- **Account:** a disposable Microsoft 365 test mailbox with a few synthetic
  messages; an access token supplied by the owner (`Mail.Read`).
- **Requests (hard cap 4, no retries, redirects not followed):**
  1. `GET /v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=latest`
     (the original request), `Prefer: odata.maxpagesize=10`;
  2. `GET …/delta?$select=id,conversationId,isDraft` (the documented flow);
  3–4. at most two `@odata.nextLink` continuations.
- **Output (structure only):** status, `valueCount`, whether `@odata.nextLink`
  / `@odata.deltaLink` exist, each link's host/path and the *names* of its query
  parameters, `Retry-After` present or not, error code. Never prints the token,
  query values, ids, subjects or content.
- **Interpretation:**
  | Observation | Meaning |
  |---|---|
  | A: 200, `hasNextLink` true, `hasDeltaLink` false | confirms the original defect (a paged first page, no cursor) |
  | A: 200 with a `deltaLink` | the original request worked for this tenant; the loop has another cause — re-open the analysis |
  | A: 4xx | the unsupported parameter is rejected; the old code swallowed this |
  | B: link parameter names include the `$select` option, or only `$skiptoken`/`$deltatoken` | tells whether the token carries options; either way the patch requests the fields incremental rounds need |

## 2. Does Codex reject a strict schema with an optional property?
Script: `ops/rowboat-fix/diagnostics/codex-schema-probe.mjs` (uses the built
`@x/core` Codex provider and `ai.generateObject`).

- **Account/work dir:** a disposable ChatGPT account signed in inside an
  **empty** `ROWBOAT_WORKDIR` (the script refuses a directory containing
  `knowledge`, `gmail_sync`, `outlook_sync` or `conversations`).
- **Model:** an exact id from that account's model list, passed as
  `CODEX_PROBE_MODEL`; no automatic selection.
- **Maximum requests: 2** generation calls, with the AI SDK's own retries
  disabled (`maxRetries: 0`), so **2 in total**, no model-list call.
- **Synthetic requests** (the prompt is the fixed text *"Return the JSON object
  with a set to the word ok."*; no mail, notes or account data):
  - **A** — schema `{a: string, b?: string}`. On the wire (pinned by
    `codex.test.ts`): `text.format = {type:"json_schema", strict:true, name:
    "response", schema:{type:"object", properties:{a,b}, required:["a"],
    additionalProperties:false}}`;
  - **B (control)** — schema `{a: string, b: string|null}`: `required:["a","b"]`.
    This is the shape the email classifier's `summary`/`draftResponse` now
    send (`anyOf: [string, null]`, listed in `required`); A is the shape they
    sent before.
- **Expected and decisions:**
  | A | B | Conclusion / next step |
  |---|---|---|
  | HTTP 400, message about `required`/missing `b` | 200 | **confirmed**: the classifier's required-nullable correction is the relevant fix (no other `generateObjectSafe` schema in the app has an optional field) |
  | 200 | 200 | not the cause of the 400s; the correction is still standards-compliant and harmless, keep the retry safeguards |
  | 401/403/429/model error on either | — | inconclusive (credentials, quota or model): fix and rerun |
- The classifier correction was made on the documented OpenAI rule, not on live evidence; this probe is what would establish whether it matters for the Codex backend.

Stop conditions: any unexpected output, any request to a host other than
`graph.microsoft.com` / the Codex backend, or reaching the request cap.
