#!/usr/bin/env node
// CONTROLLED LIVE DIAGNOSTIC — NOT RUN AS PART OF THE REPAIR PROGRAM.
// Establishes what Microsoft Graph actually answers for Outlook message delta initialization.
//
//   GRAPH_TEST_TOKEN=<access token of a DISPOSABLE TEST mailbox with synthetic mail> \
//   I_AM_AUTHORIZED=yes node graph-delta-probe.mjs
//
// Hard cap: 4 HTTP requests, no retries, no redirects followed, nothing written to disk.
// Output is STRUCTURE ONLY: status, which link fields exist, counts, the link's host/path and the
// NAMES of its query parameters. It never prints the token, a link's query values, ids, subjects
// or any message content. Do not run it against a real mailbox.
const MAX_REQUESTS = 4;
if (process.env.I_AM_AUTHORIZED !== 'yes') { console.error('Refusing: set I_AM_AUTHORIZED=yes (owner authorization required).'); process.exit(2); }
const token = process.env.GRAPH_TEST_TOKEN;
if (!token) { console.error('Refusing: GRAPH_TEST_TOKEN is not set.'); process.exit(2); }

let requests = 0;
async function get(url, extraHeaders = {}) {
  if (++requests > MAX_REQUESTS) throw new Error('request cap reached');
  const res = await fetch(url, { redirect: 'manual', headers: { Authorization: `Bearer ${token}`, ...extraHeaders } });
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON */ }
  return { res, body };
}
const shape = (u) => { try { const x = new URL(u); return { host: x.host, path: x.pathname, queryParamNames: [...x.searchParams.keys()] }; } catch { return 'invalid-url'; } };
function describe(label, { res, body }) {
  const out = {
    request: label, status: res.status, contentType: res.headers.get('content-type'),
    retryAfterPresent: res.headers.has('retry-after'),
    valueCount: Array.isArray(body?.value) ? body.value.length : null,
    hasNextLink: Boolean(body?.['@odata.nextLink']), hasDeltaLink: Boolean(body?.['@odata.deltaLink']),
    nextLink: body?.['@odata.nextLink'] ? shape(body['@odata.nextLink']) : null,
    deltaLink: body?.['@odata.deltaLink'] ? shape(body['@odata.deltaLink']) : null,
    errorCode: body?.error?.code ?? null,
  };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

const BASE = 'https://graph.microsoft.com/v1.0';
// 1) What the ORIGINAL code asked for. Expected if the hypothesis holds: 200, hasNextLink true, hasDeltaLink false.
const old = describe('A: old init (?$deltatoken=latest)', await get(`${BASE}/me/mailFolders/inbox/messages/delta?$deltatoken=latest`, { Prefer: 'odata.maxpagesize=10' }));
// 2) The documented initialization the patch uses. Expected: 200 with a nextLink (or a deltaLink for a tiny mailbox);
//    the link's query parameter names should include $skiptoken/$deltatoken (and show whether $select is carried).
const doc = await get(`${BASE}/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft`, { Prefer: 'odata.maxpagesize=10' });
const docOut = describe('B: documented init (?$select=id,conversationId,isDraft)', doc);
// 3) Follow at most two continuations, to confirm paging and that terminal links appear.
let next = doc.body?.['@odata.nextLink'];
for (let i = 0; i < 2 && next; i++) {
  const r = await get(next, { Prefer: 'odata.maxpagesize=10' });
  const d = describe(`C${i + 1}: continuation`, r);
  next = r.body?.['@odata.nextLink'];
  if (d.hasDeltaLink) break;
}
console.log(JSON.stringify({ requestsMade: requests, cap: MAX_REQUESTS, oldInitHadTerminalLink: old.hasDeltaLink, documentedInitPaged: docOut.hasNextLink || docOut.hasDeltaLink }, null, 2));
