#!/usr/bin/env node
// CONTROLLED LIVE DIAGNOSTIC — PREPARED, NOT RUN. Needs explicit owner authorization.
// Establishes what Microsoft Graph v1.0 actually answers for the Outlook attachment METADATA queries
// (docs/reliability-patches/H-controlled-live-diagnostics.md §3).
//
//   GRAPH_TEST_TOKEN=<access token of a DISPOSABLE TEST mailbox, Mail.Read> \
//   GRAPH_TEST_MESSAGE_ID=<id of ONE synthetic message in that mailbox that has attachments> \
//   I_AM_AUTHORIZED=yes node graph-attachment-probe.mjs
//
// Hard limits: 4 read-only GET requests, no retries, no redirects followed, nothing written to disk, no mailbox
// enumeration (the message id is supplied, never discovered), no request without a $select (so no attachment BYTES
// are ever requested: every query below projects metadata only). Output is STRUCTURE ONLY: status, error code,
// @odata.type counts, which property NAMES appear. It never prints the token, the message id, attachment ids, names,
// sizes or any content. Do not run it against a real mailbox, and never against the production deployment.
const MAX_REQUESTS = 4;
const BASE = 'https://graph.microsoft.com/v1.0';
const BASE_SELECT = 'id,name,contentType,size,isInline';

if (process.env.I_AM_AUTHORIZED !== 'yes') { console.error('Refusing: set I_AM_AUTHORIZED=yes (owner authorization required).'); process.exit(2); }
const token = process.env.GRAPH_TEST_TOKEN;
if (!token) { console.error('Refusing: GRAPH_TEST_TOKEN is not set.'); process.exit(2); }
const messageId = process.env.GRAPH_TEST_MESSAGE_ID;
if (!messageId) { console.error('Refusing: GRAPH_TEST_MESSAGE_ID is not set (the probe never enumerates a mailbox).'); process.exit(2); }
if (!/^[A-Za-z0-9_=+/-]{8,400}$/.test(messageId)) { console.error('Refusing: GRAPH_TEST_MESSAGE_ID does not look like a Graph message id.'); process.exit(2); }

let requests = 0;
async function get(path) {
  if (++requests > MAX_REQUESTS) throw new Error('request cap reached');
  if (!/[?&]\$select=/.test(path)) throw new Error('refusing a request without $select: it could return attachment bytes');
  const res = await fetch(`${BASE}${path}`, { redirect: 'manual', headers: { Authorization: `Bearer ${token}` } });
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body };
}

const keysOf = (items) => [...new Set(items.flatMap((i) => Object.keys(i)))].sort();
const shortType = (t) => (typeof t === 'string' ? t.replace(/^#?microsoft\.graph\./, '') : null);
function describe(label, { status, body }) {
  const items = Array.isArray(body?.value) ? body.value : null;
  const message = typeof body?.error?.message === 'string' ? body.error.message : '';
  const out = {
    request: label, status,
    errorCode: body?.error?.code ?? null,
    // Booleans only: the parse error names the property and type, nothing from the mailbox.
    errorNamesContentId: /contentId/.test(message),
    errorNamesBaseAttachmentType: /microsoft\.graph\.attachment/.test(message),
    itemCount: items ? items.length : null,
    hasNextLink: Boolean(body?.['@odata.nextLink']),
    odataTypeCounts: items ? Object.fromEntries([...new Set(items.map((i) => shortType(i['@odata.type'])))].map((t) => [String(t), items.filter((i) => shortType(i['@odata.type']) === t).length])) : null,
    propertyNamesSeen: items ? keysOf(items) : (status === 200 && body ? Object.keys(body).sort() : null),
    anyContentBytes: items ? items.some((i) => 'contentBytes' in i) : (body ? 'contentBytes' in body : null),
    itemsWithContentId: items ? items.filter((i) => typeof i.contentId === 'string' && i.contentId.length > 0).length : null,
    itemsWithNullContentId: items ? items.filter((i) => 'contentId' in i && !i.contentId).length : null,
  };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

const attachments = `/me/messages/${encodeURIComponent(messageId)}/attachments`;
// 1) What the ORIGINAL code asked for. Expected: 400, error names contentId and microsoft.graph.attachment.
describe('A: original query ($select=…,contentId)', await get(`${attachments}?$select=${BASE_SELECT},contentId`));
// 2) The corrected query. Expected: 200; items carry @odata.type; no contentBytes and no contentId (base type only).
const b = await get(`${attachments}?$select=${BASE_SELECT}`);
describe('B: corrected query (base-type properties only)', b);
// 3) The OData type-cast form (Option A). NOT documented for this endpoint; the outcome is genuinely unknown.
//    200 with contentId on file attachments would make a one-request alternative viable; 400 rules it out.
describe('C: type-cast select (microsoft.graph.fileAttachment/contentId)', await get(`${attachments}?$select=${BASE_SELECT},microsoft.graph.fileAttachment/contentId`));
// 4) One attachment, projected: the single-attachment endpoint accepts the same base-only $select and returns no bytes.
//    (The id is taken from request 2 and never printed.)
const firstId = Array.isArray(b.body?.value) ? b.body.value.find((i) => typeof i.id === 'string')?.id : undefined;
if (firstId) {
  describe('D: one attachment, projected (base-type properties only)', await get(`${attachments}/${encodeURIComponent(firstId)}?$select=${BASE_SELECT}`));
} else {
  console.log(JSON.stringify({ request: 'D: one attachment, projected', skipped: 'request B returned no attachment id' }, null, 2));
}
console.log(JSON.stringify({ requestsMade: requests, cap: MAX_REQUESTS }, null, 2));
