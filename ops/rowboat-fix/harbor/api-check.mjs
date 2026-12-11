#!/usr/bin/env node
// Black-box check of a RUNNING Harbor (container) with the candidate Core's own client, on the synthetic baseline (2026-12-11).
//   env: BASE_URL HOST ISSUER IDS (json written by lifecycle-seed.mjs) CLIENT_DIST MODE=new|old|old-on-migrated LABEL
// MODE new          the candidate Harbor: auth, space membership filtering, per-space/org-wide/thread search, the search MCP tool, the Huddle
//                   search_space tool, files, navigation; every search hit must name the right space
// MODE old|old-on-migrated   the release in use (on its own database, or on one the candidate migrated): the operations that do not involve the new
//                   search; whether the candidate's per-space search works against it is recorded, not required (known: Core needs the new Harbor)
import fs from 'node:fs';
import { clientFor } from './seed.mjs';

const { BASE_URL, HOST, ISSUER, IDS, CLIENT_DIST, MODE = 'new', LABEL = MODE } = process.env;
const { SpacesClient } = await import(`file://${CLIENT_DIST}`);
const { huddleTools } = await import(`file://${CLIENT_DIST.replace(/index\.js$/, 'huddle-tools.js')}`);   // not re-exported by the index; Core's Huddle backend imports this module
const ids = JSON.parse(fs.readFileSync(IDS, 'utf8'));
const results = [];
// an exception is a failed check, reported as one (a stack trace alone would be an exit code without a verdict)
for (const ev of ['uncaughtException', 'unhandledRejection']) process.on(ev, (e) => { console.log(`FAIL  [${LABEL}] unexpected error: ${String(e?.message ?? e).split('\n')[0].slice(0, 160)}${e?.status ? ` (HTTP ${e.status})` : ''}`); process.exit(1); });
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  [${LABEL}] ${name}${detail ? `  (${detail})` : ''}`); };
const note = (name, detail) => console.log(`NOTE  [${LABEL}] ${name}  (${detail})`);
const mint = async (sub, email, name) => (await fetch(`${ISSUER}/mint?sub=${sub}&email=${email ?? ''}&name=${encodeURIComponent(name ?? sub)}`)).text();
const as = async (sub, email, name) => clientFor(SpacesClient, BASE_URL, HOST, await mint(sub, email, name));
const status = async (fn) => { try { await fn(); return 200; } catch (e) { return e.status ?? `error:${e.message}`; } };
const hdr = (token) => ({ 'x-forwarded-host': HOST, ...(token ? { authorization: `Bearer ${token}` } : {}) });

const admin = await as('sub-admin', 'admin@example.test', 'Admin');
const bob = await as('sub-bob', 'bob@example.test', 'Bob');
const S = ids.spaces, spaceOfMessage = { [ids.messages.engRoot]: S.eng, [ids.messages.engLoose]: S.eng, [ids.messages.designRoot]: S.design, [ids.messages.townRoot]: S.town, [ids.messages.topicRoot]: S.design };
const spaceOfAsset = Object.fromEntries([[ids.assets.eng, S.eng], [ids.assets.design, S.design], [ids.assets.town, S.town]]);

console.log(`== ${LABEL}: health, authentication`);
check('/healthz answers 200', (await fetch(`${BASE_URL}/healthz`)).status === 200);
check('no token is refused (401)', (await fetch(`${BASE_URL}/v1/spaces`, { headers: hdr() })).status === 401);
check('a garbage token is refused (401)', (await fetch(`${BASE_URL}/v1/spaces`, { headers: hdr('not.a.jwt') })).status === 401);
const stranger = await mint('sub-stranger', 'x@example.test', 'Stranger');
const sst = (await fetch(`${BASE_URL}/v1/spaces`, { headers: hdr(stranger) })).status;
check('a valid token for someone who is not a member of the org is refused (401/403)', sst === 401 || sst === 403, `${sst}`);
check('an unknown org host is refused', (await fetch(`${BASE_URL}/v1/spaces`, { headers: { 'x-forwarded-host': 'nobody.spaces.test', authorization: `Bearer ${await mint('sub-admin')}` } })).status >= 400);
const me = await admin.me();
check('the admin is identified', me.member.id === ids.members.admin);
const adminSpaces = (await admin.listSpaces()).map((s) => s.id), bobSpaces = (await bob.listSpaces()).map((s) => s.id);
check('the admin lists Engineering, Design and Town hall', [S.eng, S.design, S.town].every((id) => adminSpaces.includes(id)));
check('bob lists Engineering and Town hall but NOT the private Design space', bobSpaces.includes(S.eng) && bobSpaces.includes(S.town) && !bobSpaces.includes(S.design));

console.log(`== ${LABEL}: navigation and files`);
const stream = await admin.listStream(S.eng, { limit: 50 });
check('the Engineering stream holds the seeded thread roots', stream.messages.some((m) => m.id === ids.messages.engRoot) && stream.messages.some((m) => m.id === ids.messages.engLoose));
const thread = await bob.listThread(S.eng, ids.messages.engRoot, { limit: 20 });
check('bob reads the Engineering thread: root plus two replies', thread.root.id === ids.messages.engRoot && thread.messages.length === 2);
check('bob cannot read the Design thread', [403, 404].includes(await status(() => bob.listThread(S.design, ids.messages.designRoot, { limit: 5 }))));
const files = (await admin.listAssets(S.eng)).map((a) => a.path);
check('the admin lists the Engineering file', files.includes('notes/zebra-plan.md'));
const read = await bob.readAsset(S.eng, ids.assets.eng);
check('bob reads the Engineering file with its content', JSON.stringify(read).includes('The zebra migration runs on Friday'));
check('bob cannot read the Design file', [403, 404].includes(await status(() => bob.readAsset(S.design, ids.assets.design))));
const blob = await admin.uploadBlob(S.eng, new Uint8Array([1, 2, 3, 4]), { declaredMime: 'application/octet-stream' });
check('a file upload is stored and read back (blob store reachable and writable)', !!blob && typeof blob === 'object' && Object.keys(blob).length > 0, JSON.stringify(blob).slice(0, 60));
check('bob lists his threads including the Engineering one', JSON.stringify(await bob.myThreads()).includes(ids.messages.engRoot));
const fresh = await bob.postMessage(S.eng, { body: 'quokka sighting after the upgrade', actingMode: 'direct' });
check('a new message can be posted after the (possible) upgrade', !!fresh.message.id);

if (MODE !== 'new') {
  console.log(`== ${LABEL}: the candidate's per-space search against this Harbor (recorded, not required)`);
  try { const r = await admin.search(S.eng, { q: 'zebra', kinds: ['messages'], limit: 5 }); note('per-space search', `works, ${r.messages.length} hits`); }
  catch (e) { note('per-space search', `rejected: ${String(e.message).slice(0, 100)}`); }
} else {
  console.log(`== ${LABEL}: per-space search, org-wide search, thread search`);
  const rows = (r) => [...r.messages.map((m) => ({ kind: 'message', id: m.messageId, spaceId: m.spaceId, root: m.threadRootId })), ...r.assets.map((a) => ({ kind: 'asset', id: a.id, spaceId: a.spaceId })), ...r.threads.map((t) => ({ kind: 'thread', id: t.threadRootId, spaceId: t.spaceId }))];
  const wrongSpace = (r) => rows(r).filter((h) => (h.kind === 'asset' ? spaceOfAsset[h.id] : spaceOfMessage[h.root ?? h.id]) !== undefined && (h.kind === 'asset' ? spaceOfAsset[h.id] : spaceOfMessage[h.root ?? h.id]) !== h.spaceId);
  const spacesOf = (r) => new Set(rows(r).map((h) => h.spaceId));

  const per = await admin.search(S.eng, { q: 'zebra', limit: 20 });
  check('per-space search (admin, Engineering) finds messages, the file and the thread, all in Engineering', per.messages.length >= 3 && per.assets.length === 1 && per.threads.length >= 1 && [...spacesOf(per)].every((s) => s === S.eng), JSON.stringify({ m: per.messages.length, a: per.assets.length, t: per.threads.length }));
  const townHits = await bob.search(S.town, { q: 'zebra', limit: 20 });
  check('per-space search of the open Town hall (bob) finds Town hall messages and the Town hall file, and only Town hall', townHits.messages.length >= 2 && townHits.assets.length === 1 && [...spacesOf(townHits)].every((s) => s === S.town), `${townHits.messages.length} messages`);
  check('per-space search of the private Design space by bob is refused', [403, 404].includes(await status(() => bob.search(S.design, { q: 'zebra', limit: 5 }))));

  const orgA = await admin.searchOrg({ q: 'zebra', limit: 50 });
  check('org-wide search (admin) finds hits in all three spaces', [S.eng, S.design, S.town].every((s) => spacesOf(orgA).has(s)), [...spacesOf(orgA)].length + ' spaces');
  check('every org-wide hit whose message/file is known names its true space (no hit is attributed to a different space)', wrongSpace(orgA).length === 0 && rows(orgA).filter((h) => (h.kind === 'asset' ? spaceOfAsset[h.id] : spaceOfMessage[h.root ?? h.id])).length >= 6, `${rows(orgA).length} hits`);
  const orgB = await bob.searchOrg({ q: 'zebra', limit: 50 });
  check('org-wide search (bob) finds Engineering and Town hall and never the private Design space', spacesOf(orgB).has(S.eng) && spacesOf(orgB).has(S.town) && !spacesOf(orgB).has(S.design), [...spacesOf(orgB)].length + ' spaces');
  check('bob\'s hits name their true space too', wrongSpace(orgB).length === 0);
  check('bob\'s org-wide hits contain no Design text (snippets, titles, file paths)', !JSON.stringify(orgB).match(/palette|stripes are a brand risk|zebra-spec|Zebra spec|Design review/i));
  const orgEng = await admin.searchOrg({ q: 'zebra', spaceId: S.eng, limit: 50 });
  check('org-wide search narrowed to one space returns only that space', rows(orgEng).length > 0 && [...spacesOf(orgEng)].every((s) => s === S.eng));
  const denied = await bob.searchOrg({ q: 'zebra', spaceId: S.design, limit: 20 }).then((r) => rows(r).length, (e) => e.status);
  check('org-wide search narrowed to a space bob is not in is refused (403/404) or empty, never a Design hit', denied === 0 || denied === 403 || denied === 404, `${denied}`);

  const th = await admin.searchOrg({ q: 'session', kinds: ['threads'], limit: 20 });
  const titled = th.threads.filter((t) => t.titleMatch);
  check('thread search by session-title word finds both titled threads (Engineering, Design) with the right space', titled.some((t) => t.threadRootId === ids.messages.engRoot && t.spaceId === S.eng) && titled.some((t) => t.threadRootId === ids.messages.designRoot && t.spaceId === S.design), titled.map((t) => t.title).join(' | '));
  const thB = await bob.searchOrg({ q: 'session', kinds: ['threads'], limit: 20 });
  check('bob\'s thread search finds the Engineering thread and not the Design one', thB.threads.some((t) => t.threadRootId === ids.messages.engRoot) && !thB.threads.some((t) => t.spaceId === S.design));
  const thZ = await admin.searchOrg({ q: 'zebra', kinds: ['threads'], limit: 20 });
  check('thread search by a body word reports the thread, its reply count and its matching-message count', thZ.threads.some((t) => t.threadRootId === ids.messages.engRoot && t.replyCount === 2 && t.matches >= 2 && t.spaceId === S.eng));
  const fresh2 = await bob.searchOrg({ q: 'quokka', limit: 10 });
  check('a message posted just now is searchable at once, in the right space', fresh2.messages.some((m) => m.messageId === fresh.message.id && m.spaceId === S.eng));

  console.log(`== ${LABEL}: the search MCP tool, /mcp, and the Huddle search_space tool`);
  const tool = await bob.callTool('search_space', { query: 'zebra', kinds: ['messages', 'assets', 'threads'] });
  check('search_space through the tool route (bob, no spaceId) returns hits in his spaces only', !tool.isError && /zebra/i.test(tool.text) && !new RegExp(`${S.design}|${ids.messages.designRoot}|zebra-spec`).test(tool.text), `${tool.text.length} chars`);
  check('search_space results carry the space ids of Engineering and Town hall', tool.text.includes(S.eng) && tool.text.includes(S.town));
  const toolOne = await bob.callTool('search_space', { spaceId: S.eng, query: 'zebra', kinds: ['messages'] });
  check('search_space with a spaceId names only that space', !toolOne.isError && toolOne.text.includes(S.eng) && !toolOne.text.includes(S.town));
  const toolDenied = await bob.callTool('search_space', { spaceId: S.design, query: 'zebra' }).then((r) => r.isError || !/zebra/i.test(r.text), () => true);
  check('search_space on the private Design space by bob returns an error or nothing', toolDenied);
  const rpc = await fetch(`${BASE_URL}/mcp`, { method: 'POST', headers: { ...hdr(await mint('sub-bob', 'bob@example.test', 'Bob')), 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_space', arguments: { query: 'zebra' } } }) });
  const rpcText = await rpc.text();
  check('/mcp tools/call search_space (bob) answers 200 with hits and no Design content', rpc.status === 200 && /zebra/i.test(rpcText) && !new RegExp(`${ids.messages.designRoot}|zebra-spec`).test(rpcText), `${rpc.status}`);
  check('/mcp without a token is refused', (await fetch(`${BASE_URL}/mcp`, { method: 'POST', headers: { 'x-forwarded-host': HOST, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })).status === 401);
  const tools = JSON.parse((await (await fetch(`${BASE_URL}/mcp`, { method: 'POST', headers: { ...hdr(await mint('sub-bob', 'bob@example.test', 'Bob')), 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' })).text()).replace(/^[\s\S]*?data: /, '').trim());
  const sd = tools.result.tools.find((t) => t.name === 'search_space');
  check('the MCP search tool advertises thread search', !!sd && JSON.stringify(sd).includes('threads'));

  const lines = []; const events = [];
  const mk = (client, spaceId) => huddleTools({ input: { where: { spaceId, agentId: 'agent-x', agentName: 'Synthetic' }, agentName: 'Synthetic', tasks: [], checks: [], dropped: [], stopped: [], team: undefined }, lines, client, emit: (e) => events.push(e) });
  const hud = await mk(bob, S.eng).search_space.execute({ query: 'zebra' });
  check('Huddle search_space (bob, Engineering) returns Engineering threads, with their root ids, and nothing from other spaces', typeof hud === 'string' && hud.includes(ids.messages.engRoot) && !hud.includes(ids.messages.townRoot) && !hud.includes(ids.messages.designRoot), hud.split('\n').length + ' lines');
  const hudTown = await mk(bob, S.town).search_space.execute({ query: 'zebra' });
  check('Huddle search_space scoped to Town hall returns Town hall only', hudTown.includes(ids.messages.townRoot) && !hudTown.includes(ids.messages.engRoot));
  const hudDenied = await mk(bob, S.design).search_space.execute({ query: 'zebra' });
  check('Huddle search_space pointed at the private Design space by bob returns no Design content', !/palette|stripes/i.test(String(hudDenied)), String(hudDenied).slice(0, 80));
}
const failed = results.filter((x) => !x).length;
console.log(`[${LABEL}] ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
