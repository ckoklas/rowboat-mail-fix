import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Headroom (2026-12-10): the slowest case here runs in 3.9 s on an idle machine against vitest's 5 s default, so a loaded or
// throttled container (the all-workspace run, one CPU) turned it into a spurious timeout. An explicit limit changes no
// assertion; the cases are bounded by their own work, not by time.
vi.setConfig({ testTimeout: 30_000 });


// WorkDir is read at module load; set it before any import below.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-graph-backoff-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { runMock, modelMock } = vi.hoisted(() => ({
  runMock: vi.fn(),
  modelMock: vi.fn(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' })),
}));
vi.mock('../runtime/assembly/headless-app.js', () => ({
  runWhenPossible: runMock,
  toolInputPaths: () => new Set<string>(),
}));
vi.mock('../models/defaults.js', async (orig) => ({ ...(await orig<typeof import('../models/defaults.js')>()), getKgModel: modelMock }));
vi.mock('../services/service_logger.js', () => ({
  serviceLogger: {
    log: vi.fn(async () => undefined),
    startRun: vi.fn(async () => ({ service: 'graph', runId: 'r', startedAt: Date.now() })),
  },
}));
vi.mock('./version_history.js', () => ({ commitAll: vi.fn(async () => undefined), initRepo: vi.fn(async () => undefined) }));
vi.mock('./sources/sync_slack.js', () => ({ syncSlackKnowledgeSources: vi.fn(async () => []) }));

let processAllSources: () => Promise<void>;
const SYNC_DIR = path.join(WORKDIR, 'gmail_sync');
const STATE = path.join(WORKDIR, 'knowledge_graph_state.json');
const T0 = Date.parse('2026-12-09T12:00:00Z');
const FILES = ['f1', 'f2', 'f3', 'f4', 'f5'];
const MIN = 60_000;
const HOUR = 60 * MIN;

const stamped = (n: string, extra = '') =>
  `---\nimportance: important\ncategory: correspondence\nknowledge: extract\nclassified_at: "2026-12-01T00:00:00Z"\n---\n\n# Subject ${n}\n${extra}`;

const flattened = (status: number, body: unknown) =>
  Object.assign(new Error(`Failed after 3 attempts. Last error: x [status ${status} — ${JSON.stringify(body)}]`), { name: 'HeadlessRunError' });
const quotaError = (resetsInMs: number) =>
  flattened(429, { error: { message: 'You have hit your ChatGPT subscription usage limit (plus plan).', resets_at: (Date.now() + resetsInMs) / 1000 } });
const schemaError = () => flattened(400, { error: { message: "Invalid schema for response_format 'response'" } });
const ok = async () => ({ turnId: 't', state: {}, outcome: { status: 'completed' }, summary: null });

const processedCount = () => (fs.existsSync(STATE) ? Object.keys(JSON.parse(fs.readFileSync(STATE, 'utf-8')).processedFiles).length : 0);
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** One graph-loop tick (the loop runs every 15 s). */
async function cycles(n: number): Promise<void> {
  for (let i = 0; i < n; i++) { await processAllSources(); advance(15_000); }
}

async function load(): Promise<void> {
  vi.resetModules();
  ({ processAllSources } = await import('./build_graph.js'));
}

beforeEach(async () => {
  fs.rmSync(WORKDIR, { recursive: true, force: true });
  fs.mkdirSync(SYNC_DIR, { recursive: true });
  for (const f of FILES) fs.writeFileSync(path.join(SYNC_DIR, `${f}.md`), stamped(f));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  runMock.mockReset();
  modelMock.mockImplementation(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' }));
  await load();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('graph builder under provider failure', () => {
  it('healthy path: every pending source is processed, once, in one cycle', async () => {
    runMock.mockImplementation(ok);
    await cycles(1);
    expect(runMock).toHaveBeenCalledTimes(5);
    expect(processedCount()).toBe(5);
    await cycles(3);
    expect(runMock).toHaveBeenCalledTimes(5); // nothing left to do
  });

  it('quota exhaustion: the first failure stops the queue; later cycles make zero calls; pending work is kept; it resumes after the reset', async () => {
    runMock.mockImplementation(async () => { throw quotaError(2 * HOUR); });
    await cycles(1);
    expect(runMock).toHaveBeenCalledTimes(1); // not 5
    expect(processedCount()).toBe(0);

    await cycles(200); // ~50 minutes of 15 s ticks
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(processedCount()).toBe(0);

    advance(3 * HOUR); // past the provider's reset time
    runMock.mockImplementation(ok);
    await cycles(1);
    expect(runMock).toHaveBeenCalledTimes(1 + 5);
    expect(processedCount()).toBe(5);
    await cycles(3);
    expect(runMock).toHaveBeenCalledTimes(1 + 5); // nothing paused, nothing left
  });

  it('changed content does not bypass an active provider quota pause', async () => {
    runMock.mockImplementation(async () => { throw quotaError(2 * HOUR); });
    await cycles(1);
    fs.writeFileSync(path.join(SYNC_DIR, 'f1.md'), stamped('f1', 'a genuinely new reply\n'));
    await cycles(3);
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it('a different provider is not paused by this one', async () => {
    runMock.mockImplementation(async () => { throw quotaError(2 * HOUR); });
    await cycles(1);
    modelMock.mockImplementation(async () => ({ provider: 'openai', model: 'gpt-x' }));
    runMock.mockImplementation(ok);
    await cycles(1);
    expect(processedCount()).toBe(5);
  });

  it('the pause survives a process restart', async () => {
    runMock.mockImplementation(async () => { throw quotaError(2 * HOUR); });
    await cycles(1);
    await load(); // restart
    await cycles(5);
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it('a deterministic request rejection is not re-sent every cycle', async () => {
    runMock.mockImplementation(async () => { throw schemaError(); });
    await cycles(1);
    expect(runMock).toHaveBeenCalledTimes(2); // first defers, second pauses the config
    await cycles(79); // 20 minutes of ticks
    const callsAfter20Min = runMock.mock.calls.length;
    expect(callsAfter20Min).toBeLessThanOrEqual(6); // before this change: 5 calls x 80 cycles = 400
    expect(processedCount()).toBe(0); // pending work preserved, nothing falsely marked processed
  });

  it('a deterministic rejection recovers when the configuration changes', async () => {
    runMock.mockImplementation(async () => { throw schemaError(); });
    await cycles(1);
    modelMock.mockImplementation(async () => ({ provider: 'codex', model: 'gpt-5.5' })); // corrected configuration
    runMock.mockImplementation(ok);
    await cycles(1);
    expect(processedCount()).toBe(5);
  });

  it('a deferred source is retried after its content changes, once the pause ends', async () => {
    runMock.mockImplementation(async () => { throw schemaError(); });
    await cycles(1);
    fs.writeFileSync(path.join(SYNC_DIR, 'f1.md'), stamped('f1', 'fixed up\n'));
    advance(20 * MIN); // config pause (15 min) has ended
    runMock.mockImplementation(ok);
    await cycles(1);
    expect(processedCount()).toBeGreaterThanOrEqual(1);
  });

  it('a transient network failure stops the queue after one call, then probes sparingly on an escalating pause', async () => {
    runMock.mockImplementation(async () => { throw new TypeError('fetch failed'); });
    await cycles(1);
    expect(runMock).toHaveBeenCalledTimes(1); // not 5
    await cycles(3); // 45 s: inside the first (1 min) pause
    expect(runMock).toHaveBeenCalledTimes(1);
    await cycles(8); // ~2.5 min in total: at most one probe, which re-arms a longer pause
    expect(runMock.mock.calls.length).toBeLessThanOrEqual(2);
    expect(processedCount()).toBe(0);
  });

  it('unwritable cooldown state: the quota pause still holds in-process, the warning says restart protection is lost, and writing resumes when storage returns', async () => {
    const realWrite = fs.writeFileSync;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((...a: Parameters<typeof fs.writeFileSync>) => {
      if (String(a[0]).includes('knowledge_graph_backoff.json')) throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
      return realWrite(...a);
    }) as typeof fs.writeFileSync);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });

    runMock.mockImplementation(async () => { throw quotaError(2 * HOUR); });
    await cycles(1);
    await cycles(100);
    expect(runMock).toHaveBeenCalledTimes(1); // still no storm, with nothing on disk
    expect(fs.existsSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'))).toBe(false);
    expect(processedCount()).toBe(0); // pending work kept
    expect(errors.some((e) => /NOT survive a restart/.test(e))).toBe(true); // accurate error report
    expect(logs.some((l) => /could not be saved/.test(l))).toBe(true); // and in the pause notice

    spy.mockRestore(); // storage is writable again
    advance(3 * HOUR);
    runMock.mockImplementation(ok);
    await cycles(1);
    expect(runMock).toHaveBeenCalledTimes(1 + 5);
    expect(processedCount()).toBe(5);
  });

  it('REVIEW P2-3: curation falling due during a provider pause does NOT burn its daily stamp', async () => {
    runMock.mockImplementation(async () => { throw quotaError(3 * HOUR); });
    await cycles(1); // arms the pause
    const { curateNotes } = await import('./build_graph.js');
    await curateNotes();
    const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf-8')) : {};
    expect(st.lastCurationTime).toBeUndefined(); // not stamped: it will run when the pause ends
  });
});
