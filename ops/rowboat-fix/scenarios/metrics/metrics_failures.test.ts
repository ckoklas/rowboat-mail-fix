import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { z } from 'zod';
import { APICallError } from 'ai';

// Identical file for base and corrected trees: provider failures. Prints METRIC lines.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-metrics-failures-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;
const { runMock, modelMock } = vi.hoisted(() => ({ runMock: vi.fn(), modelMock: vi.fn(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' })) }));
vi.mock('../runtime/assembly/headless-app.js', () => ({ runWhenPossible: runMock, toolInputPaths: () => new Set<string>() }));
vi.mock('../models/defaults.js', async (orig) => ({ ...(await orig<typeof import('../models/defaults.js')>()), getKgModel: modelMock }));
vi.mock('../services/service_logger.js', () => ({ serviceLogger: { log: vi.fn(async () => undefined), startRun: vi.fn(async () => ({ service: 's', runId: 'r', startedAt: Date.now() })) } }));
vi.mock('./version_history.js', () => ({ commitAll: vi.fn(async () => undefined), initRepo: vi.fn(async () => undefined) }));
vi.mock('./sources/sync_slack.js', () => ({ syncSlackKnowledgeSources: vi.fn(async () => []) }));

const SYNC_DIR = path.join(WORKDIR, 'gmail_sync');
const FILES = Array.from({ length: 12 }, (_, i) => `f${i}`);
const stamped = (n: string) => `---\nimportance: important\ncategory: correspondence\nknowledge: extract\nclassified_at: "2026-12-01T00:00:00Z"\n---\n\n# ${n}\n`;
const flattened = (status: number, body: unknown) => Object.assign(new Error(`Failed after 3 attempts [status ${status} — ${JSON.stringify(body)}]`), { name: 'HeadlessRunError' });
const metric = (o: unknown) => process.stdout.write('METRIC ' + JSON.stringify(o) + '\n');

async function loadGraph(): Promise<() => Promise<void>> {
  vi.resetModules();
  return (await import('./build_graph.js')).processAllSources;
}
async function cycles(run: () => Promise<void>, n: number): Promise<void> {
  for (let i = 0; i < n; i++) { await run(); vi.setSystemTime(Date.now() + 15_000); }
}

describe('metrics: graph builder under provider failure (12 pending sources)', () => {
  beforeEach(() => {
    fs.rmSync(WORKDIR, { recursive: true, force: true }); fs.mkdirSync(SYNC_DIR, { recursive: true });
    for (const f of FILES) fs.writeFileSync(path.join(SYNC_DIR, `${f}.md`), stamped(f));
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse('2026-12-09T12:00:00Z'));
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    runMock.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('quota exhaustion for ~50 min of 15 s cycles, then a process restart', async () => {
    runMock.mockImplementation(async () => { throw flattened(429, { error: { message: 'You have hit your ChatGPT subscription usage limit', resets_at: (Date.now() + 5 * 3_600_000) / 1000 } }); });
    let run = await loadGraph();
    await cycles(run, 200);
    const afterQuota = runMock.mock.calls.length;
    run = await loadGraph(); // restart
    await cycles(run, 20);
    metric({ scenario: 'quota-exhaustion', pendingSources: FILES.length, cycles: 200, modelCallsDuringQuota: afterQuota, modelCallsAfterRestart5min: runMock.mock.calls.length - afterQuota });
  });

  it('deterministic invalid-schema rejection for 20 min of 15 s cycles', async () => {
    runMock.mockImplementation(async () => { throw flattened(400, { error: { message: "Invalid schema for response_format 'response'" } }); });
    const run = await loadGraph();
    await cycles(run, 80);
    metric({ scenario: 'invalid-schema', pendingSources: FILES.length, cycles: 80, modelCalls20min: runMock.mock.calls.length });
  });
});

describe('metrics: generateObjectSafe wire attempts (retry: true)', () => {
  afterEach(() => vi.restoreAllMocks());
  const Schema = z.object({ ids: z.array(z.string()) });
  const counting = (make: () => Error | null, okText = '{"ids":[]}') => {
    let calls = 0;
    const model = { specificationVersion: 'v2', provider: 'fake', modelId: 'm', supportedUrls: {},
      doGenerate: async () => { calls++; const e = make(); if (e) throw e; return { content: [{ type: 'text' as const, text: okText }], finishReason: 'stop' as const, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }; },
      doStream: async () => { throw new Error('unused'); } } as never;
    return { model, calls: () => calls };
  };
  const api = (statusCode: number, isRetryable: boolean) => new APICallError({ message: `HTTP ${statusCode}`, url: 'https://p.example.test', requestBodyValues: {}, statusCode, responseHeaders: { 'retry-after-ms': '1' }, responseBody: '{"error":{"message":"x"}}', isRetryable });

  it.each([
    ['http-400-invalid-schema', () => api(400, false)],
    ['http-401-auth', () => api(401, false)],
    ['http-429-quota-non-retryable', () => api(429, false)],
    ['http-429-sdk-retryable', () => api(429, true)],
    ['http-503-sdk-retryable', () => api(503, true)],
  ])('wire attempts for %s', async (name, make) => {
    const { generateObjectSafe } = await import('../models/structured.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { model, calls } = counting(make as () => Error);
    await generateObjectSafe({ model, prompt: 'p', schema: Schema, retry: true, boundedRetry: true }).catch(() => undefined);
    metric({ scenario: `structured-${name}`, wireAttempts: calls() });
  });

  it('malformed model output (200 OK, unparseable)', async () => {
    const { generateObjectSafe } = await import('../models/structured.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { model, calls } = counting(() => null, 'not json at all');
    await generateObjectSafe({ model, prompt: 'p', schema: Schema, retry: true, boundedRetry: true }).catch(() => undefined);
    metric({ scenario: 'structured-malformed-output', wireAttempts: calls() });
  });
});
