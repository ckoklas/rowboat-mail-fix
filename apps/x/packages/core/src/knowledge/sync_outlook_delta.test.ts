import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WorkDir is read at module load, so set it before the dynamic imports in boot().
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-outlook-delta-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

vi.mock('./classify_thread.js', () => ({
  // sync_outlook's sweeps also import these; a factory mock that lacks them makes the sweep throw (and be swallowed).
  classifierPausedUntil: async () => null,
  shouldStopRetryingDeferred: () => false,
  classifyThread: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })),
}));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: {
    log: vi.fn(async () => undefined),
    startRun: vi.fn(async () => ({ service: 'outlook', runId: 'r', startedAt: Date.now() })),
  },
}));

const STATE_FILE = path.join(WORKDIR, 'outlook_sync', 'sync_state.json');
const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const INIT = '/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft';
const page = (n: number) => `${G}?$skiptoken=SYN${n}`;
const TERMINAL = `${G}?$deltatoken=TERM`;
const FULL_LIST = '/me/messages?$top=100';

type Handler = () => unknown;
interface Msg { id: string; conversationId: string; isDraft?: boolean; isRead?: boolean; modified?: string; body?: string }

let delta: Map<string, Handler>;
let mailbox: Msg[];
let requested: string[];
let convFetch: ((conv: string) => void) | null;
let GraphErrorCtor: new (message: string, status: number) => Error;
let performSync: () => Promise<void>;

const wire = (m: Msg) => ({
  id: m.id, conversationId: m.conversationId, parentFolderId: 'inbox-id', isRead: m.isRead ?? false,
  isDraft: m.isDraft ?? false, receivedDateTime: '2026-12-01T09:00:00Z', lastModifiedDateTime: m.modified ?? '2026-12-01T10:00:00Z',
  subject: `S ${m.conversationId}`, from: { emailAddress: { name: 'A', address: 'a@example.test' } },
  toRecipients: [], ccRecipients: [], hasAttachments: false, bodyPreview: 'p',
  body: { contentType: 'text', content: m.body ?? `body ${m.id}` },
});

function route(url: string): unknown {
  requested.push(url);
  const handler = delta.get(url);
  if (handler) return handler();
  const u = decodeURIComponent(url);
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: `${u.split('/')[3].split('?')[0]}-id` };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  const one = u.match(/^\/me\/messages\/([^?]+)\?\$select=conversationId,isDraft$/);
  if (one) {
    const found = mailbox.find((m) => m.id === decodeURIComponent(one[1]));
    if (!found) throw new GraphErrorCtor('Graph request failed (404)', 404);
    return { id: found.id, conversationId: found.conversationId, isDraft: found.isDraft ?? false };
  }
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) {
    convFetch?.(conv[1]);
    return { value: mailbox.filter((m) => m.conversationId === conv[1]).map(wire) };
  }
  if (u.startsWith('/me/messages?') || u.startsWith('/me/mailFolders/inbox/messages?')) return { value: mailbox.map(wire) };
  throw new Error(`unscripted Graph request: ${u}`);
}

/**
 * Load the sync module against the shared WorkDir. `fresh` resets the module
 * registry first — a process restart (all module-level state is lost); the
 * import graph is large, so ordinary tests reuse the loaded modules.
 */
async function load(fresh = false): Promise<void> {
  if (fresh) vi.resetModules();
  const factory = await import('./outlook-client-factory.js');
  const sync = await import('./sync_outlook.js');
  const limiter = await import('./outlook-rate-limit.js');
  limiter.resetOutlookRateLimitForTests();
  GraphErrorCtor = factory.GraphError;
  performSync = sync.performSync;
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('synthetic-token');
  vi.spyOn(factory.OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
}
const boot = () => load(false);
const restart = () => load(true);

interface PersistedState {
  deltaLink?: string;
  delta_init?: { next_link?: string; delta_link?: string; failures?: number; retry_after?: string };
  pending_conversations?: Record<string, { attempts: number }>;
}
const state = (): PersistedState => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) : {});
/** Move the (Date-only) fake clock forward, e.g. past a backoff deadline. */
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
const deltaCalls = () => requested.filter((u) => u.includes('messages/delta') || u.includes('$skiptoken') || u.includes('$deltatoken'));
const fullListCalls = () => requested.filter((u) => u.startsWith(FULL_LIST) && u.includes('orderby'));
const throwGraph = (status: number) => () => { throw new GraphErrorCtor(`Graph request failed (${status})`, status); };

function scriptInit(pages: number, opts: { empty?: number[] } = {}): void {
  delta.set(INIT, () => ({ value: [{ id: 'x' }], '@odata.nextLink': page(1) }));
  for (let i = 1; i < pages; i++) {
    delta.set(page(i), () => ({ value: opts.empty?.includes(i) ? [] : [{ id: `x${i}` }], '@odata.nextLink': page(i + 1) }));
  }
  delta.set(page(pages), () => ({ value: [], '@odata.deltaLink': TERMINAL }));
}

describe('Outlook delta initialization', () => {
  beforeEach(async () => {
    fs.rmSync(path.join(WORKDIR, 'outlook_sync'), { recursive: true, force: true });
    fs.rmSync(path.join(WORKDIR, 'gmail_sync'), { recursive: true, force: true });
    fs.rmSync(path.join(WORKDIR, 'inbox_lists'), { recursive: true, force: true });
    delta = new Map();
    mailbox = [{ id: 'm1', conversationId: 'c1' }, { id: 'm2', conversationId: 'c2' }];
    requested = [];
    convFetch = null;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['Date'] });
    await boot();
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('single page: persists the terminal cursor, then syncs incrementally with no repeated full sync', async () => {
    delta.set(INIT, () => ({ value: [{ id: 'x' }], '@odata.deltaLink': TERMINAL }));
    delta.set(TERMINAL, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    await performSync();
    expect(state().deltaLink).toBe(TERMINAL);
    expect(state().delta_init).toBeUndefined();
    expect(fullListCalls()).toHaveLength(1);

    for (let i = 0; i < 5; i++) await performSync();
    expect(fullListCalls()).toHaveLength(1); // never again
    expect(deltaCalls().filter((u) => u === TERMINAL).length).toBeGreaterThanOrEqual(5);
    expect(deltaCalls().filter((u) => u === INIT)).toHaveLength(1);
  });

  it('multi-page with an empty intermediate page: follows every continuation unmodified', async () => {
    scriptInit(3, { empty: [1] });
    await performSync();
    expect(deltaCalls()).toEqual([INIT, page(1), page(2), page(3)]);
    expect(state().deltaLink).toBe(TERMINAL);
  });

  it('never uses $deltatoken=latest (undocumented for Outlook messages)', async () => {
    scriptInit(1);
    await performSync();
    expect(requested.some((u) => u.includes('deltatoken=latest'))).toBe(false);
  });

  it('captures the cursor BEFORE the backfill, so changes made during the backfill are replayed', async () => {
    scriptInit(1);
    // A reply lands while the backfill is fetching conversations.
    convFetch = (conv) => {
      if (conv === 'c1' && !mailbox.some((m) => m.id === 'late')) {
        mailbox.push({ id: 'late', conversationId: 'c1', body: 'arrived during backfill', modified: '2026-12-01T11:00:00Z' });
      }
    };
    await performSync();
    const firstFullList = requested.findIndex((u) => u.startsWith(FULL_LIST) && u.includes('orderby'));
    const lastDeltaPage = requested.lastIndexOf(page(1));
    expect(lastDeltaPage).toBeGreaterThanOrEqual(0);
    expect(lastDeltaPage).toBeLessThan(firstFullList); // cursor first, backfill second

    // The first incremental round reports it, and it is mirrored.
    convFetch = null;
    delta.set(TERMINAL, () => ({ value: [wire(mailbox.find((m) => m.id === 'late')!)], '@odata.deltaLink': TERMINAL }));
    await performSync();
    const mirror = fs.readFileSync(path.join(WORKDIR, 'gmail_sync', 'c1.md'), 'utf-8');
    expect(mirror).toContain('arrived during backfill');
  });

  it('missing terminal link is incomplete initialization: no cursor, bounded backoff, no request storm', async () => {
    delta.set(INIT, () => ({ value: [] })); // neither nextLink nor deltaLink
    await performSync();
    expect(state().deltaLink).toBeUndefined();
    expect(state().delta_init?.failures).toBe(1);
    expect(Date.parse(state().delta_init?.retry_after ?? '')).toBeGreaterThan(Date.now());
    expect(fullListCalls()).toHaveLength(0); // no backfill reported as success

    const before = requested.length;
    await performSync();
    await performSync();
    expect(requested.length).toBe(before); // backing off: zero Graph requests
  });

  it('rejects a continuation on a foreign host without sending it a request', async () => {
    delta.set(INIT, () => ({ value: [], '@odata.nextLink': 'https://evil.example.test/v1.0/steal?$skiptoken=x' }));
    await performSync();
    expect(requested.some((u) => u.includes('evil.example.test'))).toBe(false);
    expect(state().deltaLink).toBeUndefined();
    expect(state().delta_init?.failures).toBe(1);
  });

  it('rejects a cyclic continuation instead of looping', async () => {
    delta.set(INIT, () => ({ value: [], '@odata.nextLink': page(1) }));
    delta.set(page(1), () => ({ value: [], '@odata.nextLink': page(2) }));
    delta.set(page(2), () => ({ value: [], '@odata.nextLink': page(1) }));
    await performSync();
    expect(state().deltaLink).toBeUndefined();
    expect(deltaCalls().length).toBeLessThanOrEqual(4);
  });

  it('HTTP 429 during initialization keeps the checkpoint and does not burn the failure budget', async () => {
    delta.set(INIT, () => ({ value: [], '@odata.nextLink': page(1) }));
    delta.set(page(1), throwGraph(429));
    await performSync();
    expect(state().delta_init?.next_link).toBe(page(1));
    expect(state().delta_init?.failures).toBeUndefined();
    expect(state().deltaLink).toBeUndefined();
  });

  it('HTTP 401 during initialization records no failure and no cursor', async () => {
    delta.set(INIT, throwGraph(401));
    await performSync();
    expect(state().deltaLink).toBeUndefined();
    expect(state().delta_init?.failures).toBeUndefined();
  });

  it('interrupted initialization resumes from the checkpoint after a restart', async () => {
    delta.set(INIT, () => ({ value: [], '@odata.nextLink': page(1) }));
    delta.set(page(1), () => ({ value: [], '@odata.nextLink': page(2) }));
    delta.set(page(2), () => { throw new Error('socket hang up'); }); // network failure mid-walk
    await performSync();
    expect(state().delta_init?.next_link).toBe(page(2));
    expect(state().delta_init?.failures).toBe(1);

    // Restart the process and let the backoff elapse.
    vi.restoreAllMocks();
    await restart();
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state(), delta_init: { ...state().delta_init, retry_after: undefined } }));
    requested = [];
    delta.set(page(2), () => ({ value: [], '@odata.nextLink': page(3) }));
    delta.set(page(3), () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    await performSync();
    expect(deltaCalls()).toEqual([page(2), page(3)]); // did NOT restart from page 1
    expect(state().deltaLink).toBe(TERMINAL);
  });

  it('a resumed continuation Graph rejects (410) restarts initialization once', async () => {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ delta_init: { phase: 'enumerating', next_link: page(7), pages: 7, started_at: '2026-12-01T00:00:00Z' } }));
    delta.set(page(7), throwGraph(410));
    delta.set(INIT, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    await performSync();
    expect(deltaCalls()).toEqual([page(7), INIT]);
    expect(state().deltaLink).toBe(TERMINAL);
  });

  it('a crash after capturing the cursor but before the backfill finished resumes the backfill, not the enumeration', async () => {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ delta_init: { phase: 'backfill', delta_link: TERMINAL, pages: 4, started_at: '2026-12-01T00:00:00Z' } }));
    await performSync();
    expect(deltaCalls()).toEqual([]); // no re-enumeration
    expect(fullListCalls()).toHaveLength(1);
    expect(state().deltaLink).toBe(TERMINAL);
    expect(state().delta_init).toBeUndefined();
  });

  it('cursor persistence failure is not reported as completion and recovers on the next cycle', async () => {
    delta.set(INIT, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    const realRename = fs.renameSync.bind(fs);
    const rename = vi.spyOn(fs, 'renameSync');
    let calls = 0;
    rename.mockImplementation((from, to) => {
      // Only state-file writes count (other code may also write-then-rename, e.g. email mirrors).
      if (String(to).endsWith('sync_state.json')) {
        calls++;
        // 1st state write = cursor captured (phase 'backfill'); 2nd = the promotion, which fails.
        if (calls === 2) throw new Error('ENOSPC: no space left on device');
      }
      realRename(from, to);
    });
    await performSync();
    rename.mockRestore();
    expect(state().deltaLink).toBeUndefined(); // not usable yet
    expect(state().delta_init?.delta_link).toBe(TERMINAL); // captured cursor retained

    // Backoff blocks an immediate retry (no storm)…
    requested = [];
    await performSync();
    expect(requested).toEqual([]);
    // …and once it elapses the captured cursor is promoted by re-running the backfill only.
    advance(2 * 60_000);
    await performSync();
    expect(state().deltaLink).toBe(TERMINAL);
    expect(deltaCalls().filter((u) => u === INIT)).toHaveLength(0); // no re-enumeration
  });

  it('state written by an older build (no optional fields) still works', async () => {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ deltaLink: TERMINAL, last_sync: new Date().toISOString() }));
    // inbox_lists/ must be non-empty or the existing "cache missing" full-sync path runs.
    fs.mkdirSync(path.join(WORKDIR, 'inbox_lists'), { recursive: true });
    fs.writeFileSync(path.join(WORKDIR, 'inbox_lists', 'seed.json'), '{}');
    delta.set(TERMINAL, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    await performSync();
    expect(fullListCalls()).toHaveLength(0);
    expect(state().deltaLink).toBe(TERMINAL);
  });

  it('REPRO of the production loop: Graph answers $deltatoken=latest with a paged first response — the old code re-ran a full sync every cycle', async () => {
    // What the incident is consistent with: the unsupported parameter is
    // ignored and the response is an ordinary first page (nextLink, no deltaLink).
    delta.set('/me/mailFolders/inbox/messages/delta?$deltatoken=latest', () => ({ value: [{ id: 'x' }], '@odata.nextLink': page(1) }));
    scriptInit(2);
    delta.set(TERMINAL, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    for (let cycle = 0; cycle < 5; cycle++) await performSync();
    // Corrected behaviour: exactly one full backfill across five cycles.
    expect(fullListCalls()).toHaveLength(1);
  });

  it('a persisted non-Graph delta link is discarded, never requested', async () => {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ deltaLink: 'https://evil.example.test/x?$deltatoken=1', last_sync: new Date().toISOString() }));
    delta.set(INIT, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    await performSync();
    expect(requested.some((u) => u.includes('evil.example.test'))).toBe(false);
    expect(state().deltaLink).toBe(TERMINAL);
  });
});

describe('Outlook incremental sync', () => {
  beforeEach(async () => {
    fs.rmSync(path.join(WORKDIR, 'outlook_sync'), { recursive: true, force: true });
    fs.rmSync(path.join(WORKDIR, 'gmail_sync'), { recursive: true, force: true });
    fs.rmSync(path.join(WORKDIR, 'inbox_lists'), { recursive: true, force: true });
    delta = new Map();
    mailbox = [{ id: 'm1', conversationId: 'c1' }, { id: 'm2', conversationId: 'c2' }];
    requested = [];
    convFetch = null;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['Date'] });
    await boot();
    delta.set(INIT, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    delta.set(TERMINAL, () => ({ value: [], '@odata.deltaLink': TERMINAL }));
    await performSync(); // initialize
    requested = [];
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const mirror = (c: string) => path.join(WORKDIR, 'gmail_sync', `${c}.md`);

  it('drafts and removed items are ignored; duplicate/replayed messages in one conversation sync it once', async () => {
    delta.set(TERMINAL, () => ({
      value: [
        wire({ id: 'm1', conversationId: 'c1' }), wire({ id: 'm1', conversationId: 'c1' }),
        wire({ id: 'd', conversationId: 'c-draft', isDraft: true }),
        { id: 'gone', '@removed': { reason: 'deleted' } },
      ],
      '@odata.deltaLink': TERMINAL,
    }));
    await performSync();
    const convFetches = requested.filter((u) => decodeURIComponent(u).includes("conversationId eq"));
    expect(convFetches).toHaveLength(1);
    expect(decodeURIComponent(convFetches[0])).toContain("'c1'");
  });

  it('delta chain across pages is followed and its terminal link persisted', async () => {
    const NEXT = `${G}?$deltatoken=TERM2`;
    delta.set(TERMINAL, () => ({ value: [wire({ id: 'm1', conversationId: 'c1' })], '@odata.nextLink': page(1) }));
    delta.set(page(1), () => ({ value: [], '@odata.nextLink': page(2) }));
    delta.set(page(2), () => ({ value: [wire({ id: 'm2', conversationId: 'c2' })], '@odata.deltaLink': NEXT }));
    await performSync();
    expect(state().deltaLink).toBe(NEXT);
  });

  it('HTTP 410 on the cursor falls back to re-initialization without losing the mailbox', async () => {
    delta.set(TERMINAL, throwGraph(410));
    const NEW = `${G}?$deltatoken=FRESH`;
    delta.set(INIT, () => ({ value: [], '@odata.deltaLink': NEW }));
    await performSync();
    expect(state().deltaLink).toBe(NEW);
    expect(fullListCalls()).toHaveLength(1);
  });

  it('a transient 503 on one conversation is recorded, the cursor advances, and the retry succeeds later', async () => {
    const NEXT = `${G}?$deltatoken=TERM3`;
    delta.set(TERMINAL, () => ({ value: [wire({ id: 'm1', conversationId: 'c1' })], '@odata.deltaLink': NEXT }));
    let failing = true;
    convFetch = (c) => { if (c === 'c1' && failing) throw new GraphErrorCtor('Graph request failed (503)', 503); };
    await performSync();
    expect(state().deltaLink).toBe(NEXT); // advanced…
    expect(state().pending_conversations?.c1.attempts).toBe(1); // …but the change is durably recorded

    // Not retried inside the same cycle, nor before its backoff elapses.
    failing = false;
    await performSync();
    expect(state().pending_conversations?.c1.attempts).toBe(1);
    advance(2 * 60_000);
    await performSync(); // retry pass
    expect(state().pending_conversations).toBeUndefined();
    expect(fs.existsSync(mirror('c1'))).toBe(true);
  });

  it('a conversation that keeps failing is NEVER dropped: fast retries are bounded, then it is kept for a slow daily retry', async () => {
    let reported = false;
    delta.set(TERMINAL, () => { const v = reported ? [] : [wire({ id: 'm1', conversationId: 'c1' })]; reported = true; return { value: v, '@odata.deltaLink': TERMINAL }; });
    let fetches = 0;
    convFetch = (c) => { if (c === 'c1') { fetches++; throw new GraphErrorCtor('Graph request failed (500)', 500); } };
    await performSync();
    for (let i = 0; i < 10; i++) { advance(16 * 60_000); await performSync(); }
    const entry = state().pending_conversations?.c1;
    expect(entry).toBeDefined(); // still recorded
    expect(entry).toMatchObject({ exhausted: true });
    expect(state().deltaLink).toBeDefined();
    const after = fetches;
    advance(60 * 60_000); await performSync();
    expect(fetches).toBe(after); // exhausted entries are not retried within the day
  });

  it('HTTP 429 mid-run does NOT advance the cursor (run-wide failure, whole batch retries)', async () => {
    const NEXT = `${G}?$deltatoken=TERM4`;
    delta.set(TERMINAL, () => ({ value: [wire({ id: 'm1', conversationId: 'c1' })], '@odata.deltaLink': NEXT }));
    convFetch = () => { throw new GraphErrorCtor('Graph request failed (429)', 429); };
    await performSync();
    expect(state().deltaLink).toBe(TERMINAL);
  });

  it('REGRESSION (review P0): a cursor whose rounds return only {id} still syncs replies, ignores drafts, skips deleted messages', async () => {
    mailbox.push({ id: 'reply1', conversationId: 'c1', body: 'a reply that only appears as an id', modified: '2026-12-01T12:00:00Z' });
    mailbox.push({ id: 'draft1', conversationId: 'c-draft', isDraft: true });
    const NEXT = `${G}?$deltatoken=IDONLY`;
    delta.set(TERMINAL, () => ({ value: [{ id: 'reply1' }, { id: 'draft1' }, { id: 'ghost' }], '@odata.deltaLink': NEXT }));
    await performSync();
    expect(fs.readFileSync(mirror('c1'), 'utf-8')).toContain('a reply that only appears as an id');
    expect(fs.existsSync(mirror('c-draft'))).toBe(false);
    expect(state().deltaLink).toBe(NEXT); // 404 for the deleted one did not block the cursor
  });

  it('an id-only item that cannot be resolved (5xx) does NOT advance the cursor', async () => {
    const NEXT = `${G}?$deltatoken=IDONLY2`;
    mailbox.push({ id: 'r2', conversationId: 'c2', body: 'x', modified: '2026-12-01T12:00:00Z' });
    delta.set(TERMINAL, () => ({ value: [{ id: 'r2' }], '@odata.deltaLink': NEXT }));
    delta.set('/me/messages/r2?$select=conversationId,isDraft', throwGraph(503));
    await performSync();
    expect(state().deltaLink).toBe(TERMINAL);
  });

  it('the init request selects the fields incremental rounds need (Graph encodes it into the token)', async () => {
    expect(INIT).toContain('conversationId');
    expect(INIT).toContain('isDraft');
  });

  it('a repeated/invalid continuation during an INCREMENTAL round re-initializes instead of wedging', async () => {
    const NEW = `${G}?$deltatoken=FRESH2`;
    delta.set(TERMINAL, () => ({ value: [], '@odata.nextLink': 'https://evil.example.test/x' }));
    delta.set(INIT, () => ({ value: [], '@odata.deltaLink': NEW }));
    await performSync();
    expect(state().deltaLink).toBe(NEW);
  });
});
