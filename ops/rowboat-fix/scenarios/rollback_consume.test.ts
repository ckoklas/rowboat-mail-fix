import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Scenario G (consumer). Runs on the UNMODIFIED upstream tree: it opens an
// isolated COPY of state produced by the corrected build. Fixtures come from
// ROLLBACK_IN (interrupted init + quota pause) and ROLLBACK_IN_DONE (completed).
const IN = process.env.ROLLBACK_IN as string;
const IN_DONE = process.env.ROLLBACK_IN_DONE as string;
const IN_PENDING = process.env.ROLLBACK_IN_PENDING as string;
const IN_COOLDOWN = process.env.ROLLBACK_IN_COOLDOWN as string;
const IN_BLOCKED = process.env.ROLLBACK_IN_BLOCKED as string;
const IN_RECOVERED = process.env.ROLLBACK_IN_RECOVERED as string;
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-rollback-consume-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { runMock } = vi.hoisted(() => ({ runMock: vi.fn() }));
vi.mock('./classify_thread.js', () => ({ classifyThread: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })) }));
vi.mock('../runtime/assembly/headless-app.js', () => ({ runWhenPossible: runMock, toolInputPaths: () => new Set<string>() }));
vi.mock('../models/defaults.js', async (orig) => ({ ...(await orig<typeof import('../models/defaults.js')>()), getKgModel: async () => ({ provider: 'codex', model: 'gpt-5.6-luna' }) }));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({ serviceLogger: { log: vi.fn(async () => undefined), startRun: vi.fn(async () => ({ service: 's', runId: 'r', startedAt: Date.now() })) } }));
vi.mock('./version_history.js', () => ({ commitAll: vi.fn(async () => undefined), initRepo: vi.fn(async () => undefined) }));
vi.mock('./sources/sync_slack.js', () => ({ syncSlackKnowledgeSources: vi.fn(async () => []) }));

const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const TERMINAL = `${G}?$deltatoken=TERM`;
const requested: string[] = [];
let deltaRound: unknown[] = [];
let fullListCalls = 0;
const oneMsg = (conv: string, received = '2026-12-01T09:00:00Z') => ({ id: `m-${conv}`, conversationId: conv, parentFolderId: 'inbox-id', isRead: false, isDraft: false, receivedDateTime: received, lastModifiedDateTime: '2026-12-01T10:00:00Z', subject: `S ${conv}`, from: { emailAddress: { name: 'A', address: 'a@example.test' } }, toRecipients: [], ccRecipients: [], hasAttachments: false, bodyPreview: 'p', body: { contentType: 'text', content: `body ${conv}` } });
let mailboxMsgs = ['conv-A', 'conv-B', 'conv-C'].map(oneMsg); // each test declares its mailbox; a conversation the fixture never had would be legitimately NEW mail
const route = (url: string): unknown => {
  requested.push(url);
  const u = decodeURIComponent(url);
  if (u.includes('deltatoken=latest')) return { value: [], '@odata.deltaLink': TERMINAL }; // base init request
  if (url === TERMINAL) return { value: deltaRound, '@odata.deltaLink': TERMINAL };
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) return { value: mailboxMsgs.filter((x) => x.conversationId === conv[1]) };
  if (u.startsWith('/me/messages?') && u.includes('orderby')) { fullListCalls++; return { value: mailboxMsgs }; }
  // The old build's recent-mail backfill filters SERVER-side on receivedDateTime.
  const since = u.match(/\$filter=receivedDateTime ge ([^&]+)/);
  if (since && u.startsWith('/me/messages?')) return { value: mailboxMsgs.filter((x) => Date.parse(x.receivedDateTime) >= Date.parse(since[1])) };
  if (u.startsWith('/me/messages?') || u.startsWith('/me/mailFolders/inbox/messages?')) return { value: mailboxMsgs };
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: 'x-id' };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  return { value: [] };
};

let performSync: () => Promise<void>;
let processAllSources: () => Promise<void>;
async function boot(from: string): Promise<void> {
  fs.rmSync(WORKDIR, { recursive: true, force: true });
  fs.cpSync(from, WORKDIR, { recursive: true }); // isolated COPY; the fixture is never modified
  // knowledge_graph_state.json keys files by ABSOLUTE path (production's work dir is
  // fixed, so that is stable there). Relocating the fixture must re-root those keys,
  // otherwise every file would look new — an artifact of the copy, not of rollback.
  const gs = path.join(WORKDIR, 'knowledge_graph_state.json');
  if (fs.existsSync(gs)) {
    const text = fs.readFileSync(gs, 'utf-8');
    const first = Object.keys(JSON.parse(text).processedFiles)[0];
    if (first) fs.writeFileSync(gs, text.split(first.slice(0, first.indexOf('/gmail_sync/'))).join(WORKDIR));
  }
  requested.length = 0;
  deltaRound = [];
  fullListCalls = 0;
  mailboxMsgs = ['conv-A', 'conv-B', 'conv-C'].map(oneMsg);
  runMock.mockReset().mockImplementation(async () => ({ turnId: 't', state: {}, outcome: { status: 'completed' }, summary: null }));
  vi.resetModules();
  const factory = await import('./outlook-client-factory.js');
  ({ performSync } = await import('./sync_outlook.js'));
  ({ processAllSources } = await import('./build_graph.js'));
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('synthetic-token');
  vi.spyOn(factory.OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
}
const readJson = (p: string) => JSON.parse(fs.readFileSync(path.join(WORKDIR, p), 'utf-8'));

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('rollback: the ORIGINAL build opens state written by the corrected build', () => {
  it('interrupted initialization + quota pause: everything stays readable; the old build simply re-initializes', async () => {
    await boot(IN);
    const stateBefore = readJson('outlook_sync/sync_state.json');
    expect(stateBefore.delta_init).toBeDefined(); // the new optional field is present…
    expect(stateBefore.deltaLink).toBeUndefined(); // …and no usable cursor yet
    await expect(performSync()).resolves.toBeUndefined(); // no crash on unknown fields
    // Old behaviour for "no cursor": initialize again (it does not read delta_init).
    expect(requested.some((u) => decodeURIComponent(u).includes('deltatoken=latest'))).toBe(true);
    // Unknown fields are carried along untouched, not dropped or corrupted.
    expect(readJson('outlook_sync/sync_state.json').delta_init.next_link).toBe(stateBefore.delta_init.next_link);
    await expect(processAllSources()).resolves.toBeUndefined();
    // Existing configuration, graph state and the new backoff file are plain JSON.
    expect(() => readJson('knowledge_graph_backoff.json')).not.toThrow(); // ignored by the old build
    expect(Object.keys(readJson('knowledge_graph_state.json')).length).toBeGreaterThan(0);
  });

  it('completed initialization: the old build continues incrementally from the persisted cursor', async () => {
    await boot(IN_DONE);
    expect(readJson('outlook_sync/sync_state.json').deltaLink).toBe(TERMINAL);
    await performSync();
    expect(requested.some((u) => u === TERMINAL)).toBe(true); // delta sync, not a new full sync
    expect(requested.some((u) => decodeURIComponent(u).includes('deltatoken=latest'))).toBe(false);
    await processAllSources();
    // Already-processed mirrors are not requeued by the old build either.
    expect(runMock).not.toHaveBeenCalled();
  });
});

// Backward-READABLE is not the same as operationally CORRECT. Each case states what the
// original build actually does with state the corrected build left behind.
describe('rollback matrix: what the ORIGINAL build does with each corrected-build state', () => {
  it('pending conversation OLDER than 2 days: readable and cursor continues, but the old build never retries it on its own; a mailbox-side nudge recovers it', async () => {
    await boot(IN_PENDING);
    mailboxMsgs = [...['conv-A', 'conv-B', 'conv-C'].map((c) => oneMsg(c)), oneMsg('conv-P', new Date(Date.now() - 10 * 86_400_000).toISOString())]; // exists on the server, older than the old build's 2-day recent backfill
    const before = readJson('outlook_sync/sync_state.json');
    expect(before.pending_conversations['conv-P']).toBeDefined();
    deltaRound = [{ id: 'm-conv-A', conversationId: 'conv-A', isDraft: false }]; // the {id,conversationId,isDraft} shape the new cursor returns
    for (let i = 0; i < 3; i++) await performSync();
    expect(requested.some((u) => u === TERMINAL)).toBe(true); // continues incrementally
    expect(fs.existsSync(path.join(WORKDIR, 'gmail_sync', 'conv-P.md'))).toBe(false); // NOT recovered by the old build
    expect(readJson('outlook_sync/sync_state.json').pending_conversations['conv-P']).toBeDefined(); // carried, inert

    // Targeted recovery for the ORIGINAL build alone (docs F, procedure B): nudge the conversation from the
    // mailbox side (e.g. flag/unflag it) so it re-enters the delta. No cursor deletion, no other file touched.
    const cursor = readJson('outlook_sync/sync_state.json').deltaLink;
    const others = ['conv-A', 'conv-B', 'conv-C'].map((c) => fs.readFileSync(path.join(WORKDIR, 'gmail_sync', `${c}.md`), 'utf-8'));
    deltaRound = [{ id: 'm-conv-P', conversationId: 'conv-P', isDraft: false }];
    await performSync();
    expect(fs.existsSync(path.join(WORKDIR, 'gmail_sync', 'conv-P.md'))).toBe(true); // recovered, whatever its age
    expect(readJson('outlook_sync/sync_state.json').deltaLink).toBe(cursor); // cursor untouched
    expect(['conv-A', 'conv-B', 'conv-C'].map((c) => fs.readFileSync(path.join(WORKDIR, 'gmail_sync', `${c}.md`), 'utf-8'))).toEqual(others);
    expect(fullListCalls).toBe(0); // and no full sync was needed
  });

  it('pending conversation from the LAST 2 DAYS: the old build\'s own recent-mail backfill re-mirrors it, no intervention needed', async () => {
    await boot(IN_PENDING);
    mailboxMsgs = [...['conv-A', 'conv-B', 'conv-C'].map((c) => oneMsg(c)), oneMsg('conv-P', new Date().toISOString())];
    await performSync();
    expect(fs.existsSync(path.join(WORKDIR, 'gmail_sync', 'conv-P.md'))).toBe(true);
  });

  it('after the corrected build drained the recorded conversations (procedure A), the ORIGINAL build reads the result and requeues nothing already processed', async () => {
    await boot(IN_RECOVERED);
    const st = readJson('outlook_sync/sync_state.json');
    expect(st.pending_conversations).toBeUndefined();
    expect(fs.existsSync(path.join(WORKDIR, 'gmail_sync', 'conv-P.md'))).toBe(true);
    mailboxMsgs = ['conv-A', 'conv-B', 'conv-C', 'conv-P'].map((c) => oneMsg(c));
    await performSync();
    expect(requested.some((u) => u === TERMINAL)).toBe(true); // incremental, from the preserved cursor
    expect(fullListCalls).toBe(0);
    await processAllSources();
    // Only the recovered conversation is NEW to the graph (legitimately); the three processed emails are not requeued.
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(runMock.mock.calls[0][0])).toContain('conv-P');
  });

  it('cooldown recorded + processed mail: state is intact, but the old build ignores the pause (keep ingestion paused)', async () => {
    await boot(IN_COOLDOWN);
    expect(Object.keys(readJson('knowledge_graph_state.json').processedFiles)).toHaveLength(1); // legitimately processed information retained
    expect(readJson('knowledge_graph_backoff.json').cooldowns).toBeDefined();
    runMock.mockReset().mockImplementation(async () => { throw new Error('Failed [status 429 — {"error":{"message":"usage limit"}}]'); });
    for (let i = 0; i < 3; i++) await processAllSources();
    expect(runMock.mock.calls.length).toBeGreaterThan(1); // the ORIGINAL retry storm: it does not honor the new pause file
  });

  it('blocked inbox: readable; the old build just runs its own (broken) initialization again', async () => {
    await boot(IN_BLOCKED);
    expect(readJson('outlook_sync/sync_state.json').delta_init.blocked).toBeDefined();
    await expect(performSync()).resolves.toBeUndefined();
    expect(requested.some((u) => decodeURIComponent(u).includes('deltatoken=latest'))).toBe(true);
    expect(readJson('outlook_sync/sync_state.json').delta_init.blocked).toBeDefined(); // carried untouched
  });
});
