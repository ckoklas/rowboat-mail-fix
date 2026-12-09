import container from "../../di/container.js";
import { chatActivity } from "../../application/lib/chat-activity.js";
import { getDefaultModelAndProvider, shouldDeferBackgroundTasks } from "../../models/defaults.js";
import {
    BackgroundAiCooldownError,
    type KgModelRef,
    noteProviderFailure,
    providerPaused,
} from "../../knowledge/background_ai_backoff.js";
import {
    type HeadlessAgentHandle,
    type HeadlessAgentOptions,
    type HeadlessAgentResult,
    type IHeadlessAgentRunner,
} from "./headless.js";

function runner(): IHeadlessAgentRunner {
    return container.resolve<IHeadlessAgentRunner>("headlessAgentRunner");
}

export function startHeadlessAgent(
    options: HeadlessAgentOptions,
): Promise<HeadlessAgentHandle> {
    return runner().start(options);
}

export function runHeadlessAgent(
    options: HeadlessAgentOptions,
): Promise<HeadlessAgentResult & { turnId: string }> {
    return runner().run(options);
}

// When the user enabled "Defer background tasks while a chat is running"
// (recommended for local models — a background run competes with the chat
// for the same hardware), wait for the chat to go idle before starting.
// Re-check after each wake: another chat turn may have started meanwhile.
async function waitForChatIdleIfConfigured(): Promise<void> {
    while ((await shouldDeferBackgroundTasks()) && chatActivity.activeCount > 0) {
        await chatActivity.waitUntilIdle();
    }
}

// Provider backoff for unattended work (2026-12-09). Every background caller
// (agent notes, inline tasks, tagging, scheduled/pre-built jobs, live notes,
// background tasks, graph extraction/curation) enters through the two functions
// below, so one gate here keeps a throttled provider from being asked again and
// again by each of them. Manual triggers use startHeadlessAgent and are never
// gated. Only runs that NAME their provider are covered: a run that leaves the
// model to the agent's own configuration (e.g. scheduled agents) does not say
// which provider it will hit, and guessing could pause the wrong one.
async function namedModel(options: HeadlessAgentOptions): Promise<KgModelRef | null> {
    if (options.provider && options.model) return { provider: options.provider, model: options.model };
    // A model id without a provider means the app-default provider (HeadlessAgentOptions).
    if (options.model && !options.provider) {
        try {
            return { provider: (await getDefaultModelAndProvider()).provider, model: options.model };
        } catch {
            return null; // nothing configured: the run itself will say so
        }
    }
    return null;
}

function guardStart(model: KgModelRef | null): void {
    const paused = model && providerPaused(model);
    if (paused) throw new BackgroundAiCooldownError(paused.key, paused.untilMs, paused.kind);
}

type Settled = { outcome?: { status?: string; error?: string } };

// Observation must never break a run: any failure here is swallowed.
/** A run that settled: a failed outcome arrives as a VALUE (throwOnError is off by default). */
function observeSettled(model: KgModelRef | null, settled: Settled): void {
    try {
        const outcome = settled.outcome;
        if (model && outcome?.status === "failed" && typeof outcome.error === "string") {
            noteProviderFailure(model, Object.assign(new Error(outcome.error), { outcome }));
        }
    } catch { /* best-effort bookkeeping */ }
}

/** A run that threw (throwOnError, or an infrastructure failure). */
function observeThrown(model: KgModelRef | null, error: unknown): void {
    try {
        if (model) noteProviderFailure(model, error);
    } catch { /* best-effort bookkeeping */ }
}

/**
 * `backoff: false` opts a USER-initiated call out entirely (never refused during a pause, and
 * its failures do not arm one): e.g. the @rowboat instruction typed in the editor.
 */
export interface BackgroundRunBehavior { backoff?: boolean }

/** startHeadlessAgent for background work: honors the defer-while-chatting setting and provider backoff. */
export async function startWhenPossible(
    options: HeadlessAgentOptions,
    behavior: BackgroundRunBehavior = {},
): Promise<HeadlessAgentHandle> {
    await waitForChatIdleIfConfigured();
    const model = behavior.backoff === false ? null : await namedModel(options);
    guardStart(model);
    const handle = await startHeadlessAgent(options);
    // Side branch only: the caller still sees the original `done` (and its rejection).
    handle.done.then((settled) => observeSettled(model, settled), (err) => observeThrown(model, err));
    return handle;
}

/** runHeadlessAgent for background work: honors the defer-while-chatting setting and provider backoff. */
export async function runWhenPossible(
    options: HeadlessAgentOptions,
    behavior: BackgroundRunBehavior = {},
): Promise<HeadlessAgentResult & { turnId: string }> {
    await waitForChatIdleIfConfigured();
    const model = behavior.backoff === false ? null : await namedModel(options);
    guardStart(model);
    try {
        const result = await runHeadlessAgent(options);
        observeSettled(model, result);
        return result;
    } catch (err) {
        observeThrown(model, err);
        throw err;
    }
}

export { toolInputPaths } from "./headless.js";
