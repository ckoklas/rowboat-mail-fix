import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Headroom (2026-12-10): the slowest case here runs in 2.6 s on an idle machine against vitest's 5 s default, so a loaded or
// throttled container (the all-workspace run, one CPU) turned it into a spurious timeout. An explicit limit changes no
// assertion; the cases are bounded by their own work, not by time.
vi.setConfig({ testTimeout: 30_000 });


// Integration scenarios for the reliability corrections (2026-12-09): the
// Outlook sync (mirror idempotency + resumable delta init) feeding the graph
// builder (provider backoff), over one real work directory with a faked Graph
// and a faked model runtime. Scenario letters match the program's test plan.

const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-reliability-it-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { runMock, modelMock, classifyMock, pausedMock } = vi.hoisted(() => ({
  pausedMock: vi.fn(async () => null),
  runMock: vi.fn(),
  modelMock: vi.fn(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' })),
  classifyMock: vi.fn(async () => ({ importance: 'important', category: 'correspondence', knowledge: 'extract' })),
}));
vi.mock('./classify_thread.js', () => ({
  // sync_outlook's sweeps also import these; a factory mock that lacks them makes the sweep throw (and be swallowed).
  classifierPausedUntil: pausedMock,
  shouldStopRetryingDeferred: () => false, classifyThread: classifyMock }));
vi.mock('../runtime/assembly/headless-app.js', () => ({ runWhenPossible: runMock, toolInputPaths: () => new Set<string>() }));
vi.mock('../models/defaults.js', async (orig) => ({ ...(await orig<typeof import('../models/defaults.js')>()), getKgModel: modelMock }));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: { log: vi.fn(async () => undefined), startRun: vi.fn(async () => ({ service: 's', runId: 'r', startedAt: Date.now() })) },
}));
vi.mock('./version_history.js', () => ({ commitAll: vi.fn(async () => undefined), initRepo: vi.fn(async () => undefined) }));
vi.mock('./sources/sync_slack.js', () => ({ syncSlackKnowledgeSources: vi.fn(async () => []) }));

type Mods = {
  performSync: () => Promise<void>;
  processAllSources: () => Promise<void>;
  Factory: { graphFetch: unknown; getAccessToken: unknown };
  markFileAsProcessed: (p: string, s: { processedFiles: Record<string, unknown>; lastBuildTime: string }) => void;
  saveGraphState: (s: unknown) => void;
  resetLimiter: () => void;
};
let m: Mods;

const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const INIT = '/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft';
const page = (n: number) => `${G}?$skiptoken=P${n}`;
const TERMINAL = `${G}?$deltatoken=TERM`;
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-09T12:00:00Z');

interface Msg { id: string; conv: string; body: string; modified?: string }
let mailbox: Msg[] = [];
let deltaChanges: Msg[] = [];
const wire = (x: Msg) => ({
  id: x.id, conversationId: x.conv, parentFolderId: 'inbox-id', isRead: false, isDraft: false,
  receivedDateTime: '2026-12-01T09:00:00Z', lastModifiedDateTime: x.modified ?? '2026-12-01T10:00:00Z', subject: `S ${x.conv}`,
  from: { emailAddress: { name: 'Sarah', address: 'sarah@example.test' } }, toRecipients: [], ccRecipients: [], hasAttachments: false,
  bodyPreview: 'p', body: { contentType: 'text', content: x.body },
});
let routeOverride: ((url: string) => unknown | undefined) | null = null;
function route(url: string): unknown {
  const o = routeOverride?.(url);
  if (o !== undefined) return o;
  const u = decodeURIComponent(url);
  if (url === INIT) return { value: [{ id: 'x' }], '@odata.nextLink': page(1) };
  if (url === page(1)) return { value: [], '@odata.nextLink': page(2) };
  if (url === page(2)) return { value: [], '@odata.deltaLink': TERMINAL };
  if (url === TERMINAL) return { value: deltaChanges.map(wire), '@odata.deltaLink': TERMINAL };
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: `${u.split('/')[3].split('?')[0]}-id` };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) return { value: mailbox.filter((x) => x.conv === conv[1]).map(wire) };
  if (u.startsWith('/me/messages?') || u.startsWith('/me/mailFolders/inbox/messages?')) return { value: mailbox.map(wire) };
  throw new Error(`unscripted Graph request: ${u}`);
}

async function load(): Promise<void> {
  vi.resetModules();
  const factory = await import('./outlook-client-factory.js');
  const sync = await import('./sync_outlook.js');
  const graph = await import('./build_graph.js');
  const gs = await import('./graph_state.js');
  const limiter = await import('./outlook-rate-limit.js');
  limiter.resetOutlookRateLimitForTests();
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('synthetic-token');
  vi.spyOn(factory.OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
  m = {
    performSync: sync.performSync, processAllSources: graph.processAllSources, Factory: factory.OutlookClientFactory,
    markFileAsProcessed: gs.markFileAsProcessed as Mods['markFileAsProcessed'], saveGraphState: gs.saveState as Mods['saveGraphState'],
    resetLimiter: limiter.resetOutlookRateLimitForTests,
  };
}

const MIRROR = (c: string) => path.join(WORKDIR, 'gmail_sync', `${c}.md`);
const outlookState = () => JSON.parse(fs.readFileSync(path.join(WORKDIR, 'outlook_sync', 'sync_state.json'), 'utf-8'));
const graphProcessed = () => {
  const f = path.join(WORKDIR, 'knowledge_graph_state.json');
  return fs.existsSync(f) ? Object.keys(JSON.parse(fs.readFileSync(f, 'utf-8')).processedFiles) : [];
};
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const ok = async () => ({ turnId: 't', state: {}, outcome: { status: 'completed' }, summary: null });
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

beforeEach(async () => {
  routeOverride = null;
  for (const d of ['gmail_sync', 'outlook_sync', 'inbox_lists', 'knowledge', 'config']) fs.rmSync(path.join(WORKDIR, d), { recursive: true, force: true });
  for (const f of ['knowledge_graph_state.json', 'knowledge_graph_backoff.json']) fs.rmSync(path.join(WORKDIR, f), { force: true });
  mailbox = ['A', 'B', 'C'].map((c, i) => ({ id: `m${i}`, conv: `conv-${c}`, body: `Hello from ${c}` }));
  deltaChanges = [];
  runMock.mockReset().mockImplementation(ok);
  classifyMock.mockClear();
  modelMock.mockImplementation(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' }));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await load();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Scenario A — normal mailbox', () => {
  it('initializes, extracts each email once, and then idles through replays and unchanged cycles', async () => {
    await m.performSync(); // paged delta init + bounded backfill + classification
    expect(outlookState().deltaLink).toBe(TERMINAL);
    expect(pausedMock).toHaveBeenCalled(); // the classification sweep actually ran (a partial mock would kill it silently)
    expect(outlookState().delta_init).toBeUndefined();

    await m.processAllSources();
    expect(runMock).toHaveBeenCalledTimes(3);
    expect(graphProcessed()).toHaveLength(3);

    const before = new Map(['A', 'B', 'C'].map((c) => [c, sha(MIRROR(`conv-${c}`))]));
    const classified = classifyMock.mock.calls.length;
    deltaChanges = mailbox.slice(); // Graph replays everything every round (allowed by the docs)
    for (let i = 0; i < 8; i++) { await m.performSync(); advance(30_000); await m.processAllSources(); advance(15_000); }
    expect(runMock).toHaveBeenCalledTimes(3); // zero redundant email-driven extraction
    expect(classifyMock.mock.calls.length).toBe(classified);
    for (const c of ['A', 'B', 'C']) expect(sha(MIRROR(`conv-${c}`))).toBe(before.get(c));

    // New knowledge still flows: a genuine reply is extracted exactly once.
    mailbox.push({ id: 'm-new', conv: 'conv-A', body: 'a genuinely new reply', modified: '2026-12-01T12:00:00Z' });
    deltaChanges = [mailbox[mailbox.length - 1]];
    await m.performSync();
    await m.processAllSources();
    await m.processAllSources();
    expect(runMock).toHaveBeenCalledTimes(4);
    expect(fs.readFileSync(MIRROR('conv-A'), 'utf-8')).toContain('a genuinely new reply');
  });
});

describe('Scenario B — previously synchronized mailbox', () => {
  it('upgrades in place: nothing is rewritten, nothing is requeued, existing notes and the legacy cursor are kept', async () => {
    // Reach the state the base version leaves behind: render the mirrors once
    // (body rendering is identical before and after the corrections), then reshape
    // everything around them — legacy cursor only, no inbox cache, processed graph
    // state, stamped files from an earlier day, and pre-existing notes.
    await m.performSync();
    fs.rmSync(path.join(WORKDIR, 'inbox_lists'), { recursive: true, force: true });
    fs.writeFileSync(path.join(WORKDIR, 'outlook_sync', 'sync_state.json'), JSON.stringify({ deltaLink: TERMINAL, last_sync: new Date(T0 - MIN).toISOString() }));
    fs.mkdirSync(path.join(WORKDIR, 'knowledge', 'People'), { recursive: true });
    const frozen = new Date('2026-11-01T00:00:00Z');
    const state = { processedFiles: {}, lastBuildTime: new Date(0).toISOString() };
    for (const x of mailbox) {
      const p = MIRROR(x.conv);
      fs.utimesSync(p, frozen, frozen);
      m.markFileAsProcessed(p, state);
    }
    m.saveGraphState(state);
    const note = path.join(WORKDIR, 'knowledge', 'People', 'Sarah.md');
    fs.writeFileSync(note, '# Sarah\n\nexisting knowledge that must survive\n');
    const noteBefore = sha(note);
    const mirrorBefore = mailbox.map((x) => sha(MIRROR(x.conv)));
    // inbox_lists/ is absent (an empty cache is a real base-version state): the sync rebuilds snapshots via its existing path.
    deltaChanges = mailbox.slice();
    for (let i = 0; i < 4; i++) { await m.performSync(); advance(30_000); await m.processAllSources(); advance(15_000); }

    expect(runMock).not.toHaveBeenCalled(); // previously processed content is not globally requeued
    expect(mailbox.map((x) => sha(MIRROR(x.conv)))).toEqual(mirrorBefore); // unchanged email files remain unchanged
    for (const x of mailbox) expect(fs.statSync(MIRROR(x.conv)).mtime).toEqual(frozen);
    expect(sha(note)).toBe(noteBefore);
    expect(outlookState().deltaLink).toBe(TERMINAL); // the existing cursor was kept, not replaced
  });
});

describe('Scenario D — provider quota exhaustion with a backlog', () => {
  it('stops at the first failure, keeps pending work and existing notes, and resumes after the reset', async () => {
    fs.mkdirSync(path.join(WORKDIR, 'knowledge', 'People'), { recursive: true });
    const note = path.join(WORKDIR, 'knowledge', 'People', 'Sarah.md');
    fs.writeFileSync(note, '# Sarah\n\nexisting knowledge\n');
    const noteBefore = sha(note);
    mailbox = Array.from({ length: 12 }, (_, i) => ({ id: `q${i}`, conv: `conv-q${i}`, body: `backlog ${i}` }));
    await m.performSync();

    runMock.mockImplementation(async () => {
      throw Object.assign(new Error(`Failed [status 429 — ${JSON.stringify({ error: { message: 'You have hit your ChatGPT subscription usage limit', resets_at: (Date.now() + 2 * HOUR) / 1000 } })}]`), { name: 'HeadlessRunError' });
    });
    await m.processAllSources();
    for (let i = 0; i < 100; i++) { advance(15_000); await m.processAllSources(); }
    expect(runMock).toHaveBeenCalledTimes(1); // 12 pending sources, one failing call, no storm
    expect(graphProcessed()).toHaveLength(0);
    expect(sha(note)).toBe(noteBefore);

    advance(3 * HOUR);
    runMock.mockImplementation(ok);
    await m.processAllSources();
    expect(runMock).toHaveBeenCalledTimes(1 + 12);
    expect(graphProcessed()).toHaveLength(12);
  });
});

describe('Scenario F — production mitigation compatibility', () => {
  it('disabled sources stay disabled, are not processed, and Outlook sync keeps running', async () => {
    fs.mkdirSync(path.join(WORKDIR, 'config'), { recursive: true });
    const cfg = path.join(WORKDIR, 'config', 'knowledge_sources.json');
    fs.writeFileSync(cfg, JSON.stringify({
      sources: [
        { id: 'gmail', provider: 'gmail', enabled: false, artifactDir: 'gmail_sync', syncMode: 'file', scopes: [] },
        { id: 'fireflies-meetings', provider: 'meeting', enabled: false, artifactDir: 'fireflies_notes', syncMode: 'file', scopes: [] },
        { id: 'granola-meetings', provider: 'meeting', enabled: false, artifactDir: 'granola_notes', syncMode: 'file', scopes: [] },
        { id: 'rowboat-meetings', provider: 'meeting', enabled: false, artifactDir: 'knowledge/Meetings/rowboat', syncMode: 'file', scopes: [] },
      ],
    }, null, 2));
    const before = fs.readFileSync(cfg, 'utf-8');

    await m.performSync();
    expect(fs.existsSync(MIRROR('conv-A'))).toBe(true); // Outlook mirroring continues
    expect(outlookState().deltaLink).toBe(TERMINAL);
    for (let i = 0; i < 5; i++) { await m.processAllSources(); advance(15_000); }

    expect(runMock).not.toHaveBeenCalled(); // nothing is extracted while ingestion is paused
    expect(graphProcessed()).toHaveLength(0);
    expect(fs.readFileSync(cfg, 'utf-8')).toBe(before); // never re-enabled, never rewritten
  });
});

describe('Scenario G (producer) — state written by the corrected build', () => {
  it('leaves optional-field state that an older build must tolerate (consumed by the rollback check when ROLLBACK_OUT is set)', async () => {
    // Interrupted initialization + a quota pause: the most "novel" state we write.
    deltaChanges = [];
    let calls = 0;
    (m.Factory as unknown as { graphFetch: { mockImplementation: (f: (u: string) => unknown) => void } }).graphFetch.mockImplementation(async (url: string) => {
      if (url === page(2) && calls++ === 0) throw new Error('socket hang up');
      return route(url);
    });
    await m.performSync();
    expect(outlookState().delta_init.next_link).toBe(page(2));
    runMock.mockImplementation(async () => { throw Object.assign(new Error('Failed [status 429 — {"error":{"message":"usage limit"}}]'), { name: 'HeadlessRunError' }); });
    fs.mkdirSync(path.join(WORKDIR, 'gmail_sync'), { recursive: true });
    fs.writeFileSync(MIRROR('conv-Z'), '---\nimportance: important\ncategory: correspondence\nknowledge: extract\nclassified_at: "x"\n---\n\n# Z\n');
    await m.processAllSources();
    expect(fs.existsSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'))).toBe(true);

    const out = process.env.ROLLBACK_OUT;
    if (out) {
      fs.rmSync(out, { recursive: true, force: true });
      fs.cpSync(WORKDIR, out, { recursive: true });
    }
  });
});

describe('Scenario G (producer) — completed initialization', () => {
  it('writes a usable cursor and graph state an older build can continue from (captured when ROLLBACK_OUT_DONE is set)', async () => {
    await m.performSync();
    await m.processAllSources();
    expect(outlookState().deltaLink).toBe(TERMINAL);
    const out = process.env.ROLLBACK_OUT_DONE;
    if (out) {
      fs.rmSync(out, { recursive: true, force: true });
      fs.cpSync(WORKDIR, out, { recursive: true });
    }
  });
});

const dump = (env: string) => {
  const out = process.env[env];
  if (out) { fs.rmSync(out, { recursive: true, force: true }); fs.cpSync(WORKDIR, out, { recursive: true }); }
};

describe('Scenario G (producer) — further state transitions for the rollback matrix', () => {
  it('pending conversation + usable cursor + new mail (ROLLBACK_OUT_PENDING)', async () => {
    await m.performSync(); // initialize
    mailbox.push({ id: 'mp', conv: 'conv-P', body: 'will fail transiently' });
    deltaChanges = [mailbox[mailbox.length - 1]];
    const { GraphError } = await import('./outlook-client-factory.js');
    routeOverride = (url) => {
      if (decodeURIComponent(url).includes("conversationId eq 'conv-P'")) throw new GraphError('Graph request failed (503)', 503);
      return undefined;
    };
    await m.performSync();
    expect(outlookState().pending_conversations['conv-P'].attempts).toBeGreaterThanOrEqual(1); // the recent-mail backfill may also retry it; bounded by the attempt cap
    expect(outlookState().deltaLink).toBe(TERMINAL); // advanced, with the change durably recorded
    expect(fs.existsSync(MIRROR('conv-P'))).toBe(false);
    dump('ROLLBACK_OUT_PENDING');
  });

  it('provider cooldown recorded + some email already processed (ROLLBACK_OUT_COOLDOWN)', async () => {
    await m.performSync();
    let n = 0;
    runMock.mockImplementation(async () => {
      if (n++ < 1) return ok();
      throw Object.assign(new Error('Failed [status 429 — {"error":{"message":"usage limit","plan_type":"plus"}}]'), { name: 'HeadlessRunError' });
    });
    await m.processAllSources();
    expect(graphProcessed()).toHaveLength(1);
    expect(fs.existsSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'))).toBe(true);
    dump('ROLLBACK_OUT_COOLDOWN');
  });

  it('inbox too large: blocked state (ROLLBACK_OUT_BLOCKED)', async () => {
    routeOverride = (url) => {
      if (url === INIT || url.startsWith(`${G}?$skiptoken=P`)) {
        const i = url === INIT ? 0 : Number(url.split('=P')[1]);
        return { value: [{ id: `x${i}` }], '@odata.nextLink': page(i + 1) }; // never terminates within the ceiling
      }
      return undefined;
    };
    const blockedNow = () => fs.existsSync(path.join(WORKDIR, 'outlook_sync', 'sync_state.json')) && Boolean(outlookState().delta_init?.blocked);
    for (let i = 0; i < 60 && !blockedNow(); i++) { await m.performSync(); advance(30_000); }
    expect(outlookState().delta_init.blocked.reason).toBe('inbox_too_large');
    dump('ROLLBACK_OUT_BLOCKED');
  });
});

describe('Scenario G (producer) — targeted recovery by rolling FORWARD briefly (P1-03)', () => {
  it('requeue_pending drains recorded conversations of ANY age without touching the cursor or other mirrors (ROLLBACK_OUT_RECOVERED)', async () => {
    await m.performSync(); // initialize
    await m.processAllSources(); // the three initial emails are legitimately processed
    const { GraphError } = await import('./outlook-client-factory.js');
    mailbox.push({ id: 'mp', conv: 'conv-P', body: 'older conversation that failed to mirror' });
    deltaChanges = [mailbox[mailbox.length - 1]];
    routeOverride = (url) => {
      if (decodeURIComponent(url).includes("conversationId eq 'conv-P'")) throw new GraphError('Graph request failed (503)', 503);
      return undefined;
    };
    await m.performSync();
    deltaChanges = [];
    expect(outlookState().pending_conversations['conv-P']).toBeDefined();
    expect(fs.existsSync(MIRROR('conv-P'))).toBe(false);

    // Spend the fast retries so the entry is genuinely EXHAUSTED (a plain 1-minute backoff would be due anyway,
    // and the test could not tell a working requeue from a broken one).
    for (let i = 0; i < 8; i++) { advance(16 * MIN); await m.performSync(); }
    expect(outlookState().pending_conversations['conv-P'].exhausted).toBe(true);

    // The corrected build is rolled forward (briefly) against the same work dir, the problem is gone,
    // and the operator creates the requeue file.
    routeOverride = null;
    const cursorBefore = outlookState().deltaLink;
    const others = ['conv-A', 'conv-B', 'conv-C'].map((c) => sha(MIRROR(c)));
    fs.writeFileSync(path.join(WORKDIR, 'outlook_sync', 'requeue_pending'), '');
    advance(MIN);
    await m.performSync();

    expect(fs.existsSync(MIRROR('conv-P'))).toBe(true); // recovered (an exhausted entry is not due for a day: only the requeue can explain this)
    expect(fs.existsSync(path.join(WORKDIR, 'outlook_sync', 'requeue_pending'))).toBe(false);
    expect(outlookState().pending_conversations).toBeUndefined(); // list drained
    expect(outlookState().deltaLink).toBe(cursorBefore); // the cursor was never touched
    expect(['conv-A', 'conv-B', 'conv-C'].map((c) => sha(MIRROR(c)))).toEqual(others); // nothing else rewritten
    dump('ROLLBACK_OUT_RECOVERED');
  });
});

