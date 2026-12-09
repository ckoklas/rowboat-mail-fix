import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// P1-02 (Gmail): the classification sweep must not fetch, classify or permanently skip threads
// while the provider is paused, and must pick them up after it ends. Real classifier + sweep.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-gmail-classify-recovery-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { generateMock } = vi.hoisted(() => ({ generateMock: vi.fn() }));
vi.mock('../models/structured.js', () => ({ generateObjectSafe: generateMock }));
vi.mock('../models/defaults.js', () => ({
  getKgModel: vi.fn(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' })),
  resolveProviderConfig: vi.fn(async () => ({ flavor: 'codex' })),
}));
vi.mock('../models/models.js', () => ({ createLanguageModel: vi.fn(() => ({})) }));
vi.mock('../models/reasoning.js', () => ({ directCallReasoningOptions: vi.fn(async () => ({})) }));
vi.mock('../analytics/usage.js', () => ({ captureLlmUsage: vi.fn() }));
vi.mock('../analytics/use_case.js', () => ({ withUseCase: (_c: unknown, fn: () => unknown) => fn() }));
vi.mock('./email_importance_feedback.js', () => ({ formatImportanceFeedbackForPrompt: () => '', maybeDistillImportanceRules: vi.fn(async () => undefined) }));
vi.mock('./email_category_feedback.js', () => ({ formatCategoryFeedbackForPrompt: () => '' }));
vi.mock('./email_instructions.js', () => ({ formatEmailInstructionsForPrompt: () => '' }));
vi.mock('./email_labels.js', () => ({ getEmailLabels: () => [{ id: 'correspondence', kind: 'builtin', description: 'd' }] }));
vi.mock('../di/container.js', () => ({ default: { resolve: vi.fn() } }));
vi.mock('../services/service_logger.js', () => ({ serviceLogger: { log: vi.fn(async () => undefined), startRun: vi.fn(async () => ({ service: 'gmail', runId: 'r', startedAt: Date.now() })) } }));

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-09T12:00:00Z');
const verdict = { importance: 'important', category: 'correspondence', knowledge: 'extract' };
const SYNC = path.join(WORKDIR, 'gmail_sync');
const quota = () => new Error(`Failed [status 429 — ${JSON.stringify({ error: { message: 'usage limit', resets_at: (Date.now() + 2 * HOUR) / 1000 } })}]`);

let sweep: (auth: never, budget?: number) => Promise<void>;
let threadsGet: ReturnType<typeof vi.fn>;
let store: typeof import('./email/store.js');
const snap = (id: string) => ({ threadId: id, threadUrl: '', importance: 'important', messages: [{ from: 'Sender <sender@example.test>', to: 'me@example.test', date: 'Tue, 8 Dec 2026', body: `hello ${id}` }] }) as never;
const md = (id: string) => path.join(SYNC, `${id}.md`);
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(async () => {
  fs.rmSync(WORKDIR, { recursive: true, force: true });
  fs.mkdirSync(SYNC, { recursive: true });
  generateMock.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const { GoogleClientFactory } = await import('./google-client-factory.js');
  threadsGet = vi.fn(async () => { throw new Error('thread fetch is not needed in this fixture'); });
  vi.spyOn(GoogleClientFactory, 'gmailClient').mockReturnValue({
    users: { getProfile: async () => ({ data: { emailAddress: 'me@example.test' } }), threads: { get: threadsGet } },
  } as never);
  sweep = (await import('./sync_gmail.js')).sweepUnclassifiedMarkdown as never;
  store = await import('./email/store.js');
  (await import('./background_ai_backoff.js')).resetBackoffForTests();
  fs.rmSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'), { force: true });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Gmail sweep: cache enrichment path', () => {
  it('threads deferred during a quota pause are classified after it ends (no restart); no provider calls while paused', async () => {
    for (const id of ['g1', 'g2', 'g3']) {
      store.writeCachedSnapshot(id, 'h1', snap(id), 'gmail'); // cached with importance only, no mirror: the enrichment path
    }
    generateMock.mockRejectedValue(quota());
    await sweep(undefined as never);
    expect(generateMock).toHaveBeenCalledTimes(1); // first failing call arms the pause; the rest are not attempted
    for (let i = 0; i < 20; i++) { advance(30_000); await sweep(undefined as never); }
    expect(generateMock).toHaveBeenCalledTimes(1); // nothing while paused
    expect(store.readCachedSnapshot('g1')?.snapshot.category).toBeUndefined();

    advance(3 * HOUR);
    generateMock.mockReset().mockResolvedValue({ object: verdict, usage: undefined });
    await sweep(undefined as never);
    for (const id of ['g1', 'g2', 'g3']) {
      expect(store.readCachedSnapshot(id)?.snapshot.category).toBe('correspondence'); // classified after recovery
      expect(store.readCachedSnapshot(id)?.snapshot.knowledge).toBe('extract');
    }
  });

  it('a thread with an existing cached verdict is stamped from cache and never re-classified, paused or not', async () => {
    store.writeCachedSnapshot('keep', 'h1', { ...(snap('keep') as object), category: 'correspondence', knowledge: 'extract' } as never, 'gmail');
    fs.writeFileSync(md('keep'), '# keep\n\nbody\n');
    (await import('./background_ai_backoff.js')).armCooldown('codex', { kind: 'quota', message: 'x' }, Date.now());
    await sweep(undefined as never);
    expect(generateMock).not.toHaveBeenCalled();
    expect(fs.readFileSync(md('keep'), 'utf-8')).toMatch(/knowledge: extract/); // free, cache-backed stamp still runs
    expect(store.readCachedSnapshot('keep')?.snapshot.category).toBe('correspondence');
  });
});

describe('Gmail sweep: unclassified markdown path (the state a deferred thread is left in)', () => {
  it('REVIEW P1: unstamped markdown + a cached importance-only entry is classified and STAMPED after the pause — never skipped, no Gmail fetch', async () => {
    store.writeCachedSnapshot('m1', 'h1', snap('m1'), 'gmail'); // what the main sync leaves when classification was deferred
    fs.writeFileSync(md('m1'), '# m1\n\nbody\n'); // no frontmatter: the graph builder is holding it
    (await import('./background_ai_backoff.js')).armCooldown('codex', { kind: 'quota', message: 'x' }, Date.now());
    for (let i = 0; i < 10; i++) { advance(30_000); await sweep(undefined as never); }
    expect(threadsGet).not.toHaveBeenCalled(); // no Gmail API quota spent during the pause
    expect(generateMock).not.toHaveBeenCalled();
    expect(fs.readFileSync(md('m1'), 'utf-8').startsWith('---')).toBe(false);

    advance(3 * HOUR);
    generateMock.mockResolvedValue({ object: verdict, usage: undefined });
    await sweep(undefined as never);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(md('m1'), 'utf-8')).toMatch(/knowledge: extract/); // stamped: the graph builder can admit it
    expect(store.readCachedSnapshot('m1')?.snapshot.category).toBe('correspondence');
    expect(threadsGet).not.toHaveBeenCalled(); // classified from the cache; nothing refetched
  });

  it('a thread with NO cached importance still takes the full (fetch) path, and is fetched after the pause', async () => {
    store.writeCachedSnapshot('m2', 'h1', { threadId: 'm2', threadUrl: '', messages: [] } as never, 'gmail');
    fs.writeFileSync(md('m2'), '# m2\n\nbody\n');
    (await import('./background_ai_backoff.js')).armCooldown('codex', { kind: 'quota', message: 'x' }, Date.now());
    await sweep(undefined as never);
    expect(threadsGet).not.toHaveBeenCalled();
    advance(3 * HOUR);
    await sweep(undefined as never);
    expect(threadsGet).toHaveBeenCalledTimes(1); // eligible again: never added to sweepSkip while paused
  });
});

describe('a thread whose own failure keeps arming a provider-wide pause stops being retried (review P2-1)', () => {
  it('is retried a bounded number of times across pause expiries, not forever', async () => {
    store.writeCachedSnapshot('loop1', 'h1', snap('loop1'), 'gmail');
    generateMock.mockRejectedValue(new Error('Failed [status 429 — {"error":{"message":"request too large for tokens per minute"}}]'));
    for (let round = 0; round < 40; round++) {
      await sweep(undefined as never);
      advance(20 * 60_000); // beyond even the capped 15-minute rate-limit pause
    }
    expect(generateMock.mock.calls.length).toBeLessThanOrEqual(3); // then it is skipped, so the provider is not re-paused forever
  });
});
