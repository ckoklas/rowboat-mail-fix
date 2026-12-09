import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// P1-02 (Outlook): a thread deferred while the AI provider is paused must be classified after
// the pause ends, with no restart. Real classifier + real sweep; fake clock and provider.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-outlook-classify-recovery-'));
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
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: { log: vi.fn(async () => undefined), startRun: vi.fn(async () => ({ service: 'outlook', runId: 'r', startedAt: Date.now() })) },
}));

const G = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';
const INIT = '/me/mailFolders/inbox/messages/delta?$select=id,conversationId,isDraft';
const TERMINAL = `${G}?$deltatoken=TERM`;
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-09T12:00:00Z');
const mirror = (c: string) => path.join(WORKDIR, 'gmail_sync', `${c}.md`);
const verdict = { importance: 'important', category: 'correspondence', knowledge: 'extract' };
const quota = () => new Error(`Failed [status 429 — ${JSON.stringify({ error: { message: 'usage limit', resets_at: (Date.now() + 2 * HOUR) / 1000 } })}]`);

interface Msg { id: string; conv: string }
let mailbox: Msg[];
let delta: Msg[];
let performSync: () => Promise<void>;

const wire = (m: Msg) => ({
  id: m.id, conversationId: m.conv, parentFolderId: 'inbox-id', isRead: false, isDraft: false, receivedDateTime: '2026-12-09T11:00:00Z',
  lastModifiedDateTime: '2026-12-09T11:00:00Z', subject: `S ${m.conv}`, from: { emailAddress: { name: 'Sender', address: 'sender@example.test' } },
  toRecipients: [], ccRecipients: [], hasAttachments: false, bodyPreview: 'p', body: { contentType: 'text', content: `body ${m.id}` },
});
function route(url: string): unknown {
  const u = decodeURIComponent(url);
  if (url === INIT || u.includes('deltatoken=latest')) return { value: [], '@odata.deltaLink': TERMINAL };
  if (url === TERMINAL) return { value: delta.map(wire), '@odata.deltaLink': TERMINAL };
  if (/^\/me\/mailFolders\/[a-z]+\?\$select=id$/.test(u)) return { id: 'x-id' };
  if (u.startsWith('/me?')) return { mail: 'owner@example.test', displayName: 'Owner' };
  const conv = u.match(/conversationId eq '([^']+)'/);
  if (conv) return { value: mailbox.filter((m) => m.conv === conv[1]).map(wire) };
  if (u.startsWith('/me/messages?') || u.startsWith('/me/mailFolders/inbox/messages?')) return { value: mailbox.map(wire) };
  throw new Error(`unscripted: ${u}`);
}
const stamped = (c: string) => /knowledge: extract/.test(fs.readFileSync(mirror(c), 'utf-8'));
const hasFrontmatter = (c: string) => fs.readFileSync(mirror(c), 'utf-8').startsWith('---');
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
async function tick(): Promise<void> { await performSync(); advance(30_000); }

beforeEach(async () => {
  for (const d of ['gmail_sync', 'outlook_sync', 'inbox_lists']) fs.rmSync(path.join(WORKDIR, d), { recursive: true, force: true });
  fs.rmSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'), { force: true });
  generateMock.mockReset();
  mailbox = [{ id: 'm0', conv: 'c0' }];
  delta = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const factory = await import('./outlook-client-factory.js');
  const sync = await import('./sync_outlook.js');
  (await import('./outlook-rate-limit.js')).resetOutlookRateLimitForTests();
  (await import('./background_ai_backoff.js')).resetBackoffForTests();
  performSync = sync.performSync;
  vi.spyOn(factory.OutlookClientFactory, 'getAccessToken').mockResolvedValue('t');
  vi.spyOn(factory.OutlookClientFactory, 'graphFetch').mockImplementation(async (url: string) => route(url) as never);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Outlook: classification resumes after a provider pause, without a restart', () => {
  it('threads deferred during a quota pause are classified and stamped after it ends; existing verdicts are untouched; no calls while paused', async () => {
    // Phase A — healthy: c0 gets a verdict.
    generateMock.mockResolvedValue({ object: verdict, usage: undefined });
    await tick();
    expect(stamped('c0')).toBe(true);
    const c0Bytes = fs.readFileSync(mirror('c0'), 'utf-8');
    const { readCachedSnapshot } = await import('./email/store.js');
    const c0Verdict = readCachedSnapshot('c0')?.snapshot.category;
    expect(c0Verdict).toBe('correspondence');

    // Phase B — the provider hits its quota; two NEW conversations arrive.
    generateMock.mockReset().mockRejectedValue(quota());
    mailbox.push({ id: 'm1', conv: 'c1' }, { id: 'm2', conv: 'c2' });
    delta = [mailbox[1], mailbox[2]];
    await tick();
    delta = [];
    expect(generateMock).toHaveBeenCalledTimes(1); // one failing call; the second conversation was gated
    expect(fs.existsSync(mirror('c1')) && fs.existsSync(mirror('c2'))).toBe(true);
    expect(hasFrontmatter('c1') || hasFrontmatter('c2')).toBe(false); // unclassified, so the graph builder holds them

    for (let i = 0; i < 20; i++) await tick(); // ~10 minutes of ticks inside the pause
    expect(generateMock).toHaveBeenCalledTimes(1); // no provider calls while paused (sweep included)
    expect(fs.readFileSync(mirror('c0'), 'utf-8')).toBe(c0Bytes); // existing stamp untouched
    expect(readCachedSnapshot('c0')?.snapshot.category).toBe(c0Verdict); // existing cached verdict preserved

    // Phase C — the pause ends; no restart, same module instance.
    advance(3 * HOUR);
    generateMock.mockReset().mockResolvedValue({ object: verdict, usage: undefined });
    await tick();
    expect(stamped('c1')).toBe(true);
    expect(stamped('c2')).toBe(true);
    expect(generateMock).toHaveBeenCalledTimes(2); // exactly the two deferred threads
    expect(fs.readFileSync(mirror('c0'), 'utf-8')).toBe(c0Bytes);
  });

  it('a genuine (non-pause) classification failure is still skipped by the sweep, as before', async () => {
    generateMock.mockResolvedValue({ object: verdict, usage: undefined });
    await tick();
    generateMock.mockReset().mockRejectedValue(new Error('something local blew up'));
    mailbox.push({ id: 'm1', conv: 'c1' });
    delta = [mailbox[1]];
    await tick();
    delta = [];
    const calls = generateMock.mock.calls.length;
    for (let i = 0; i < 6; i++) await tick();
    expect(generateMock.mock.calls.length).toBeLessThanOrEqual(calls + 1); // not retried every tick
    expect(hasFrontmatter('c1')).toBe(false);
  });

  it('REVIEW P2-1: a thread whose own failure keeps arming a provider-wide pause is retried a bounded number of times, not forever', async () => {
    generateMock.mockResolvedValue({ object: verdict, usage: undefined });
    await tick(); // c0 healthy
    generateMock.mockReset().mockRejectedValue(new Error('Failed [status 429 — {"error":{"message":"request too large for tokens per minute"}}]'));
    mailbox.push({ id: 'm9', conv: 'c9' }); // its own id: the sweep's skip set is module-level state
    delta = [mailbox[1]];
    await tick();
    delta = [];
    for (let i = 0; i < 40; i++) { advance(20 * 60_000); await tick(); } // 40 pause expiries
    expect(generateMock.mock.calls.length).toBeLessThanOrEqual(4); // 1 at arrival + at most 3 sweep retries
    expect(hasFrontmatter('c9')).toBe(false);
  });
});
