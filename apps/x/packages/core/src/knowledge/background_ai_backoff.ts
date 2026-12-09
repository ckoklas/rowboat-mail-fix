import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { WorkDir } from '../config/config.js';
import { classifyAiError, type AiFailure } from '../models/ai-error.js';

// Background AI backoff for the knowledge-graph builder (2026-12-09).
//
// Why: a failed note_creation batch stayed eligible and was re-attempted by the
// 15 s graph loop forever — every source in the queue, every cycle — so one
// quota rejection or one deterministic bad request became thousands of calls.
// This keeps the work PENDING (nothing is marked processed) but stops asking:
//
//   cooldowns — a provider (quota, throttling, auth, transient) or a
//     provider+model (unavailable model, repeated deterministic rejection) is
//     paused until a deadline. One failure stops the whole queue. Provider-
//     stated reset times are honored; otherwise an escalating, jittered ladder.
//   sources — a source file that failed deterministically is deferred with an
//     escalating retry time. It is eligible again when its content changes, the
//     model configuration changes, or retryAt passes. A provider cooldown is
//     checked first, so changed content never bypasses an active quota pause.
//
// State lives in its own small JSON file (bounded; ignored by older builds;
// delete it, or reset the graph state, to clear). It is not part of
// knowledge_graph_state.json so the graph builder's in-memory state saves
// cannot clobber it.

const FILE = path.join(WorkDir, 'knowledge_graph_backoff.json');

const MAX_SOURCES = 200;
const MAX_COOLDOWNS = 20;
const EPISODE_RESET_MS = 30 * 60_000;
const MIN_COOLDOWN_MS = 30_000;
const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60_000;

interface CooldownEntry { until: string; kind: string; strikes: number; reason: string }
interface SourceEntry { failures: number; retryAt: string; kind: string; hash: string; configKey: string; reason: string }
interface Store { version: 1; cooldowns: Record<string, CooldownEntry>; sources: Record<string, SourceEntry> }

export interface KgModelRef { provider: string; model: string }
export const providerKey = (m: KgModelRef): string => m.provider;
/**
 * Config-scope pause key. `scope` names a use case (e.g. 'email_classifier') so
 * a rejection that is specific to ONE request shape — a schema the provider
 * refuses — cannot pause a different use case on the same model. Account-wide
 * failures (quota, auth, throttling) use the unscoped provider key instead.
 */
export const configKey = (m: KgModelRef, scope?: string): string => `${m.provider}:${m.model}${scope ? `#${scope}` : ''}`;

/** Raised instead of calling the provider while its cooldown is active. */
export class BackgroundAiCooldownError extends Error {
    constructor(readonly key: string, readonly untilMs: number, readonly kind: string) {
        super(`Background AI paused for ${key} until ${new Date(untilMs).toISOString()} (${kind})`);
        this.name = 'BackgroundAiCooldownError';
    }
}

// In-process copy of the store. It is authoritative while the last write FAILED
// (`dirty`): a confirmed quota pause must still stop further requests in this
// process when the work dir is unwritable. It does NOT survive a restart — that
// protection exists only while persistence works, and is reported as such.
let memory: Store | null = null;
let dirty = false;
let persistFailure: { message: string; since: string; loggedAt: number } | null = null;
const PERSIST_LOG_EVERY_MS = 10 * 60_000;
const empty = (): Store => ({ version: 1, cooldowns: {}, sources: {} });

function load(): Store {
    try {
        const parsed = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Partial<Store>;
        // Unsaved state is newer than whatever is on disk.
        if (dirty && memory) return memory;
        return { version: 1, cooldowns: parsed.cooldowns ?? {}, sources: parsed.sources ?? {} };
    } catch (err) {
        // A missing file with nothing unsaved is a deliberate clean slate (an operator
        // deleted it); anything else (unreadable, corrupt) falls back to what we know.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !dirty) {
            memory = null; // the operator's clean slate must not be resurrected from a stale copy later
            return empty();
        }
        return memory ?? empty();
    }
}

/** Test hook: forget in-process state, as a fresh process would. */
export function resetBackoffForTests(): void {
    memory = null;
    dirty = false;
    persistFailure = null;
}

/** Whether pause state is currently being persisted (restart protection), for status/logging. */
export function backoffPersistence(): { persisted: boolean; error?: string; since?: string } {
    return persistFailure ? { persisted: false, error: persistFailure.message, since: persistFailure.since } : { persisted: true };
}

function save(store: Store, now: number): void {
    // Bounded retention: drop long-expired cooldowns, then cap by soonest-to-expire.
    for (const [key, c] of Object.entries(store.cooldowns)) {
        if (Date.parse(c.until) + EPISODE_RESET_MS < now) delete store.cooldowns[key];
    }
    const trim = <T>(rec: Record<string, T>, max: number, when: (v: T) => string) => {
        const keys = Object.keys(rec);
        if (keys.length <= max) return;
        keys.sort((a, b) => Date.parse(when(rec[a])) - Date.parse(when(rec[b])));
        for (const k of keys.slice(0, keys.length - max)) delete rec[k];
    };
    trim(store.cooldowns, MAX_COOLDOWNS, (c) => c.until);
    trim(store.sources, MAX_SOURCES, (s) => s.retryAt);
    memory = store;
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        const tmp = `${FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
        fs.renameSync(tmp, FILE);
        dirty = false;
        if (persistFailure) {
            console.warn('[BackgroundAI] Cooldown state is being persisted again; restart protection restored.');
            persistFailure = null;
        }
    } catch (err) {
        dirty = true; // keep enforcing from memory; flush on the next successful save
        const message = err instanceof Error ? err.message : String(err);
        const nowMs = Date.now();
        if (!persistFailure || nowMs - persistFailure.loggedAt >= PERSIST_LOG_EVERY_MS) {
            console.error(`[BackgroundAI] Could not persist cooldown state (${message}). Pauses are enforced in this process, but they will NOT survive a restart until the work directory is writable.`);
            persistFailure = { message, since: persistFailure?.since ?? new Date(nowMs).toISOString(), loggedAt: nowMs };
        }
    }
}

const jitter = (ms: number): number => Math.round(ms * (1 + 0.2 * Math.random()));

/** base * 2^(n-1), capped. n >= 1. */
const ladder = (n: number, baseMs: number, capMs: number): number => Math.min(capMs, baseMs * 2 ** (n - 1));

function cooldownMs(failure: AiFailure, strikes: number, now: number): number {
    // A deadline the provider named is honored as stated (clamped for clock skew).
    if (failure.retryAtMs !== undefined && (failure.kind === 'quota' || failure.kind === 'rate_limit' || failure.kind === 'transient')) {
        const wait = failure.retryAtMs - now + 5_000;
        return Math.min(MAX_QUOTA_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, wait));
    }
    switch (failure.kind) {
        case 'quota': return jitter(ladder(strikes, 30 * 60_000, 6 * 60 * 60_000));
        case 'auth': return jitter(ladder(strikes, 15 * 60_000, 60 * 60_000));
        case 'invalid_request':
        case 'model_unavailable': return jitter(ladder(strikes, 15 * 60_000, 24 * 60 * 60_000));
        default: return jitter(ladder(strikes, 60_000, 15 * 60_000)); // rate_limit, transient, unknown
    }
}

/** The active cooldown covering any of `keys`, or null. */
export function activeCooldown(keys: string[], now: number = Date.now()): { key: string; untilMs: number; kind: string } | null {
    const store = load();
    let best: { key: string; untilMs: number; kind: string } | null = null;
    let repaired = false;
    for (const key of keys) {
        const c = store.cooldowns[key];
        let until = c ? Date.parse(c.until) : NaN;
        // A deadline further out than any pause we ever arm (a clock that was ahead when it was
        // written) is repaired ONCE and persisted, so it ends MAX from now instead of sliding.
        if (c && Number.isFinite(until) && until > now + MAX_QUOTA_COOLDOWN_MS) {
            until = now + MAX_QUOTA_COOLDOWN_MS;
            c.until = new Date(until).toISOString();
            repaired = true;
        }
        if (Number.isFinite(until) && until > now && (!best || until > best.untilMs)) {
            best = { key, untilMs: until, kind: c.kind };
        }
    }
    if (repaired) save(store, now);
    return best;
}

/** Pause `key` according to the failure; returns the deadline (epoch ms). */
export function armCooldown(key: string, failure: AiFailure, now: number = Date.now()): number {
    const store = load();
    const prev = store.cooldowns[key];
    // Failing again soon after a pause ENDED escalates; a quiet spell resets.
    // A failure reported while the pause is still active (a call that was
    // already in flight) is the same episode and does not escalate it.
    const prevUntil = prev && Number.isFinite(Date.parse(prev.until)) ? Date.parse(prev.until) : 0;
    const active = prevUntil > now;
    // Nothing new is learned from a ladder-based failure inside an active pause.
    if (active && failure.retryAtMs === undefined) return prevUntil;
    const strikes = prev === undefined ? 1 : active ? prev.strikes : now < prevUntil + EPISODE_RESET_MS ? prev.strikes + 1 : 1;
    // Never shorten an active pause.
    const until = Math.max(now + cooldownMs(failure, strikes, now), prevUntil);
    store.cooldowns[key] = { until: new Date(until).toISOString(), kind: failure.kind, strikes, reason: failure.message };
    save(store, now);
    return until;
}

/**
 * A successful call clears the pause of ITS OWN request shape (config scope) and
 * the source deferrals it covered. It deliberately leaves provider-wide entries
 * alone: a small call succeeding (say the classifier) proves nothing about the
 * large request that armed a throttle, and erasing its strikes would reset the
 * escalation ladder. Provider pauses simply expire; strikes decay on their own.
 */
export function noteBackgroundSuccess(model: KgModelRef, sourcePaths: string[] = [], scope?: string): void {
    const store = load();
    let changed = false;
    const own = configKey(model, scope);
    if (store.cooldowns[own]) { delete store.cooldowns[own]; changed = true; }
    for (const p of sourcePaths) {
        const rel = path.relative(WorkDir, p);
        if (store.sources[rel]) { delete store.sources[rel]; changed = true; }
    }
    if (changed) save(store, Date.now());
}

export function contentHash(content: string): string {
    return crypto.createHash('sha256').update(content).digest('hex');
}

/** Defer one source after a deterministic failure; returns its retry time. */
export function deferSource(filePath: string, hash: string, model: KgModelRef, failure: AiFailure, now: number = Date.now()): number {
    const store = load();
    const rel = path.relative(WorkDir, filePath);
    const prev = store.sources[rel];
    // Failures for the same content+config escalate; anything else starts over.
    const failures = prev && prev.hash === hash && prev.configKey === configKey(model) ? prev.failures + 1 : 1;
    const retryAt = now + jitter(ladder(failures, 15 * 60_000, 24 * 60 * 60_000));
    store.sources[rel] = { failures, retryAt: new Date(retryAt).toISOString(), kind: failure.kind, hash, configKey: configKey(model), reason: failure.message };
    save(store, now);
    return retryAt;
}

/**
 * Drop sources that are still deferred (same content, same model config, retry
 * time not reached). Changed content or model config makes a source eligible
 * again; unreadable files are kept (the normal path reports them).
 */
export function filterDeferredSources(files: string[], model: KgModelRef, now: number = Date.now()): { runnable: string[]; deferred: string[] } {
    const store = load();
    if (Object.keys(store.sources).length === 0) return { runnable: files, deferred: [] };
    const runnable: string[] = [];
    const deferred: string[] = [];
    for (const file of files) {
        const entry = store.sources[path.relative(WorkDir, file)];
        if (!entry || Date.parse(entry.retryAt) <= now || entry.configKey !== configKey(model)) {
            runnable.push(file);
            continue;
        }
        try {
            if (contentHash(fs.readFileSync(file, 'utf-8')) !== entry.hash) {
                runnable.push(file);
                continue;
            }
        } catch {
            runnable.push(file);
            continue;
        }
        deferred.push(file);
    }
    return { runnable, deferred };
}

/**
 * The active PROVIDER-WIDE pause, if any. Generic background callers (the agent runner,
 * event routing) gate on this only: a request-shape pause armed by one use case (graph
 * extraction, the classifier) must not stop unrelated work on the same model.
 */
export function providerPaused(model: KgModelRef, now: number = Date.now()) {
    return activeCooldown([providerKey(model)], now);
}

/** The active pause covering this provider/model (and optional use-case scope), if any. */
export function pausedFor(model: KgModelRef, scope?: string, now: number = Date.now()) {
    return activeCooldown([providerKey(model), configKey(model, scope)], now);
}

const PROVIDER_WIDE: AiFailure['kind'][] = ['quota', 'rate_limit', 'auth', 'transient'];

/**
 * For callers that cannot tell one request shape from another (the generic
 * background runner): arm a PROVIDER pause only for failures that hold
 * account-wide, and ignore request-specific ones (bad request, unknown model).
 */
export function noteProviderFailure(model: KgModelRef, error: unknown, now: number = Date.now()): AiFailure {
    const failure = classifyAiError(error, now);
    if (PROVIDER_WIDE.includes(failure.kind)) armCooldown(providerKey(model), failure, now);
    return failure;
}

export interface FailureDecision {
    action: 'stop' | 'continue';
    failure: AiFailure;
    scope: 'provider' | 'config' | 'source' | 'none';
    untilMs?: number;
}

/** Consecutive non-fatal failures in one run before the queue is stopped anyway. */
const RUN_FAILURE_LIMIT = 3;
const RUN_DETERMINISTIC_LIMIT = 2;

/**
 * Decide what a failed background note-creation attempt means for the rest of
 * the queue, and record it. `failuresInRun` counts earlier "continue" outcomes
 * in the same run.
 */
export function recordBackgroundFailure(
    error: unknown,
    ctx: { model: KgModelRef; scope?: string; sourcePath?: string; sourceContent?: string; failuresInRun: number },
    now: number = Date.now(),
): FailureDecision {
    if (error instanceof BackgroundAiCooldownError) {
        return { action: 'stop', scope: 'none', failure: { kind: 'transient', message: error.message }, untilMs: error.untilMs };
    }
    const failure = classifyAiError(error, now);
    switch (failure.kind) {
        case 'cancelled':
            return { action: 'stop', scope: 'none', failure };
        case 'quota':
        case 'rate_limit':
        case 'auth':
        case 'transient':
            // Provider-wide: the rest of the queue would fail the same way.
            return { action: 'stop', scope: 'provider', failure, untilMs: armCooldown(providerKey(ctx.model), failure, now) };
        case 'model_unavailable':
            return { action: 'stop', scope: 'config', failure, untilMs: armCooldown(configKey(ctx.model, ctx.scope), failure, now) };
        default: {
            // invalid_request / malformed_output / unknown: possibly specific to
            // this source, so defer it and continue — until it repeats.
            const deterministic = failure.kind === 'invalid_request';
            const limit = deterministic ? RUN_DETERMINISTIC_LIMIT : RUN_FAILURE_LIMIT;
            let untilMs: number | undefined;
            if (ctx.sourcePath && ctx.sourceContent !== undefined) {
                untilMs = deferSource(ctx.sourcePath, contentHash(ctx.sourceContent), ctx.model, failure, now);
            }
            if (ctx.failuresInRun + 1 >= limit) {
                // Malformed/unknown failures are about THIS request shape, not the account:
                // pause the config scope, never the whole provider.
                return { action: 'stop', scope: 'config', failure, untilMs: armCooldown(configKey(ctx.model, ctx.scope), failure, now) };
            }
            return { action: 'continue', scope: 'source', failure, untilMs };
        }
    }
}
