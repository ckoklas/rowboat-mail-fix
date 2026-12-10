import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Headroom (2026-12-10): the slowest case here runs in 4.7 s on an idle machine against vitest's 5 s default, so a loaded or
// throttled container (the all-workspace run, one CPU) turned it into a spurious timeout. An explicit limit changes no
// assertion; the cases are bounded by their own work, not by time.
vi.setConfig({ testTimeout: 30_000 });


// Scalability of Outlook delta initialization over SYNTHETIC large mailboxes.
// Pages are generated on demand (100 ids each) and never retained, so the
// fixture itself holds no mailbox in memory.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-outlook-scale-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { classifyMock, logMock } = vi.hoisted(() => ({
  classifyMock: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })),
  logMock: vi.fn<(entry: { runId?: string }) => Promise<void>>(async () => undefined),
}));
vi.mock('./classify_thread.js', () => ({
  // sync_outlook's sweeps also import these; a factory mock that lacks them makes the sweep throw (and be swallowed).
  classifierPausedUntil: async () => null,
  shouldStopRetryingDeferred: () => false, classifyThread: classifyMock }));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: { log: logMock, startRun: vi.fn(async () => ({ service: 'outlook', runId: 'r', startedAt: Date.now() })) },
}));

const STATE_FILE = path.join(WORKDIR, 'outlook_sync', 'sync_state.json');
const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const INIT = '/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft';
const page = (n: number) => `${G}?$skiptoken=P${n}`;
const TERMINAL = `${G}?$deltatoken=TERM`;
const FULL_LIST = '/me/messages?$top=100';
const T0 = Date.parse('2026-12-09T12:00:00Z');

let totalPages = 0;            // pages in the synthetic inbox
let requests = { delta: 0, fullList: 0, prune: 0 };
let perCycleDelta: number[] = [];
let performSync: () => Promise<void>;
let GraphErrorCtor: new (m: string, s: number) => Error;

const msg = (c: string) => ({
  id: `m-${c}`, conversationId: c, parentFolderId: 'inbox-id', isRead: false, isDraft: false, receivedDateTime: '2026-12-01T09:00:00Z',
  lastModifiedDateTime: '2026-12-01T10:00:00Z', subject: `S ${c}`, from: { emailAddress: { name: 'A', address: 'a@example.test' } },
  toRecipients: [], ccRecipients: [], hasAttachments: false, bodyPreview: 'p', body: { contentType: 'text', content: `body ${c}` },
});
const RECENT = ['c1', 'c2', 'c3', 'c4', 'c5'];

function route(url: string): unknown {
  const u = decodeURIComponent(url);
  if (url === INIT || url.startsWith(`${G}?$skiptoken=P`)) {
    requests.delta++;
    const i = url === INIT ? 0 : Number(url.split('=P')[1]);
    const items = Array.from({ length: 100 }, (_, k) => ({ id: `id-${i}-${k}` })); // generated, then dropped
    return i + 1 < totalPages ? { value: items, '@odata.nextLink': page(i + 1) } : { value: items, '@odata.deltaLink': TERMINAL };
  }
  if (url === TERMINAL) return { value: [], '@odata.deltaLink': TERMINAL };
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: 'x-id' };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) return { value: RECENT.includes(conv[1]) ? [msg(conv[1])] : [] };
  if (u.startsWith(FULL_LIST) && u.includes('orderby')) requests.fullList++;
  if (u.startsWith('/me/mailFolders/inbox/messages?')) requests.prune++; // pruneInboxCache: a whole-inbox listing
  if (u.startsWith('/me/messages?') || u.startsWith('/me/mailFolders/inbox/messages?')) return { value: RECENT.map(msg) };
  throw new Error(`unscripted: ${u}`);
}

async function load(fresh = false): Promise<void> {
  if (fresh) vi.resetModules();
  const factory = await import('./outlook-client-factory.js');
  const sync = await import('./sync_outlook.js');
  (await import('./outlook-rate-limit.js')).resetOutlookRateLimitForTests();
  GraphErrorCtor = factory.GraphError;
  performSync = sync.performSync;
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('t');
  vi.spyOn(factory.OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
}
const state = (): { deltaLink?: string; delta_init?: { pages: number; next_link?: string; blocked?: { until: string; pages: number; last_refresh?: string } } } =>
  (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) : {});
const mirror = (c: string) => path.join(WORKDIR, 'gmail_sync', `${c}.md`);

/** One 30 s sync tick; records how many delta pages it fetched. */
async function tick(): Promise<void> {
  const before = requests.delta;
  await performSync();
  perCycleDelta.push(requests.delta - before);
  vi.setSystemTime(Date.now() + 30_000);
}

beforeEach(async () => {
  for (const d of ['gmail_sync', 'outlook_sync', 'inbox_lists']) fs.rmSync(path.join(WORKDIR, d), { recursive: true, force: true });
  requests = { delta: 0, fullList: 0, prune: 0 };
  perCycleDelta = [];
  classifyMock.mockClear(); logMock.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await load();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Outlook delta initialization on a large mailbox', () => {
  it('150k messages (1,500 pages): bounded work per cycle, small checkpoint, no AI classification until the bounded backfill, then incremental', async () => {
    totalPages = 1500;
    const heapBefore = process.memoryUsage().heapUsed;
    let cycles = 0;
    let maxCheckpointBytes = 0;
    while (!state().deltaLink && cycles < 30) {
      await tick(); cycles++;
      if (fs.existsSync(STATE_FILE)) maxCheckpointBytes = Math.max(maxCheckpointBytes, fs.statSync(STATE_FILE).size);
      if (!state().deltaLink) {
        expect(classifyMock).not.toHaveBeenCalled(); // enumeration is metadata-only
        expect(requests.prune).toBe(0); // and no whole-inbox listing while initializing
        expect(fs.existsSync(mirror('c1'))).toBe(false); // no mail until the cursor exists (documented ordering)
      }
    }
    expect(state().deltaLink).toBe(TERMINAL);
    expect(cycles).toBe(Math.ceil(1500 / 200)); // 8 cycles: 7.5 budgets of 200 pages
    expect(Math.max(...perCycleDelta)).toBeLessThanOrEqual(200); // bounded work per cycle
    expect(requests.delta).toBe(1500); // each page fetched exactly once: Graph request count == N/100
    expect(maxCheckpointBytes).toBeLessThan(2048); // checkpoint is one URL, not a list
    expect(classifyMock.mock.calls.length).toBeLessThanOrEqual(RECENT.length); // only the bounded backfill
    for (const c of RECENT) expect(fs.existsSync(mirror(c))).toBe(true);
    expect(state().delta_init).toBeUndefined();
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(150 * 1024 * 1024);

    const fullBefore = requests.fullList;
    for (let i = 0; i < 5; i++) await tick();
    expect(requests.fullList).toBe(fullBefore); // no repeated full sync
    expect(requests.delta).toBe(1500);             // and no re-enumeration
  });

  it('a restart in the middle resumes from the checkpoint instead of starting over', async () => {
    totalPages = 1500;
    await tick(); await tick(); await tick(); // 600 pages
    const pagesAtKill = state().delta_init!.pages;
    expect(pagesAtKill).toBe(600);
    vi.restoreAllMocks();
    await load(true); // restart
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = requests.delta;
    await tick();
    expect(state().delta_init!.pages).toBe(pagesAtKill + 200);
    expect(requests.delta - before).toBe(200);
    let n = 0;
    while (!state().deltaLink && n++ < 20) await tick();
    expect(requests.delta).toBe(1500); // 1,500 fetches in total even across the restart
  });

  it('transient failure mid-walk costs at most the failed page, and progress keeps the failure budget at zero', async () => {
    totalPages = 600;
    const real = route;
    let failedOnce = false;
    const factory = await import('./outlook-client-factory.js');
    (factory.OutlookClientFactory.graphFetch as unknown as { mockImplementation: (f: (u: string) => unknown) => void }).mockImplementation(async (url: string) => {
      if (url === page(250) && !failedOnce) { failedOnce = true; throw new GraphErrorCtor('Graph request failed (503)', 503); }
      return real(url);
    });
    await tick();                      // pages 0..199, fine
    await tick();                      // dies at page 250
    expect(state().delta_init!.pages).toBeGreaterThanOrEqual(249);
    expect(state().delta_init!.pages).toBeLessThan(251);
    vi.setSystemTime(Date.now() + 2 * 60_000); // backoff elapses
    let n = 0; while (!state().deltaLink && n++ < 10) await tick();
    expect(state().deltaLink).toBe(TERMINAL);
    expect(requests.delta).toBeLessThanOrEqual(600 + 2); // no restart from page 1
  });
});

describe('inbox beyond the hard limit (1.05M messages)', () => {
  it('becomes an actionable blocked state: no endless re-enumeration, no repeated full syncs, bounded recent refresh, one retry later', async () => {
    totalPages = 10_500;
    let cycles = 0;
    while (!state().delta_init?.blocked && cycles < 80) { await tick(); cycles++; }
    const blocked = state().delta_init!.blocked!;
    expect(blocked.pages).toBe(10_000);
    expect(cycles).toBe(50); // 10,000 pages / 200 per cycle
    expect(requests.delta).toBe(10_000); // and not one more
    expect(state().deltaLink).toBeUndefined();
    expect(Date.parse(blocked.until) - Date.now()).toBeGreaterThan(6 * 24 * 3_600_000);
    expect(classifyMock).not.toHaveBeenCalled(); // no historical AI classification at all
    expect(requests.prune).toBe(0); // no whole-inbox prune walk while initializing or blocked

    // 100 more ticks (50 simulated minutes).
    const deltaBefore = requests.delta; const fullBefore = requests.fullList;
    for (let i = 0; i < 100; i++) await tick();
    expect(requests.prune).toBe(0); // still none while blocked
    expect(requests.delta).toBe(deltaBefore); // no further enumeration
    expect(requests.fullList - fullBefore).toBeLessThanOrEqual(4); // refresh at most every 15 min
    expect(requests.fullList - fullBefore).toBeGreaterThanOrEqual(1); // but mail does keep flowing
    for (const c of RECENT) expect(fs.existsSync(mirror(c))).toBe(true);
    expect(classifyMock.mock.calls.length).toBeLessThanOrEqual(RECENT.length); // bounded, cached thereafter
    const notices = logMock.mock.calls.filter((c) => c[0].runId === 'outlook_init_blocked');
    expect(notices).toHaveLength(1); // one actionable notice, not one per cycle
    expect(JSON.stringify(notices[0][0])).toMatch(/too large/);
    expect(state().deltaLink).toBeUndefined();
  });

  it('after the wait, exactly one fresh attempt is made (and blocks again if the inbox is still too large)', async () => {
    totalPages = 10_500;
    let cycles = 0;
    while (!state().delta_init?.blocked && cycles < 80) { await tick(); cycles++; }
    const first = requests.delta;
    vi.setSystemTime(Date.now() + 8 * 24 * 3_600_000);
    await tick();
    expect(requests.delta - first).toBe(200); // a new walk began (one cycle's budget)
    expect(state().delta_init?.blocked).toBeUndefined();
    let n = 0; while (!state().delta_init?.blocked && n++ < 80) await tick();
    expect(state().delta_init?.blocked).toBeDefined();
    expect(requests.delta - first).toBe(10_000);
  });

  it('a degraded refresh that keeps FAILING still respects its 15-minute spacing', async () => {
    totalPages = 10_500;
    let cycles = 0;
    while (!state().delta_init?.blocked && cycles < 80) { await tick(); cycles++; }
    const factory = await import('./outlook-client-factory.js');
    const real = route;
    (factory.OutlookClientFactory.graphFetch as unknown as { mockImplementation: (f: (u: string) => unknown) => void }).mockImplementation(async (url: string) => {
      if (decodeURIComponent(url).startsWith(FULL_LIST) && decodeURIComponent(url).includes('orderby')) { requests.fullList++; throw new GraphErrorCtor('Graph request failed (500)', 500); }
      return real(url);
    });
    const before = requests.fullList;
    for (let i = 0; i < 100; i++) await tick(); // 50 simulated minutes
    expect(requests.fullList - before).toBeLessThanOrEqual(4);
    expect(state().delta_init?.blocked).toBeDefined(); // a failing refresh never erases the blocked marker
  });

  it('operator recovery: deleting the blocked marker retries immediately', async () => {
    totalPages = 10_500;
    let cycles = 0;
    while (!state().delta_init?.blocked && cycles < 80) { await tick(); cycles++; }
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state(), delta_init: undefined }));
    const before = requests.delta;
    totalPages = 300; // the inbox shrank (cleanup)
    let n = 0; while (!state().deltaLink && n++ < 10) await tick();
    expect(state().deltaLink).toBe(TERMINAL);
    expect(requests.delta - before).toBe(300);
  });
});
