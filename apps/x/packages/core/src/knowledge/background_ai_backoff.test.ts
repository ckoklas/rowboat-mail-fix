import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WorkDir is read at module load; set it before the dynamic import.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-ai-backoff-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;
const STATE = path.join(WORKDIR, 'knowledge_graph_backoff.json');
const b = await import('./background_ai_backoff.js');
type Failure = import('../models/ai-error.js').AiFailure;

const T0 = Date.parse('2026-12-09T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const quota = (retryAtMs?: number): Failure => ({ kind: 'quota', status: 429, retryAtMs, message: 'usage limit' });
const codex = { provider: 'codex', model: 'gpt-5.6-luna' };

beforeEach(() => {
  b.resetBackoffForTests();
  fs.rmSync(STATE, { force: true });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.spyOn(Math, 'random').mockReturnValue(0); // no jitter: exact ladder values
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('provider cooldowns', () => {
  it('honors a provider-stated reset time, then lifts at the deadline', () => {
    const until = b.armCooldown('codex', quota(T0 + 3 * HOUR), T0);
    expect(until).toBe(T0 + 3 * HOUR + 5_000);
    expect(b.activeCooldown(['codex'], T0 + 3 * HOUR)).not.toBeNull();
    expect(b.activeCooldown(['codex'], T0 + 3 * HOUR + 5_001)).toBeNull();
  });

  it('clamps absurd or past reset times', () => {
    expect(b.armCooldown('a', quota(T0 + 10 * 24 * HOUR), T0)).toBe(T0 + 24 * HOUR);
    expect(b.armCooldown('b', quota(T0 - HOUR), T0)).toBe(T0 + 30_000);
  });

  it('without provider metadata: escalating ladder, per failure domain, capped', () => {
    expect(b.armCooldown('codex', quota(), T0) - T0).toBe(30 * MIN);
    // fails again right after the pause lifts: escalates
    const t1 = T0 + 31 * MIN;
    expect(b.armCooldown('codex', quota(), t1) - t1).toBe(HOUR);
    let t = t1; let last = 0;
    for (let i = 0; i < 6; i++) { t += 7 * HOUR; last = b.armCooldown('codex', quota(), t) - t; }
    expect(last).toBeLessThanOrEqual(6 * HOUR);
    // a long quiet spell resets the ladder
    const quiet = t + 48 * HOUR;
    expect(b.armCooldown('codex', quota(), quiet) - quiet).toBe(30 * MIN);
  });

  it('a failure reported during an active pause is the same episode: it does not escalate the ladder', () => {
    const first = b.armCooldown('codex', quota(), T0);
    expect(first - T0).toBe(30 * MIN);
    b.armCooldown('codex', quota(), T0 + MIN); // an in-flight call failing late
    b.armCooldown('codex', quota(), T0 + 2 * MIN);
    const t = first + MIN; // pause ended; the next real failure is strike 2, not 4
    expect(b.armCooldown('codex', quota(), t) - t).toBe(HOUR);
  });

  it('never shortens a pause that is already active', () => {
    const long = b.armCooldown('codex', quota(T0 + 5 * HOUR), T0);
    const again = b.armCooldown('codex', { kind: 'transient', message: 'x' }, T0 + MIN);
    expect(again).toBe(long);
  });

  it("another provider, or another model of the same provider's config scope, is unaffected", () => {
    b.armCooldown(b.providerKey(codex), quota(T0 + HOUR), T0);
    expect(b.activeCooldown([b.providerKey({ provider: 'openai', model: 'gpt-x' }), b.configKey({ provider: 'openai', model: 'gpt-x' })], T0)).toBeNull();

    b.armCooldown(b.configKey(codex), { kind: 'model_unavailable', status: 404, message: 'gone' }, T0);
    expect(b.activeCooldown([b.configKey({ provider: 'codex', model: 'gpt-other' })], T0)).toBeNull();
    expect(b.activeCooldown([b.configKey(codex)], T0)).not.toBeNull();
  });

  it('a success clears its OWN config pause, but not a provider-wide one (a small call proves nothing about a throttle)', () => {
    b.armCooldown(b.configKey(codex), { kind: 'model_unavailable', message: 'x' }, T0);
    b.armCooldown(b.providerKey(codex), quota(), T0);
    b.noteBackgroundSuccess(codex);
    expect(b.activeCooldown([b.configKey(codex)], T0)).toBeNull();
    expect(b.activeCooldown([b.providerKey(codex)], T0)).not.toBeNull();
  });

  it('a far-future deadline is repaired ONCE and persisted: it ends MAX from the repair and does not slide', () => {
    fs.writeFileSync(STATE, JSON.stringify({ version: 1, sources: {}, cooldowns: { codex: { until: new Date(T0 + 30 * 24 * HOUR).toISOString(), kind: 'quota', strikes: 1, reason: 'x' } } }));
    expect(b.activeCooldown(['codex'], T0)?.untilMs).toBe(T0 + 24 * HOUR);
    expect(b.activeCooldown(['codex'], T0 + 12 * HOUR)?.untilMs).toBe(T0 + 24 * HOUR); // still the same deadline
    expect(b.activeCooldown(['codex'], T0 + 25 * HOUR)).toBeNull(); // and it ends
  });

  it('a corrupt deadline in the stored entry does not throw when arming again', () => {
    fs.writeFileSync(STATE, JSON.stringify({ version: 1, sources: {}, cooldowns: { codex: { until: 'not-a-date', kind: 'quota', strikes: 3, reason: 'x' } } }));
    expect(() => b.armCooldown('codex', quota(), T0)).not.toThrow();
    expect(b.activeCooldown(['codex'], T0 + MIN)).not.toBeNull();
  });

  it('persisted deadlines are clamped on read (a clock that was ahead cannot create a longer pause than the maximum)', () => {
    fs.writeFileSync(STATE, JSON.stringify({ version: 1, sources: {}, cooldowns: { codex: { until: new Date(T0 + 30 * 24 * HOUR).toISOString(), kind: 'quota', strikes: 1, reason: 'x' } } }));
    expect(b.activeCooldown(['codex'], T0)?.untilMs).toBe(T0 + 24 * HOUR);
  });

  it('survives a process restart (state is on disk)', async () => {
    b.armCooldown('codex', quota(T0 + HOUR), T0);
    vi.resetModules();
    const again = await import('./background_ai_backoff.js');
    expect(again.activeCooldown(['codex'], T0 + 30 * MIN)).not.toBeNull();
  });

  it('retention is bounded', () => {
    for (let i = 0; i < 40; i++) b.armCooldown(`p${i}`, quota(T0 + HOUR), T0);
    expect(Object.keys(JSON.parse(fs.readFileSync(STATE, 'utf-8')).cooldowns).length).toBeLessThanOrEqual(20);
  });
});

describe('source deferral', () => {
  const file = path.join(WORKDIR, 'gmail_sync', 's1.md');
  beforeEach(() => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'original content');
  });
  const fail: Failure = { kind: 'invalid_request', status: 400, message: 'bad request' };

  it('keeps a deferred source out of the queue until its retry time', () => {
    const retryAt = b.deferSource(file, b.contentHash('original content'), codex, fail, T0);
    expect(retryAt).toBe(T0 + 15 * MIN);
    expect(b.filterDeferredSources([file], codex, T0 + 14 * MIN).deferred).toEqual([file]);
    expect(b.filterDeferredSources([file], codex, T0 + 15 * MIN).runnable).toEqual([file]);
  });

  it('escalates for the same content and config, capped at a day', () => {
    const h = b.contentHash('original content');
    const waits = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(() => { const r = b.deferSource(file, h, codex, fail, T0); return r - T0; });
    expect(waits.slice(0, 3)).toEqual([15 * MIN, 30 * MIN, 60 * MIN]);
    expect(Math.max(...waits)).toBe(24 * HOUR);
  });

  it('changed content makes it eligible immediately (a legitimate recovery)', () => {
    b.deferSource(file, b.contentHash('original content'), codex, fail, T0);
    fs.writeFileSync(file, 'edited content');
    expect(b.filterDeferredSources([file], codex, T0 + MIN).runnable).toEqual([file]);
  });

  it('a changed model configuration makes it eligible immediately', () => {
    b.deferSource(file, b.contentHash('original content'), codex, fail, T0);
    expect(b.filterDeferredSources([file], { provider: 'codex', model: 'gpt-5.5' }, T0 + MIN).runnable).toEqual([file]);
  });

  it('retention is bounded', () => {
    for (let i = 0; i < 250; i++) b.deferSource(path.join(WORKDIR, 'gmail_sync', `x${i}.md`), 'h', codex, fail, T0 + i);
    expect(Object.keys(JSON.parse(fs.readFileSync(STATE, 'utf-8')).sources).length).toBeLessThanOrEqual(200);
  });
});

describe('recordBackgroundFailure policy', () => {
  const ctx = (failuresInRun = 0) => ({ model: codex, sourcePath: path.join(WORKDIR, 'gmail_sync', 'p.md'), sourceContent: 'c', failuresInRun });
  const flattened = (status: number, body: unknown) => new Error(`Failed [status ${status} — ${JSON.stringify(body)}]`);

  it('quota stops the whole queue at the first failure and pauses the provider until the reset', () => {
    const d = b.recordBackgroundFailure(flattened(429, { error: { message: 'usage limit', resets_at: (T0 + 2 * HOUR) / 1000 } }), ctx(), T0);
    expect(d).toMatchObject({ action: 'stop', scope: 'provider' });
    expect(d.untilMs).toBe(T0 + 2 * HOUR + 5_000);
    expect(b.activeCooldown([b.providerKey(codex)], T0 + HOUR)).not.toBeNull();
  });

  it.each([
    ['auth', flattened(401, {})],
    ['transient 503', flattened(503, {})],
    ['network', new TypeError('fetch failed')],
    ['rate limit', flattened(429, { error: { message: 'slow down' } })],
  ])('%s stops the queue with a provider pause', (_n, error) => {
    expect(b.recordBackgroundFailure(error, ctx(), T0)).toMatchObject({ action: 'stop', scope: 'provider' });
  });

  it('an unavailable model pauses that provider+model only', () => {
    const d = b.recordBackgroundFailure(flattened(404, {}), ctx(), T0);
    expect(d).toMatchObject({ action: 'stop', scope: 'config' });
    expect(b.activeCooldown([b.providerKey(codex)], T0 + MIN)).toBeNull();
    expect(b.activeCooldown([b.configKey(codex)], T0 + MIN)).not.toBeNull();
  });

  it('a first deterministic rejection defers only that source and continues; the second pauses the config', () => {
    expect(b.recordBackgroundFailure(flattened(400, { error: { message: 'Invalid schema' } }), ctx(0), T0)).toMatchObject({ action: 'continue', scope: 'source' });
    expect(b.recordBackgroundFailure(flattened(400, { error: { message: 'Invalid schema' } }), ctx(1), T0)).toMatchObject({ action: 'stop', scope: 'config' });
  });

  it('an unrecognized failure is bounded to three per run', () => {
    expect(b.recordBackgroundFailure(new Error('boom'), ctx(0), T0).action).toBe('continue');
    expect(b.recordBackgroundFailure(new Error('boom'), ctx(1), T0).action).toBe('continue');
    // …and pauses only the request shape (config scope), never the whole provider.
    expect(b.recordBackgroundFailure(new Error('boom'), ctx(2), T0)).toMatchObject({ action: 'stop', scope: 'config' });
    expect(b.activeCooldown([b.providerKey(codex)], T0 + 1)).toBeNull();
  });

  it('cancellation and an already-active pause record nothing', () => {
    expect(b.recordBackgroundFailure(Object.assign(new Error('x'), { name: 'AbortError' }), ctx(), T0)).toMatchObject({ action: 'stop', scope: 'none' });
    expect(b.recordBackgroundFailure(new b.BackgroundAiCooldownError('codex', T0 + HOUR, 'quota'), ctx(), T0)).toMatchObject({ action: 'stop', scope: 'none' });
    expect(fs.existsSync(STATE)).toBe(false);
  });
});

describe('unwritable state (in-memory fallback)', () => {
  const failWrites = () => {
    const realWrite = fs.writeFileSync;
    return vi.spyOn(fs, 'writeFileSync').mockImplementation(((...a: Parameters<typeof fs.writeFileSync>) => {
      if (String(a[0]).includes('knowledge_graph_backoff.json')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return realWrite(...a);
    }) as typeof fs.writeFileSync);
  };

  it('a quota pause is still enforced in this process when it cannot be saved, and the failure is reported', () => {
    const spy = failWrites();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    b.armCooldown(b.providerKey(codex), quota(T0 + 3 * HOUR), T0);
    expect(fs.existsSync(STATE)).toBe(false); // nothing on disk…
    expect(b.activeCooldown([b.providerKey(codex)], T0 + HOUR)).not.toBeNull(); // …but still enforced
    expect(b.backoffPersistence()).toMatchObject({ persisted: false });
    expect(b.backoffPersistence().error).toMatch(/EACCES/);
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0][0])).toMatch(/NOT survive a restart/);
    spy.mockRestore();
  });

  it('keeps enforcing across repeated failed saves, logging sparingly (not on every call)', () => {
    const spy = failWrites();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    b.armCooldown(b.providerKey(codex), quota(T0 + 3 * HOUR), T0);
    for (let i = 0; i < 20; i++) b.deferSource(path.join(WORKDIR, `s${i}.md`), 'h', codex, { kind: 'invalid_request', message: 'x' }, T0);
    expect(err.mock.calls.length).toBeLessThanOrEqual(2);
    expect(b.activeCooldown([b.providerKey(codex)], T0 + HOUR)).not.toBeNull();
    spy.mockRestore();
  });

  it('recovers when storage becomes writable: unsaved state is flushed and the status clears', () => {
    const spy = failWrites();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    b.armCooldown(b.providerKey(codex), quota(T0 + 3 * HOUR), T0);
    spy.mockRestore(); // storage is back
    b.deferSource(path.join(WORKDIR, 'later.md'), 'h', codex, { kind: 'invalid_request', message: 'x' }, T0 + MIN); // next save flushes everything
    const onDisk = JSON.parse(fs.readFileSync(STATE, 'utf-8'));
    expect(onDisk.cooldowns.codex).toBeDefined(); // the earlier, unsaved pause reached disk
    expect(Object.keys(onDisk.sources)).toHaveLength(1);
    expect(b.backoffPersistence()).toEqual({ persisted: true });
  });

  it('a deliberately deleted state file still means a clean slate when nothing is unsaved', () => {
    b.armCooldown(b.providerKey(codex), quota(T0 + 3 * HOUR), T0);
    fs.rmSync(STATE);
    expect(b.activeCooldown([b.providerKey(codex)], T0 + MIN)).toBeNull();
  });

  it('after an operator clean slate, a LATER corrupt file does not resurrect the cleared pause from a stale copy', () => {
    b.armCooldown(b.providerKey(codex), quota(T0 + 3 * HOUR), T0);
    fs.rmSync(STATE);
    expect(b.activeCooldown([b.providerKey(codex)], T0 + MIN)).toBeNull(); // clean slate; memory forgotten
    fs.writeFileSync(STATE, '{ truncated');
    expect(b.activeCooldown([b.providerKey(codex)], T0 + MIN)).toBeNull();
  });

  it('an unreadable (not missing) state file falls back to what this process already knows', () => {
    b.armCooldown(b.providerKey(codex), quota(T0 + 3 * HOUR), T0);
    fs.writeFileSync(STATE, '{ truncated');
    expect(b.activeCooldown([b.providerKey(codex)], T0 + MIN)).not.toBeNull();
  });
});
