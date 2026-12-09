import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WorkDir is read at module load; set it before any import below.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), "x-headless-backoff-test-"));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { runnerMock } = vi.hoisted(() => ({ runnerMock: { run: vi.fn(), start: vi.fn() } }));
vi.mock("../../di/container.js", () => ({ default: { resolve: () => runnerMock } }));
vi.mock("../../application/lib/chat-activity.js", () => ({ chatActivity: { activeCount: 0, waitUntilIdle: async () => undefined } }));
vi.mock("../../models/defaults.js", () => ({
  shouldDeferBackgroundTasks: async () => false,
  getDefaultModelAndProvider: async () => ({ provider: "codex", model: "gpt-5.6-luna" }),
}));

const h = await import("./headless-app.js");
const b = await import("../../knowledge/background_ai_backoff.js");

const T0 = Date.parse("2026-12-09T12:00:00Z");
const quotaText = (resetsInMs: number) =>
  `Failed after 3 attempts [status 429 — ${JSON.stringify({ error: { message: "usage limit", resets_at: (Date.now() + resetsInMs) / 1000 } })}]`;
const completed = { turnId: "t", outcome: { status: "completed" }, state: {}, summary: null };
const failedOutcome = (error: string) => ({ turnId: "t", outcome: { status: "failed", error }, state: {}, summary: null });
const named = { agentId: "x", message: "m", ...{ provider: "codex", model: "gpt-5.6-luna" } };

beforeEach(() => {
  fs.rmSync(path.join(WORKDIR, "knowledge_graph_backoff.json"), { force: true });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  runnerMock.run.mockReset();
  runnerMock.start.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("runWhenPossible provider backoff", () => {
  it("a quota failure delivered as a FAILED OUTCOME (the default) pauses later background runs without a provider call", async () => {
    runnerMock.run.mockResolvedValueOnce(failedOutcome(quotaText(2 * 3_600_000)));
    await h.runWhenPossible(named); // resolves (throwOnError is off), but recorded the quota
    await expect(h.runWhenPossible(named)).rejects.toBeInstanceOf(b.BackgroundAiCooldownError);
    expect(runnerMock.run).toHaveBeenCalledTimes(1);
  });

  it("a thrown failure also pauses, and the caller still receives its own error", async () => {
    const boom = Object.assign(new Error(quotaText(3_600_000)), { name: "HeadlessRunError" });
    runnerMock.run.mockRejectedValueOnce(boom);
    await expect(h.runWhenPossible(named)).rejects.toBe(boom);
    await expect(h.runWhenPossible(named)).rejects.toBeInstanceOf(b.BackgroundAiCooldownError);
  });

  it("another provider is unaffected", async () => {
    runnerMock.run.mockResolvedValueOnce(failedOutcome(quotaText(3_600_000)));
    await h.runWhenPossible(named);
    runnerMock.run.mockResolvedValueOnce(completed);
    await expect(h.runWhenPossible({ ...named, provider: "openai", model: "gpt-x" })).resolves.toBeDefined();
  });

  it("a request-specific failure (HTTP 400) does not pause the whole provider", async () => {
    runnerMock.run.mockResolvedValueOnce(failedOutcome('Failed [status 400 — {"error":{"message":"Invalid schema"}}]'));
    await h.runWhenPossible(named);
    runnerMock.run.mockResolvedValueOnce(completed);
    await expect(h.runWhenPossible(named)).resolves.toBeDefined();
  });

  it("a run that does not name its provider is never gated or attributed (the agent's own model is unknown)", async () => {
    b.armCooldown("codex", { kind: "quota", message: "x" }, T0);
    runnerMock.run.mockResolvedValue(failedOutcome(quotaText(3_600_000)));
    await h.runWhenPossible({ agentId: "x", message: "m" });
    await h.runWhenPossible({ agentId: "x", message: "m" });
    expect(runnerMock.run).toHaveBeenCalledTimes(2);
  });

  it("a model id WITHOUT a provider means the app-default provider, and is gated as such (live notes / background tasks that pin only a model)", async () => {
    runnerMock.run.mockResolvedValueOnce(failedOutcome(quotaText(3_600_000)));
    await h.runWhenPossible({ agentId: "x", message: "m", model: "some-pinned-model" });
    await expect(h.runWhenPossible({ agentId: "x", message: "m", model: "another-model" })).rejects.toBeInstanceOf(b.BackgroundAiCooldownError);
    await expect(h.runWhenPossible(named)).rejects.toBeInstanceOf(b.BackgroundAiCooldownError); // same provider
  });

  it("REVIEW P1-1: a user-initiated call (backoff: false) is never refused during a pause, and its failures do not arm one", async () => {
    b.armCooldown("codex", { kind: "quota", message: "x" }, T0);
    runnerMock.run.mockResolvedValueOnce(completed);
    await expect(h.runWhenPossible(named, { backoff: false })).resolves.toBeDefined(); // not refused
    b.resetBackoffForTests(); fs.rmSync(path.join(WORKDIR, "knowledge_graph_backoff.json"), { force: true });
    runnerMock.run.mockResolvedValueOnce(failedOutcome(quotaText(3_600_000)));
    await h.runWhenPossible(named, { backoff: false });
    runnerMock.run.mockResolvedValueOnce(completed);
    await expect(h.runWhenPossible(named)).resolves.toBeDefined(); // a user call's failure armed nothing
  });

  it("REVIEW P1-2: a request-shape pause armed by graph extraction (provider:model) does NOT block other background runs on that model", async () => {
    b.armCooldown(b.configKey({ provider: "codex", model: "gpt-5.6-luna" }), { kind: "invalid_request", status: 400, message: "bad batch" }, T0);
    runnerMock.run.mockResolvedValueOnce(completed);
    await expect(h.runWhenPossible(named)).resolves.toBeDefined();
  });

  it("REVIEW P1-2 (reverse): a completed background run does not erase the graph builder's request-shape pause or its strikes", async () => {
    const key = b.configKey({ provider: "codex", model: "gpt-5.6-luna" });
    b.armCooldown(key, { kind: "invalid_request", status: 400, message: "bad batch" }, T0);
    runnerMock.run.mockResolvedValueOnce(completed);
    await h.runWhenPossible(named);
    expect(b.activeCooldown([key], T0 + 60_000)).not.toBeNull();
  });

  it("pauses expire and background runs resume", async () => {
    runnerMock.run.mockResolvedValueOnce(failedOutcome(quotaText(60_000)));
    await h.runWhenPossible(named);
    vi.setSystemTime(T0 + 5 * 60_000);
    runnerMock.run.mockResolvedValueOnce(completed);
    await expect(h.runWhenPossible(named)).resolves.toBeDefined();
  });
});

describe("startWhenPossible provider backoff", () => {
  it("is gated while paused, records a later failure from the handle, and leaves the caller's done untouched", async () => {
    const boom = Object.assign(new Error(quotaText(3_600_000)), { name: "HeadlessRunError" });
    runnerMock.start.mockResolvedValueOnce({ turnId: "t", done: Promise.reject(boom) });
    const handle = await h.startWhenPossible(named);
    await expect(handle.done).rejects.toBe(boom);
    await Promise.resolve(); await Promise.resolve();
    await expect(h.startWhenPossible(named)).rejects.toBeInstanceOf(b.BackgroundAiCooldownError);
    expect(runnerMock.start).toHaveBeenCalledTimes(1);
  });

  it("manual triggers (startHeadlessAgent) are never gated", async () => {
    b.armCooldown("codex", { kind: "quota", message: "x" }, T0);
    runnerMock.start.mockResolvedValueOnce({ turnId: "t", done: Promise.resolve(completed) });
    await expect(h.startHeadlessAgent(named)).resolves.toBeDefined();
  });
});
