import { APICallError, JSONParseError, NoObjectGeneratedError, RetryError, TypeValidationError } from "ai";
import { parseRetryAfter } from "../knowledge/retry-after.js";

// Classification of model-call failures for background work (2026-12-09).
//
// Why: background loops retried every failure the same way, so a quota
// rejection, a deterministic bad request and a flaky socket all produced the
// same retry storm. The agent runtime flattens provider errors into text
// ("... [status 429 — {body}]", see errorMessage in agent-runtime's
// runtime.ts), so besides the structured AI SDK errors this also reads that
// deterministic suffix — the only status a background caller can see after a
// turn has failed.

export type AiFailureKind =
    | "malformed_output"   // 200 OK but unparseable / schema-invalid model output (a reinforced retry can help)
    | "quota"              // subscription/plan/credit exhaustion (retrying before the reset is pointless)
    | "rate_limit"         // short-lived throttling
    | "auth"               // 401/403
    | "invalid_request"    // deterministic 4xx rejection (bad schema, bad tool schema, oversized input, ...)
    | "model_unavailable"  // unknown/retired/unsupported model
    | "transient"          // network failure, 408/409/425, 5xx
    | "cancelled"
    | "unknown";

export interface AiFailure {
    kind: AiFailureKind;
    status?: number;
    /** Epoch ms before which retrying is pointless, when the provider said so. */
    retryAtMs?: number;
    /** Short, bounded, secret-free description for logs and persisted state. */
    message: string;
}

interface HttpDetails {
    status?: number;
    retryAfterHeader?: string;
    body?: string;
}

const MESSAGE_MAX = 300;

function clip(text: string): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > MESSAGE_MAX ? `${flat.slice(0, MESSAGE_MAX)}…` : flat;
}

function isCancellation(error: unknown): boolean {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === "AbortError") return true;
    const outcome = (error as { outcome?: { status?: unknown } } | null)?.outcome;
    return outcome?.status === "cancelled";
}

function lastError(error: unknown): unknown {
    return RetryError.isInstance(error) ? (error.lastError ?? error) : error;
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    if (!headers) return undefined;
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name) return value;
    }
    return undefined;
}

// The runtime's suffix: `<message> [status 429 — <body, <=2000 chars> — cause: ...]`.
const FLATTENED_STATUS = /\[status (\d{3})(?: — ([\s\S]*))?\]\s*$/;

function httpDetails(error: unknown): HttpDetails {
    const source = lastError(error);
    if (APICallError.isInstance(source)) {
        return {
            status: source.statusCode,
            retryAfterHeader: headerValue(source.responseHeaders, "retry-after"),
            body: source.responseBody,
        };
    }
    const duck = source as { statusCode?: unknown; status?: unknown; responseBody?: unknown } | null;
    const duckStatus = typeof duck?.statusCode === "number" ? duck.statusCode : typeof duck?.status === "number" ? duck.status : undefined;
    if (duckStatus !== undefined) {
        return { status: duckStatus, body: typeof duck?.responseBody === "string" ? duck.responseBody : undefined };
    }
    // Flattened by the agent runtime (HeadlessRunError message / outcome.error).
    const outcomeError = (error as { outcome?: { error?: unknown } } | null)?.outcome?.error;
    const text = typeof outcomeError === "string" ? outcomeError : error instanceof Error ? error.message : String(error);
    const match = FLATTENED_STATUS.exec(text);
    if (match) {
        return { status: Number(match[1]), body: match[2] };
    }
    return {};
}

interface ParsedBody {
    message?: string;
    code?: string;
    type?: string;
    planType?: string;
    resetsAtMs?: number;
}

function parseBody(body: string | undefined, now: number): ParsedBody {
    if (!body) return {};
    const out: ParsedBody = {};
    const start = body.indexOf("{");
    if (start >= 0) {
        try {
            const parsed = JSON.parse(body.slice(start)) as { error?: Record<string, unknown> } & Record<string, unknown>;
            const err = (parsed.error && typeof parsed.error === "object" ? parsed.error : parsed) as Record<string, unknown>;
            if (typeof err.message === "string") out.message = err.message;
            if (typeof err.code === "string") out.code = err.code;
            if (typeof err.type === "string") out.type = err.type;
            if (typeof err.plan_type === "string") out.planType = err.plan_type;
            if (typeof err.resets_at === "number") out.resetsAtMs = err.resets_at * 1000;
            else if (typeof err.resets_in_seconds === "number") out.resetsAtMs = now + err.resets_in_seconds * 1000;
        } catch {
            // truncated body (the runtime clips at 2000 chars): fall through to the regex below
        }
    }
    if (out.resetsAtMs === undefined) {
        const m = /"resets_at"\s*:\s*(\d+)/.exec(body);
        if (m) out.resetsAtMs = Number(m[1]) * 1000;
    }
    if (out.planType === undefined && /"plan_type"\s*:/.test(body)) out.planType = "unknown";
    return out;
}

// Text is only a FALLBACK for bodies with no structured signal: the Codex adapter
// rewrites the message of every 429 to "...subscription usage limit", so a plain
// per-minute throttle reads like quota exhaustion if text is trusted first.
const QUOTA_TEXT = /insufficient[_ ]quota|exceeded your (current )?quota|credit balance|billing/i;
const MODEL_TEXT = /model[^.]{0,80}(not found|does not exist|not supported|unsupported|unavailable|retired|deprecated)|unknown model|invalid model/i;
const NETWORK_TEXT = /fetch failed|terminated|socket hang up|other side closed|EPIPE|ECONNABORTED|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|network|timed out|UND_ERR_/i;

export function classifyAiError(error: unknown, now: number = Date.now()): AiFailure {
    const raw = error instanceof Error ? error.message : String(error);

    if (isCancellation(error)) return { kind: "cancelled", message: clip(raw) };

    const source = lastError(error);
    if (NoObjectGeneratedError.isInstance(source) || JSONParseError.isInstance(source) || TypeValidationError.isInstance(source)) {
        return { kind: "malformed_output", message: clip(raw) };
    }

    const { status, retryAfterHeader, body } = httpDetails(error);
    const parsed = parseBody(body, now);
    const detail = clip(parsed.message ?? raw);

    if (status === undefined) {
        return { kind: NETWORK_TEXT.test(raw) ? "transient" : "unknown", message: detail };
    }

    const headerDeadline = parseRetryAfter(retryAfterHeader, now) ?? undefined;

    if (status === 429 || status === 402) {
        const structured = `${parsed.code ?? ""} ${parsed.type ?? ""}`.trim();
        const quotaSignal = status === 402
            || parsed.resetsAtMs !== undefined
            || parsed.planType !== undefined
            || /usage_limit|insufficient_quota|quota/i.test(structured)
            || (structured === "" && QUOTA_TEXT.test(parsed.message ?? raw));
        return {
            kind: quotaSignal ? "quota" : "rate_limit",
            status,
            retryAtMs: parsed.resetsAtMs ?? headerDeadline,
            message: detail,
        };
    }
    if (status === 401 || status === 403) return { kind: "auth", status, message: detail };
    if (status === 404 || ((status === 400 || status === 422) && MODEL_TEXT.test(parsed.message ?? raw))) {
        return { kind: "model_unavailable", status, message: detail };
    }
    if (status === 408 || status === 409 || status === 425 || status >= 500) {
        return { kind: "transient", status, retryAtMs: headerDeadline, message: detail };
    }
    return { kind: "invalid_request", status, message: detail };
}

/** True when a reinforced "return only JSON" retry could plausibly fix this failure. */
export function isMalformedOutput(error: unknown): boolean {
    return classifyAiError(error).kind === "malformed_output";
}
