import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WorkDir is read at module load; set it before any import below.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-classifier-backoff-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { generateMock, modelMock } = vi.hoisted(() => ({
  generateMock: vi.fn(),
  modelMock: vi.fn(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' })),
}));
vi.mock('../models/structured.js', () => ({ generateObjectSafe: generateMock }));
vi.mock('../models/defaults.js', () => ({ getKgModel: modelMock, resolveProviderConfig: vi.fn(async () => ({ flavor: 'codex' })) }));
vi.mock('../models/models.js', () => ({ createLanguageModel: vi.fn(() => ({})) }));
vi.mock('../models/reasoning.js', () => ({ directCallReasoningOptions: vi.fn(async () => ({})) }));
vi.mock('../analytics/usage.js', () => ({ captureLlmUsage: vi.fn() }));
vi.mock('../analytics/use_case.js', () => ({ withUseCase: (_c: unknown, fn: () => unknown) => fn() }));
vi.mock('./email_importance_feedback.js', () => ({ formatImportanceFeedbackForPrompt: () => '', maybeDistillImportanceRules: vi.fn(async () => undefined) }));
vi.mock('./email_category_feedback.js', () => ({ formatCategoryFeedbackForPrompt: () => '' }));
vi.mock('./email_instructions.js', () => ({ formatEmailInstructionsForPrompt: () => '' }));
vi.mock('./email_labels.js', () => ({ getEmailLabels: () => [{ id: 'correspondence', kind: 'builtin', description: 'd' }] }));
vi.mock('./google-client-factory.js', () => ({ GoogleClientFactory: {} }));
vi.mock('./gmail-rate-limit.js', () => ({ noteGmailSuccess: vi.fn() }));

const { classifyThread } = await import('./classify_thread.js');
const b = await import('./background_ai_backoff.js');

const T0 = Date.parse('2026-12-09T12:00:00Z');
const snapshot = (n: number) => ({
  threadId: `t${n}`, threadUrl: '', messages: [{ from: 'Sender <s@example.test>', to: 'owner@example.test', date: 'Tue, 8 Dec 2026', body: `hello ${n}` }],
}) as never;
const flattened = (status: number, body: unknown) => new Error(`Failed [status ${status} — ${JSON.stringify(body)}]`);
const good = async () => ({ object: { importance: 'important', category: 'correspondence', knowledge: 'extract' }, usage: undefined });

beforeEach(() => {
  fs.rmSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'), { force: true });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  generateMock.mockReset();
  modelMock.mockImplementation(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('classifyThread under provider failure', () => {
  it('quota: one failing call, then no model calls for the rest of the sync; threads stay unclassified (fail open)', async () => {
    generateMock.mockImplementation(async () => { throw flattened(429, { error: { message: 'usage limit', resets_at: (T0 + 3_600_000) / 1000 } }); });
    const results = [];
    for (let i = 0; i < 50; i++) results.push(await classifyThread(snapshot(i), 'owner@example.test'));
    expect(generateMock).toHaveBeenCalledTimes(1); // before: 50
    expect(results.every((r) => r.importance === 'important' && r.category === undefined && r.knowledge === undefined)).toBe(true);
  });

  it('recovers once the pause ends', async () => {
    generateMock.mockImplementation(async () => { throw flattened(429, { error: { message: 'usage limit', resets_at: (T0 + 60_000) / 1000 } }); });
    await classifyThread(snapshot(1), 'owner@example.test');
    vi.setSystemTime(T0 + 2 * 60_000);
    generateMock.mockImplementation(good);
    const r = await classifyThread(snapshot(2), 'owner@example.test');
    expect(r).toMatchObject({ category: 'correspondence', knowledge: 'extract' });
  });

  it('a request-shape rejection pauses only the classifier, never note creation on the same model', async () => {
    generateMock.mockImplementation(async () => { throw flattened(400, { error: { message: "Invalid schema for response_format 'response'" } }); });
    for (let i = 0; i < 10; i++) await classifyThread(snapshot(i), 'owner@example.test');
    expect(generateMock).toHaveBeenCalledTimes(2); // first defers, second pauses the classifier scope
    const model = { provider: 'codex', model: 'gpt-5.6-luna' };
    expect(b.activeCooldown([b.configKey(model, 'email_classifier')], T0)).not.toBeNull();
    expect(b.activeCooldown([b.providerKey(model), b.configKey(model)], T0)).toBeNull(); // note_creation keys untouched
  });

  it('a different provider is unaffected', async () => {
    generateMock.mockImplementation(async () => { throw flattened(429, { error: { message: 'usage limit', resets_at: (T0 + 3_600_000) / 1000 } }); });
    await classifyThread(snapshot(1), 'owner@example.test');
    modelMock.mockImplementation(async () => ({ provider: 'openai', model: 'gpt-x' }));
    generateMock.mockImplementation(good);
    expect(await classifyThread(snapshot(2), 'owner@example.test')).toMatchObject({ category: 'correspondence' });
  });

  it('healthy classification is unchanged', async () => {
    generateMock.mockImplementation(good);
    for (let i = 0; i < 5; i++) {
      expect(await classifyThread(snapshot(i), 'owner@example.test')).toMatchObject({ importance: 'important', category: 'correspondence', knowledge: 'extract' });
    }
    expect(generateMock).toHaveBeenCalledTimes(5);
  });

  it('P1-02: a pause is reported as a DEFERRAL (deferredUntilMs), a genuine failure is not', async () => {
    generateMock.mockImplementation(async () => { throw flattened(429, { error: { message: 'usage limit', resets_at: (T0 + 3_600_000) / 1000 } }); });
    const first = await classifyThread(snapshot(1), 'owner@example.test');
    expect(first.deferredUntilMs).toBeGreaterThan(T0); // the failing call armed the pause
    const gated = await classifyThread(snapshot(2), 'owner@example.test');
    expect(gated.deferredUntilMs).toBeGreaterThan(T0); // no call, deferred
    expect(generateMock).toHaveBeenCalledTimes(1);

    b.resetBackoffForTests(); fs.rmSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'), { force: true });
    generateMock.mockReset().mockImplementation(async () => { throw new Error('local failure'); });
    const failed = await classifyThread(snapshot(3), 'owner@example.test');
    expect(failed.deferredUntilMs).toBeUndefined(); // persistent failure, not a deferral
    expect(failed.category).toBeUndefined();
  });

  it('P1-02: classifierPausedUntil reflects the pause without any model call', async () => {
    const { classifierPausedUntil } = await import('./classify_thread.js');
    expect(await classifierPausedUntil()).toBeNull();
    b.armCooldown('codex', { kind: 'quota', retryAtMs: T0 + 3_600_000, message: 'x' }, T0);
    expect(await classifierPausedUntil()).toBe(T0 + 3_600_000 + 5_000);
    vi.setSystemTime(T0 + 2 * 3_600_000);
    expect(await classifierPausedUntil()).toBeNull(); // ends by itself
    expect(generateMock).not.toHaveBeenCalled();
  });
});
