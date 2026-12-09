import { describe, expect, it } from "vitest";
import { APICallError, NoObjectGeneratedError, RetryError } from "ai";
import { classifyAiError } from "./ai-error.js";

const NOW = Date.parse("2026-12-09T12:00:00Z");

function apiError(statusCode: number, body: unknown, headers: Record<string, string> = {}): APICallError {
    return new APICallError({
        message: `HTTP ${statusCode}`,
        url: "https://provider.example.test/v1/responses",
        requestBodyValues: {},
        statusCode,
        responseHeaders: headers,
        responseBody: typeof body === "string" ? body : JSON.stringify(body),
    });
}

// What agent-runtime's errorMessage() produces for a failed turn.
const flattened = (status: number, body: unknown) =>
    Object.assign(new Error(`Failed after 3 attempts. Last error: x [status ${status} — ${typeof body === "string" ? body : JSON.stringify(body)}]`), {
        name: "HeadlessRunError",
        outcome: { status: "failed" },
    });

describe("classifyAiError", () => {
    it("quota: subscription limit with a reset timestamp (structured error)", () => {
        const resetsAt = NOW / 1000 + 3 * 3600;
        const f = classifyAiError(apiError(429, { error: { message: "You have hit your ChatGPT subscription usage limit", plan_type: "plus", resets_at: resetsAt } }), NOW);
        expect(f.kind).toBe("quota");
        expect(f.retryAtMs).toBe(resetsAt * 1000);
    });

    it("quota: the same failure after the agent runtime flattened it to text", () => {
        const resetsAt = NOW / 1000 + 600;
        const f = classifyAiError(flattened(429, { error: { message: "usage limit", resets_at: resetsAt } }), NOW);
        expect(f).toMatchObject({ kind: "quota", status: 429, retryAtMs: resetsAt * 1000 });
    });

    it("quota: survives the runtime's 2000-char truncation of the body", () => {
        // The runtime clips the BODY at 2000 chars and then appends the closing bracket.
        const text = `Failed [status 429 — {"error":{"message":"usage limit reached","resets_at":${NOW / 1000 + 90},"plan_type":"pl]`;
        const f = classifyAiError(new Error(text), NOW);
        expect(f.kind).toBe("quota");
        expect(f.retryAtMs).toBe((NOW / 1000 + 90) * 1000);
    });

    it("quota: unwraps RetryError.lastError", () => {
        const last = apiError(429, { error: { code: "insufficient_quota", message: "billing" } });
        const f = classifyAiError(new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [last, last, last] }), NOW);
        expect(f.kind).toBe("quota");
    });

    it("rate_limit: 429 with Retry-After seconds names its own deadline", () => {
        const f = classifyAiError(apiError(429, { error: { message: "Slow down" } }, { "retry-after": "20" }), NOW);
        expect(f.kind).toBe("rate_limit");
        expect(f.retryAtMs).toBe(NOW + 20_000);
    });

    it("rate_limit: a plain per-minute 429 stays rate_limit even though the Codex adapter rewrites its message to \"usage limit\"", () => {
        const f = classifyAiError(apiError(429, { error: { code: "rate_limit_exceeded", message: "You have hit your ChatGPT subscription usage limit." } }), NOW);
        expect(f.kind).toBe("rate_limit");
    });

    it("quota: plan_type marks a subscription limit even without a reset time", () => {
        expect(classifyAiError(apiError(429, { error: { message: "limit", plan_type: "plus" } }), NOW).kind).toBe("quota");
    });

    it("quota: a body with no structured signal falls back to explicit quota text; 'credit' alone is not enough", () => {
        expect(classifyAiError(apiError(429, { error: { message: "You exceeded your current quota, please check your plan and billing details." } }), NOW).kind).toBe("quota");
        expect(classifyAiError(apiError(429, { error: { message: "Too many requests; earn credit by waiting" } }), NOW).kind).toBe("rate_limit");
    });

    it("transient: connection errors that are not 'fetch failed'", () => {
        expect(classifyAiError(new Error("other side closed")).kind).toBe("transient");
        expect(classifyAiError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })).kind).toBe("transient");
    });

    it("rate_limit: 429 with no metadata at all", () => {
        const f = classifyAiError(apiError(429, ""), NOW);
        expect(f).toMatchObject({ kind: "rate_limit", status: 429 });
        expect(f.retryAtMs).toBeUndefined();
    });

    it.each([401, 403])("auth: %i", (status) => {
        expect(classifyAiError(apiError(status, { error: { message: "nope" } })).kind).toBe("auth");
    });

    it("invalid_request: deterministic 400 schema rejection", () => {
        const f = classifyAiError(apiError(400, { error: { message: "Invalid schema for response_format 'response': 'required' is required to be supplied" } }));
        expect(f).toMatchObject({ kind: "invalid_request", status: 400 });
    });

    it("invalid_request: tool schema rejection (flattened)", () => {
        expect(classifyAiError(flattened(400, { error: { message: "Invalid schema for function 'file-writeText'" } })).kind).toBe("invalid_request");
    });

    it("model_unavailable: unknown/retired model, by 400 text and by 404", () => {
        expect(classifyAiError(apiError(400, { error: { message: "The model `gpt-retired-test` does not exist or you do not have access to it." } })).kind).toBe("model_unavailable");
        expect(classifyAiError(apiError(404, "")).kind).toBe("model_unavailable");
    });

    it.each([500, 502, 503, 529, 408])("transient: %i", (status) => {
        expect(classifyAiError(apiError(status, "")).kind).toBe("transient");
    });

    it("transient: network failure with no status", () => {
        expect(classifyAiError(new TypeError("fetch failed")).kind).toBe("transient");
        expect(classifyAiError(Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" })).kind).toBe("transient");
    });

    it("malformed_output: model returned unparseable / schema-invalid JSON", () => {
        const err = new NoObjectGeneratedError({ message: "No object generated", text: "nope", response: { id: "r", timestamp: new Date(), modelId: "m" }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as never, finishReason: "stop" });
        expect(classifyAiError(err).kind).toBe("malformed_output");
    });

    it("cancelled: AbortError and a cancelled turn outcome", () => {
        expect(classifyAiError(Object.assign(new Error("aborted"), { name: "AbortError" })).kind).toBe("cancelled");
        expect(classifyAiError(Object.assign(new Error("turn cancelled"), { outcome: { status: "cancelled" } })).kind).toBe("cancelled");
    });

    it("unknown: a local/application error is not mistaken for a provider failure", () => {
        expect(classifyAiError(new Error("ENOENT: no such file or directory")).kind).toBe("unknown");
    });
});
