import { describe, expect, it } from "vitest";
import { z } from "zod";
import { APICallError, NoObjectGeneratedError, RetryError } from "ai";
import type { LanguageModel } from "ai";
import { generateObjectSafe } from "./structured.js";

const Schema = z.object({ ids: z.array(z.string()) });

// A minimal LanguageModelV2 double whose doGenerate returns the given texts
// in sequence. generateObject parses the text against the schema itself, so
// malformed text surfaces as NoObjectGeneratedError — exactly the local-model
// failure mode generateObjectSafe exists to absorb.
function fakeModel(responses: string[]): LanguageModel {
    let call = 0;
    return {
        specificationVersion: "v2",
        provider: "fake",
        modelId: "fake-model",
        supportedUrls: {},
        doGenerate: async () => {
            const text = responses[Math.min(call++, responses.length - 1)];
            return {
                content: [{ type: "text" as const, text }],
                finishReason: "stop" as const,
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
        doStream: async () => {
            throw new Error("not used");
        },
    } as unknown as LanguageModel;
}

describe("generateObjectSafe", () => {
    it("passes through a clean structured response", async () => {
        const result = await generateObjectSafe({
            model: fakeModel(['{"ids":["a","b"]}']),
            prompt: "p",
            schema: Schema,
        });
        expect(result.object).toEqual({ ids: ["a", "b"] });
        expect(result.usage?.totalTokens).toBe(2);
    });

    it("salvages JSON wrapped in prose and think blocks", async () => {
        const result = await generateObjectSafe({
            model: fakeModel([
                '<think>hmm {"ids":["x"]} maybe</think>Sure! Here you go:\n```json\n{"ids":["note-1","note-2"]}\n```\nLet me know!',
            ]),
            prompt: "p",
            schema: Schema,
        });
        expect(result.object).toEqual({ ids: ["note-1", "note-2"] });
    });

    it("retries once with a reinforced instruction when enabled", async () => {
        const result = await generateObjectSafe({
            model: fakeModel(["I cannot answer in JSON, sorry!", '{"ids":[]}']),
            prompt: "p",
            schema: Schema,
            retry: true,
        });
        expect(result.object).toEqual({ ids: [] });
    });

    it("throws the original error when salvage and retry both fail", async () => {
        await expect(
            generateObjectSafe({
                model: fakeModel(["not json at all"]),
                prompt: "p",
                schema: Schema,
                retry: true,
            }),
        ).rejects.toSatisfy((error: unknown) => NoObjectGeneratedError.isInstance(error));
    });

    it("does not retry when retry is disabled", async () => {
        await expect(
            generateObjectSafe({
                model: fakeModel(["nope", '{"ids":[]}']),
                prompt: "p",
                schema: Schema,
            }),
        ).rejects.toSatisfy((error: unknown) => NoObjectGeneratedError.isInstance(error));
    });
});

// A model double whose doGenerate throws the given error and counts calls.
function failingModel(makeError: () => Error): { model: LanguageModel; calls: () => number } {
    let calls = 0;
    const model = {
        specificationVersion: "v2",
        provider: "fake",
        modelId: "fake-model",
        supportedUrls: {},
        doGenerate: async () => {
            calls++;
            throw makeError();
        },
        doStream: async () => {
            throw new Error("not used");
        },
    } as unknown as LanguageModel;
    return { model, calls: () => calls };
}

const apiErr = (statusCode: number, body: unknown = "", isRetryable = false, headers: Record<string, string> = {}) =>
    new APICallError({
        message: `HTTP ${statusCode}`,
        url: "https://provider.example.test/v1/responses",
        requestBodyValues: {},
        statusCode,
        responseHeaders: headers,
        responseBody: typeof body === "string" ? body : JSON.stringify(body),
        isRetryable,
    });

describe("generateObjectSafe retry gating (2026-12-09)", () => {
    // retry-after-ms keeps the AI SDK's own transient retries instant in tests.
    it.each([
        ["deterministic 400 schema rejection", () => apiErr(400, { error: { message: "Invalid schema for response_format" } })],
        ["unknown model", () => apiErr(404, { error: { message: "model not found" } })],
        ["401 auth failure", () => apiErr(401)],
        ["403 permission failure", () => apiErr(403)],
        ["quota exhaustion", () => apiErr(429, { error: { message: "usage limit", resets_at: 4102444800 } })],
    ])("does not issue a reinforced retry for %s", async (_name, makeError) => {
        const { model, calls } = failingModel(makeError);
        await expect(generateObjectSafe({ model, prompt: "p", schema: Schema, retry: true, boundedRetry: true })).rejects.toBeInstanceOf(APICallError);
        // Non-retryable at the SDK level too: exactly one wire attempt, no reinforced retry.
        expect(calls()).toBe(1);
    });

    it("an SDK-retryable 429 costs at most the SDK's own bounded retries — never a reinforced retry on top", async () => {
        const { model, calls } = failingModel(() => apiErr(429, { error: { message: "slow down" } }, true, { "retry-after-ms": "1" }));
        const err = await generateObjectSafe({ model, prompt: "p", schema: Schema, retry: true, boundedRetry: true }).catch((e) => e);
        expect(RetryError.isInstance(err)).toBe(true); // the SDK's own wrapper once its retries are spent
        expect(calls()).toBe(3); // 1 + the SDK default of 2 retries; before this change: 6
    });

    it("cancellation is not retried", async () => {
        const { model, calls } = failingModel(() => Object.assign(new Error("aborted"), { name: "AbortError" }));
        await expect(generateObjectSafe({ model, prompt: "p", schema: Schema, retry: true, boundedRetry: true })).rejects.toThrow("aborted");
        expect(calls()).toBe(1);
    });

    it("malformed output still gets one reinforced retry; a second malformed response is thrown, not retried again", async () => {
        const model = fakeModel(["not json", "still not json", '{"ids":[]}']);
        await expect(generateObjectSafe({ model, prompt: "p", schema: Schema, retry: true, boundedRetry: true })).rejects.toBeInstanceOf(NoObjectGeneratedError);
    });

    it("a retry that hits quota surfaces the quota error, not the earlier parse failure", async () => {
        let call = 0;
        const model = {
            specificationVersion: "v2", provider: "fake", modelId: "fake-model", supportedUrls: {},
            doGenerate: async () => {
                call++;
                if (call === 1) {
                    return { content: [{ type: "text" as const, text: "garbage" }], finishReason: "stop" as const, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
                }
                throw apiErr(429, { error: { message: "usage limit", resets_at: 4102444800 } });
            },
            doStream: async () => { throw new Error("not used"); },
        } as unknown as LanguageModel;
        const err = await generateObjectSafe({ model, prompt: "p", schema: Schema, retry: true, boundedRetry: true }).catch((e) => e);
        expect(APICallError.isInstance(err)).toBe(true);
        expect((err as APICallError).statusCode).toBe(429);
        expect(call).toBe(2); // the reinforced retry ran with maxRetries: 0
    });

    it("DEFAULT (no boundedRetry) keeps the previous behavior for user-facing callers: any error still gets the reinforced retry", async () => {
        const { model, calls } = failingModel(() => apiErr(400, { error: { message: "bad" } }));
        await expect(generateObjectSafe({ model, prompt: "p", schema: Schema, retry: true })).rejects.toBeInstanceOf(APICallError);
        expect(calls()).toBe(2); // unchanged from the base
    });

    it("without retry:true nothing changes: the original error is thrown after one call", async () => {
        const { model, calls } = failingModel(() => apiErr(400));
        await expect(generateObjectSafe({ model, prompt: "p", schema: Schema })).rejects.toBeInstanceOf(APICallError);
        expect(calls()).toBe(1);
    });
});
