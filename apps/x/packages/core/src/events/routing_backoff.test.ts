import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), "x-routing-backoff-test-"));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { generateMock } = vi.hoisted(() => ({ generateMock: vi.fn() }));
vi.mock("../models/structured.js", () => ({ generateObjectSafe: generateMock }));
vi.mock("../analytics/usage.js", () => ({ captureLlmUsage: vi.fn() }));
vi.mock("../analytics/use_case.js", () => ({ withUseCase: (_c: unknown, fn: () => unknown) => fn() }));

const { routeBatch } = await import("./routing.js");
const b = await import("../knowledge/background_ai_backoff.js");
const T0 = Date.parse("2026-12-09T12:00:00Z");
const targets = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, description: `d${i}` })) as never;
const event = { id: "e1", createdAt: "2026-12-09T12:00:00Z", payload: "p", type: "email" } as never;
const opts = {
  entitySingular: "live note", entityPlural: "live notes", useCase: "live_note_agent" as never,
  resolveModel: async () => ({ model: {} as never, modelId: "gpt-5.6-luna", providerName: "codex" }),
};
const quota = () => new Error(`Failed [status 429 — ${JSON.stringify({ error: { message: "usage limit", resets_at: (Date.now() + 3_600_000) / 1000 } })}]`);

beforeEach(() => {
  fs.rmSync(path.join(WORKDIR, "knowledge_graph_backoff.json"), { force: true });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  generateMock.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("event routing under provider failure", () => {
  it("quota: one failing call for the first event (of 5 batches); later events are refused with an explicit error, not silently routed to nobody", async () => {
    generateMock.mockRejectedValue(quota());
    await expect(routeBatch(event, targets, opts)).resolves.toEqual([]); // first event: failure -> stop after batch 1 (was 5 calls)
    expect(generateMock).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) await expect(routeBatch(event, targets, opts)).rejects.toBeInstanceOf(b.BackgroundAiCooldownError);
    expect(generateMock).toHaveBeenCalledTimes(1); // before: 250 more
  });

  it("routes normally when healthy, and resumes after the pause", async () => {
    generateMock.mockResolvedValue({ object: { ids: ["t3"] }, usage: undefined });
    await expect(routeBatch(event, targets, opts)).resolves.toEqual(["t3"]);
    expect(generateMock).toHaveBeenCalledTimes(5);

    generateMock.mockReset().mockRejectedValue(quota());
    await routeBatch(event, targets, opts);
    vi.setSystemTime(T0 + 2 * 3_600_000);
    generateMock.mockReset().mockResolvedValue({ object: { ids: ["t9"] }, usage: undefined });
    await expect(routeBatch(event, targets, opts)).resolves.toEqual(["t9"]);
  });

  it("REVIEW P1-2: a request-shape pause armed for graph extraction on the same model does not stop routing", async () => {
    b.armCooldown("codex:gpt-5.6-luna", { kind: "invalid_request", status: 400, message: "bad batch" }, T0);
    generateMock.mockResolvedValue({ object: { ids: ["t1"] }, usage: undefined });
    await expect(routeBatch(event, targets, opts)).resolves.toEqual(["t1"]);
  });

  it("opts in to the bounded retry (a provider rejection is not re-sent)", async () => {
    generateMock.mockResolvedValue({ object: { ids: [] }, usage: undefined });
    await routeBatch(event, targets, opts);
    expect(generateMock.mock.calls[0][0]).toMatchObject({ retry: true, boundedRetry: true });
  });
});
