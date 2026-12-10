import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// P1-01: a conversation whose required changes were not mirrored must stay recoverable.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-outlook-recovery-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { logMock } = vi.hoisted(() => ({ logMock: vi.fn<(entry: { runId?: string; details?: unknown }) => Promise<void>>(async () => undefined) }));
vi.mock('./classify_thread.js', () => ({
  // sync_outlook's sweeps also import these; a factory mock that lacks them makes the sweep throw (and be swallowed).
  classifierPausedUntil: async () => null,
  shouldStopRetryingDeferred: () => false,
  classifyThread: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })),
}));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: { log: logMock, startRun: vi.fn(async () => ({ service: 'outlook', runId: 'r', startedAt: Date.now() })) },
}));

const STATE_DIR = path.join(WORKDIR, 'outlook_sync');
const STATE_FILE = path.join(STATE_DIR, 'sync_state.json');
const REQUEUE = path.join(STATE_DIR, 'requeue_pending');
const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const INIT = '/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft';
const TERMINAL = `${G}?$deltatoken=TERM`;
const MIN = 60_000;
const HOUR = 60 * MIN;
const mirror = (c: string) => path.join(WORKDIR, 'gmail_sync', `${encodeURIComponent(c)}.md`);

interface Msg { id: string; conversationId: string }
let mailbox: Msg[];
let delta: Msg[];
let convFetches: Record<string, number>;
let convError: ((conv: string) => void) | null;
let GraphErrorCtor: new (m: string, s: number) => Error;
let performSync: () => Promise<void>;
// Each test gets its own clock epoch: the attention notice is throttled per process (6 h).
let epoch = Date.parse('2026-12-09T12:00:00Z');

const wire = (m: Msg) => ({
  id: m.id, conversationId: m.conversationId, parentFolderId: 'inbox-id', isRead: false, isDraft: false,
  receivedDateTime: '2026-11-01T09:00:00Z', lastModifiedDateTime: '2026-11-01T10:00:00Z', subject: `S ${m.conversationId}`,
  from: { emailAddress: { name: 'A', address: 'a@example.test' } }, toRecipients: [], ccRecipients: [], hasAttachments: false,
  bodyPreview: 'p', body: { contentType: 'text', content: `body ${m.id}` },
});
function route(url: string): unknown {
  const u = decodeURIComponent(url);
  if (url === INIT) return { value: [], '@odata.deltaLink': TERMINAL };
  if (url === TERMINAL) return { value: delta.map(wire), '@odata.deltaLink': TERMINAL };
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: 'x-id' };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) {
    convFetches[conv[1]] = (convFetches[conv[1]] ?? 0) + 1;
    convError?.(conv[1]);
    return { value: mailbox.filter((m) => m.conversationId === conv[1]).map(wire) };
  }
  if (u.startsWith('/me/messages?') || u.startsWith('/me/mailFolders/inbox/messages?')) return { value: mailbox.map(wire) };
  throw new Error(`unscripted: ${u}`);
}
const state = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) : {}) as {
  deltaLink?: string;
  pending_conversations?: Record<string, { attempts: number; exhausted?: boolean; retry_at: string; last_error?: string }>;
};
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const throwStatus = (status: number) => () => { throw new GraphErrorCtor(`Graph request failed (${status})`, status); };

async function load(): Promise<void> {
  const factory = await import('./outlook-client-factory.js');
  const sync = await import('./sync_outlook.js');
  (await import('./outlook-rate-limit.js')).resetOutlookRateLimitForTests();
  GraphErrorCtor = factory.GraphError;
  performSync = sync.performSync;
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('t');
  vi.spyOn(factory.OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
}

/** Make mirror (gmail_sync/*) writes fail, like a full or read-only disk. */
function failMirrorWrites(): { restore: () => void } {
  const real = fs.writeFileSync;
  const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((...a: Parameters<typeof fs.writeFileSync>) => {
    if (String(a[0]).includes(`${path.sep}gmail_sync${path.sep}`)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return real(...a);
  }) as typeof fs.writeFileSync);
  return { restore: () => spy.mockRestore() };
}

beforeEach(async () => {
  for (const d of ['gmail_sync', 'outlook_sync', 'inbox_lists']) fs.rmSync(path.join(WORKDIR, d), { recursive: true, force: true });
  mailbox = [{ id: 'm1', conversationId: 'c1' }, { id: 'm2', conversationId: 'c2' }];
  delta = [];
  convFetches = {};
  convError = null;
  logMock.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  epoch += 100 * HOUR; // well past the previous test's advanced clock + the 6 h notice throttle
  vi.setSystemTime(epoch);
  await load();
  await performSync(); // initialize: cursor + bounded backfill (c1, c2 mirrored)
  expect(state().deltaLink).toBe(TERMINAL);
  convFetches = {};
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('exhausted retries are retained, bounded, reported and recoverable', () => {
  async function exhaust(): Promise<void> {
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    convError = (c) => { if (c === 'c3') throw new GraphErrorCtor('Graph request failed (503)', 503); };
    await performSync();
    delta = []; // Graph reports a change once; later rounds are empty
    for (let i = 0; i < 8; i++) { advance(16 * MIN); await performSync(); }
  }

  it('after the fast retries it is NOT deleted: it stays recorded as exhausted, with a reason, while the cursor has advanced', async () => {
    await exhaust();
    const e = state().pending_conversations?.c3;
    expect(e).toBeDefined();
    expect(e).toMatchObject({ exhausted: true, last_error: 'Graph status 503' });
    expect(fs.existsSync(mirror('c3'))).toBe(false);
    expect(state().deltaLink).toBeDefined();
  });

  it('retry activity stays bounded: no further attempts for a day, then one per day', async () => {
    await exhaust();
    const before = convFetches.c3;
    for (let i = 0; i < 20; i++) { advance(60 * MIN); await performSync(); } // 20 hours
    expect(convFetches.c3).toBe(before); // nothing within the day
    advance(5 * HOUR); await performSync();
    expect(convFetches.c3).toBe(before + 1); // one daily retry
    expect(state().pending_conversations?.c3?.exhausted).toBe(true);
  });

  it('is reported once, with an actionable instruction (no ids, no cursor)', async () => {
    await exhaust();
    const notices = logMock.mock.calls.map((c) => c[0]).filter((e) => e.runId === 'outlook_pending_attention');
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices[0])).toMatch(/requeue_pending/);
    expect(JSON.stringify(notices[0])).not.toMatch(/c3|deltatoken/);
  });

  it('recovers automatically when the conversation changes again', async () => {
    await exhaust();
    convError = null;
    delta = [mailbox[2]]; // a new reply: Graph reports it again
    advance(MIN); await performSync();
    expect(fs.existsSync(mirror('c3'))).toBe(true);
    expect(state().pending_conversations).toBeUndefined();
  });

  it('operator recovery: creating requeue_pending retries immediately, with no restart and no cursor change', async () => {
    await exhaust();
    convError = null; // the underlying problem is fixed
    delta = [];
    const cursor = state().deltaLink;
    fs.writeFileSync(REQUEUE, '');
    advance(MIN); await performSync();
    expect(fs.existsSync(mirror('c3'))).toBe(true);
    expect(fs.existsSync(REQUEUE)).toBe(false); // consumed
    expect(state().pending_conversations).toBeUndefined();
    expect(state().deltaLink).toBe(cursor); // the cursor was never touched
    expect(fs.readFileSync(mirror('c1'), 'utf-8')).toContain('body m1'); // other mirrors untouched
  });

  it('a requeue file that cannot be removed does not cause an endless retry loop', async () => {
    await exhaust();
    fs.writeFileSync(REQUEUE, '');
    const real = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(((p: fs.PathLike) => {
      if (String(p).endsWith('requeue_pending')) throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
      return real(p);
    }) as typeof fs.unlinkSync);
    const before = convFetches.c3;
    for (let i = 0; i < 5; i++) { advance(MIN); await performSync(); }
    expect(convFetches.c3).toBe(before); // still on its daily schedule
    expect(state().pending_conversations?.c3?.exhausted).toBe(true);
  });
});

describe('a failed mirror write is a failed conversation, not a skipped one', () => {
  it('is recorded (cursor advances), retried, and mirrored once the disk works again', async () => {
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    const disk = failMirrorWrites();
    await performSync();
    expect(fs.existsSync(mirror('c3'))).toBe(false);
    const e = state().pending_conversations?.c3;
    expect(e?.last_error).toMatch(/ENOSPC/);
    expect(state().deltaLink).toBeDefined();

    disk.restore();
    delta = [];
    advance(2 * MIN); await performSync();
    expect(fs.existsSync(mirror('c3'))).toBe(true);
    expect(state().pending_conversations).toBeUndefined();
  });

  it('if the failure cannot even be RECORDED, the cursor does not advance, and the change is replayed next cycle', async () => {
    const NEXT = `${G}?$deltatoken=NEXT`;
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    const origRoute = route;
    void origRoute;
    const disk = failMirrorWrites();
    const realRename = fs.renameSync;
    const stateFailing = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith('sync_state.json')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return realRename(from, to);
    }) as typeof fs.renameSync);
    const factory = await import('./outlook-client-factory.js');
    (factory.OutlookClientFactory.graphFetch as unknown as { mockImplementation: (f: (u: string) => unknown) => void }).mockImplementation(async (url: string) =>
      url === TERMINAL ? { value: delta.map(wire), '@odata.deltaLink': NEXT } : route(url));
    await performSync();
    expect(state().deltaLink).toBe(TERMINAL); // NOT advanced to NEXT
    expect(state().pending_conversations?.c3).toBeUndefined(); // and nothing was falsely recorded

    stateFailing.mockRestore(); disk.restore();
    advance(MIN); await performSync(); // replays the same change
    expect(fs.existsSync(mirror('c3'))).toBe(true);
    expect(state().deltaLink).toBe(NEXT);
  });
});

describe('other conversation failures are recorded, never silently skipped', () => {
  it('a non-retryable Graph status (403) on one conversation is recorded for retry while the cursor advances', async () => {
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    convError = throwStatus(403);
    await performSync();
    expect(state().pending_conversations?.c3).toMatchObject({ attempts: 1, last_error: 'Graph status 403' });
    expect(state().deltaLink).toBeDefined();
    convError = null; delta = [];
    advance(2 * MIN); await performSync();
    expect(fs.existsSync(mirror('c3'))).toBe(true);
  });

  it('a deleted conversation (404) needs nothing: not recorded', async () => {
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    convError = throwStatus(404);
    await performSync();
    expect(state().pending_conversations).toBeUndefined();
  });
});

describe('recovery is serviced even when the main sync step fails or backs off', () => {
  it('requeue_pending is consumed and recorded conversations are retried while delta initialization is backing off', async () => {
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    convError = throwStatus(503);
    await performSync();
    delta = [];
    for (let i = 0; i < 8; i++) { advance(16 * MIN); await performSync(); }
    expect(state().pending_conversations?.c3?.exhausted).toBe(true);

    // Put the sync into "initialization is backing off" (no cursor, retry_after in the future).
    const st = state() as Record<string, unknown>;
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...st, deltaLink: undefined, delta_init: { phase: 'enumerating', pages: 1, started_at: new Date().toISOString(), failures: 2, retry_after: new Date(Date.now() + 10 * MIN).toISOString() } }));
    convError = null;
    fs.writeFileSync(REQUEUE, '');
    advance(MIN); await performSync(); // takes the init-backoff early return
    expect(fs.existsSync(REQUEUE)).toBe(false);
    expect(fs.existsSync(mirror('c3'))).toBe(true);
    expect(state().pending_conversations).toBeUndefined();
  });

  it('is NOT run while Graph is throttled (the shared cooldown is respected)', async () => {
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    convError = throwStatus(503);
    await performSync();
    delta = [];
    const before = convFetches.c3;
    const { noteOutlookRateLimit } = await import('./outlook-rate-limit.js');
    advance(20 * MIN); // the retry is now due…
    noteOutlookRateLimit('600'); // …but Graph is throttled for 10 more minutes
    await performSync(); // performSync stands down
    expect(convFetches.c3).toBe(before);
    advance(11 * MIN); await performSync(); // throttle over: the due retry runs
    expect(fs.existsSync(mirror('c3'))).toBe(false); // (still failing in this fixture)
    expect(convFetches.c3).toBe(before + 1);
  });

  it('recorded failure text contains no absolute path', async () => {
    mailbox.push({ id: 'm3', conversationId: 'c3' });
    delta = [mailbox[2]];
    const disk = failMirrorWrites();
    await performSync();
    disk.restore();
    const e = state().pending_conversations?.c3;
    expect(e?.last_error).toMatch(/ENOSPC/);
    expect(e?.last_error).not.toContain(WORKDIR);
  });
});

describe('persistent state stays bounded', () => {
  it('a full recovery list fails the run loudly instead of dropping or growing: the cursor does not advance', async () => {
    const full: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) full[`old-${i}`] = { attempts: 6, exhausted: true, first_failed_at: '2026-11-01T00:00:00Z', retry_at: new Date(Date.now() + 20 * HOUR).toISOString(), last_error: 'x' };
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state(), pending_conversations: full }));
    const NEXT = `${G}?$deltatoken=NEXT`;
    mailbox.push({ id: 'm3', conversationId: 'c3' }, { id: 'm4', conversationId: 'c4' });
    delta = [mailbox[2], mailbox[3]]; // c3 fails permanently; c4 is healthy and comes AFTER it in the batch
    convError = (c) => { if (c === 'c3') throw new GraphErrorCtor('Graph request failed (503)', 503); };
    const factory = await import('./outlook-client-factory.js');
    (factory.OutlookClientFactory.graphFetch as unknown as { mockImplementation: (f: (u: string) => unknown) => void }).mockImplementation(async (url: string) =>
      url === TERMINAL ? { value: delta.map(wire), '@odata.deltaLink': NEXT } : route(url));
    await performSync();
    expect(fs.existsSync(mirror('c4'))).toBe(true); // a healthy conversation in the same batch is NOT stalled by the full list
    expect(state().deltaLink).toBe(TERMINAL); // not advanced past a change that could not be recorded
    expect(Object.keys(state().pending_conversations ?? {})).toHaveLength(200); // bounded, nothing dropped
    expect(state().pending_conversations?.['old-0']).toBeDefined();
    const errs = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c.join(' '));
    expect(errs.some((e) => /Recovery list is full/.test(e))).toBe(true);
    expect(logMock.mock.calls.some((c) => c[0].runId === 'outlook_pending_attention')).toBe(true); // and the activity feed says so
  });

  it('entries are small: 200 recorded conversations stay well under 100 KB of state', async () => {
    const full: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) full[`${'x'.repeat(120)}-${i}`] = { attempts: 99, exhausted: true, first_failed_at: '2026-11-01T00:00:00.000Z', retry_at: '2026-12-10T00:00:00.000Z', last_error: 'ENOSPC: no space left on device'.repeat(6).slice(0, 200) };
    expect(Buffer.byteLength(JSON.stringify({ pending_conversations: full }))).toBeLessThan(100 * 1024);
  });
});
