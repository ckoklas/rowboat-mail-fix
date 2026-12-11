#!/usr/bin/env node
// Harbor wire-compatibility probe (2026-12-10): can the core of THIS tree read the responses of a Harbor built from another tree?
//
//   probe:   node harbor-compat-probe.mjs probe <base-url> <protocol-index.js> [member] > result.json
//   compare: node harbor-compat-probe.mjs compare <control.json> <other.json>
//
// The core talks to a Harbor through SpacesClient, which validates EVERY response against the contract schemas of the protocol
// package it was built with ("response failed contract validation"). `probe` seeds a dev-mode Harbor (in-memory PGlite, dev tokens,
// synthetic data only), walks every GET route of the protocol it is given that it can fill in, calls the server, and validates each
// answer with that protocol's response schema, which is exactly what the client does. Run it against a Harbor built from this tree
// (the control) and against a Harbor built from an older tree, both with THIS tree's protocol. `compare` then classifies each route:
//   same        both answer and BOTH answers validate against the new schema (the only class that counts as checked)
//   refused     both Harbors give the same non-OK answer (a 403 for this member, a 404 on both): nothing was validated
//   unvalidated both answer with something that is not JSON: not checked
//   absent      the route does not exist on the other Harbor (404): a feature of the new core that needs the new Harbor
//   BREAKING    the other Harbor answers but its response fails the new schema: the new core cannot read it
//   CONTROL     the CONTROL itself failed (its answer broke its own schema, or it errored): the run proves nothing
//   DIFFERENT   any other disagreement (a status, a code)
// Rows are the GET routes of the protocol plus a few extra checks that need seeded data (search with hits, the tool route).
// It reads a server it is pointed at and writes only seeded synthetic rows to that throwaway server. Offline: loopback only.
// Limits: GET routes only (request-side compatibility is read from the protocol diff), no live WebSocket events, and a route
// whose path parameters or required query cannot be seeded here is listed as skipped, not as compatible.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [mode, ...args] = process.argv.slice(2);

if (mode === 'compare') {
  const [controlFile, otherFile] = args;
  const control = new Map(JSON.parse(readFileSync(controlFile, 'utf8')).map((r) => [r.id, r]));
  const other = new Map(JSON.parse(readFileSync(otherFile, 'utf8')).map((r) => [r.id, r]));
  const counts = { same: 0, refused: 0, unvalidated: 0, absent: 0, BREAKING: 0, DIFFERENT: 0, CONTROL: 0, skipped: 0 };
  const rows = [];
  for (const [id, c] of control) {
    const o = other.get(id);
    let cls;
    if (c.verdict === 'skipped') cls = 'skipped';
    else if (c.verdict === 'contract-fail' || /^http-5/.test(c.verdict)) cls = 'CONTROL';
    else if (c.verdict === 'ok' && o?.verdict === 'ok') cls = 'same';
    else if (c.verdict === 'unvalidated' && o?.verdict === 'unvalidated') cls = 'unvalidated';
    else if (c.verdict !== 'not-found' && o?.verdict === 'not-found') cls = 'absent'; // the control has the route (even if it refuses this member)
    else if (c.verdict === 'ok' && o?.verdict === 'contract-fail') cls = 'BREAKING';
    else if (o && c.verdict === o.verdict) cls = 'refused';
    else cls = 'DIFFERENT';
    counts[cls]++;
    rows.push({ id, cls, extra: !!c.extra, control: c.verdict, other: o?.verdict ?? 'missing', detail: o?.detail ?? c.detail ?? '' });
  }
  for (const r of rows.filter((x) => !['same', 'skipped', 'refused', 'unvalidated'].includes(x.cls))) {
    console.log(`${r.cls.padEnd(9)} ${r.id}  control=${r.control}  other=${r.other}${r.detail ? `  (${r.detail})` : ''}`);
  }
  const extras = rows.filter((x) => x.extra).length;
  console.log(`rows: ${rows.length} (${rows.length - extras} GET routes + ${extras} extra checks); ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(`validated against the new schema on BOTH Harbors: ${counts.same}; not validated: ${counts.refused + counts.unvalidated + counts.skipped} (refused ${counts.refused}, unvalidated ${counts.unvalidated}, skipped ${counts.skipped})`);
  console.log(`skipped (needs ids or a query the probe cannot seed): ${rows.filter((x) => x.cls === 'skipped').map((x) => x.id).join(', ') || 'none'}`);
  process.exit(counts.BREAKING + counts.DIFFERENT + counts.CONTROL > 0 ? 1 : 0);
}

if (mode !== 'probe') {
  console.error('usage: harbor-compat-probe.mjs probe <base-url> <protocol-index.js> [member] | compare <control.json> <other.json>');
  process.exit(2);
}

const [base, protocolIndex, member = 'gagan'] = args;
const { routes } = await import(pathToFileURL(protocolIndex).href);
const headers = { authorization: `Bearer dev-${member}`, 'content-type': 'application/json' };

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, json, text, type: res.headers.get('content-type') ?? '' };
}
const die = (msg) => { console.error(`probe: ${msg}`); process.exit(3); };

// --- seed synthetic data ------------------------------------------------------------------------------------------
const ctx = { memberId: member };
const listed = await call('GET', '/v1/spaces');
if (listed.status !== 200) die(`GET /v1/spaces answered ${listed.status}`);
const spaces = listed.json?.spaces ?? listed.json;
ctx.roadboardId = spaces?.find?.((s) => s.name === 'Roadboard')?.id;
const made = await call('POST', '/v1/spaces', { name: 'compat probe', visibility: 'open' });
ctx.spaceId = made.json?.space?.id ?? made.json?.id;
if (!ctx.spaceId) die(`could not create a space (${made.status} ${made.text.slice(0, 200)})`);
const root = await call('POST', `/v1/spaces/${ctx.spaceId}/messages`, { body: 'compat zebra root message', actingMode: 'direct' });
ctx.messageId = root.json?.message?.id;
if (!ctx.messageId) die(`could not post a message (${root.status} ${root.text.slice(0, 200)})`);
ctx.threadRootId = ctx.messageId;
ctx.rootMessageId = ctx.messageId;
await call('POST', `/v1/spaces/${ctx.spaceId}/messages`, { body: 'compat zebra reply', actingMode: 'direct', threadRoot: ctx.messageId });
const task = await call('POST', `/v1/spaces/${ctx.spaceId}/tasks`, { title: 'compat task', actingMode: 'direct' });
ctx.taskId = task.json?.task?.id; // best effort: a Harbor that refuses it leaves getTask skipped
if (ctx.roadboardId) {
  const assets = await call('GET', `/v1/spaces/${ctx.roadboardId}/assets`);
  ctx.assetId = (assets.json?.entries ?? assets.json?.assets ?? [])[0]?.id;
}

// --- walk the GET routes of the protocol ----------------------------------------------------------------------------
const QUERY_FIXTURES = {
  search: { q: 'zebra' },
  searchOrg: { q: 'zebra' },
  listCalendarEntries: { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' },
};
const results = [];
let extraChecks = false; // set once the generic walk is over: the rows after it are the extra checks
const record = (id, method, path, verdict, status, detail = '') => results.push({ id, method, path, verdict, status, detail, ...(extraChecks ? { extra: true } : {}) });

async function check(id, route, path) {
  const r = await call(route.method, path);
  if (r.status === 404) return record(id, route.method, path, 'not-found', r.status, r.json?.error?.code ?? '');
  if (r.status !== 200) return record(id, route.method, path, `http-${r.status}`, r.status, r.json?.error?.code ?? r.text.slice(0, 80));
  if (!r.type.includes('json') || r.json === undefined) return record(id, route.method, path, 'unvalidated', 200, 'not JSON');
  const parsed = route.response.safeParse(r.json);
  if (parsed.success) return record(id, route.method, path, 'ok', 200);
  const issue = parsed.error.issues[0];
  return record(id, route.method, path, 'contract-fail', 200, `${(issue?.path ?? []).join('.')}: ${issue?.message ?? ''}`.slice(0, 160));
}

for (const [name, route] of Object.entries(routes)) {
  if (route.method !== 'GET') continue;
  let path = route.path;
  const missing = [];
  path = path.replace(/:([A-Za-z0-9_]+)/g, (_, p) => {
    const value = ctx[p] ?? (p === 'spaceId' ? ctx.spaceId : undefined);
    if (value === undefined) missing.push(p);
    return encodeURIComponent(value ?? '');
  });
  if (missing.length > 0) { record(name, 'GET', route.path, 'skipped', 0, `needs :${missing.join(', :')}`); continue; }
  if (route.query) {
    let query = {};
    if (!route.query.safeParse(query).success) {
      query = QUERY_FIXTURES[name];
      if (!query) { record(name, 'GET', route.path, 'skipped', 0, 'needs a query'); continue; }
    }
    const qs = new URLSearchParams(query).toString();
    if (qs) path += `?${qs}`;
  }
  await check(name, route, path);
}

extraChecks = true;
// --- the cases the walk cannot reach on its own: hits that exist, and the tool route --------------------------------------
if (routes.search) {
  await check('search:message-hits', routes.search, `/v1/spaces/${ctx.spaceId}/search?q=zebra`);
  if (ctx.roadboardId) await check('search:asset-hits', routes.search, `/v1/spaces/${ctx.roadboardId}/search?q=roadmap`);
}
if (routes.searchOrg) await check('searchOrg:hits', routes.searchOrg, '/v1/search?q=zebra');
if (routes.callTool) {
  const r = await call('POST', '/v1/tools/whoami', { arguments: {} });
  if (r.status === 404) record('callTool', 'POST', '/v1/tools/:name', 'not-found', 404, r.json?.error?.code ?? '');
  else if (r.status !== 200) record('callTool', 'POST', '/v1/tools/:name', `http-${r.status}`, r.status, r.json?.error?.code ?? r.text.slice(0, 80));
  else record('callTool', 'POST', '/v1/tools/:name', routes.callTool.response.safeParse(r.json).success ? 'ok' : 'contract-fail', 200);
}

console.log(JSON.stringify(results, null, 1));
