import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateObject } from 'ai';
import { z, type ZodType } from 'zod';

// 2026-12-09: the email classifier's `summary` / `draftResponse` are required-and-nullable on the wire
// (OpenAI strict structured outputs list every property in `required`). These tests pin the REAL serialized
// request per provider, the null/omitted handling downstream, and the skip-draft behavior. They record what
// is sent; no provider was called, so they do not prove that any provider now accepts the request.

// WorkDir is read at module load; set it before any import below.
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'x-classifier-schema-test-'));
process.env.ROWBOAT_WORKDIR = WORKDIR;

const { modelMock, codexModelRef } = vi.hoisted(() => ({
  modelMock: vi.fn(async () => ({ provider: 'codex', model: 'gpt-5.6-luna' })),
  codexModelRef: { current: undefined as unknown },
}));
vi.mock('../auth/chatgpt-auth.js', () => ({
  getChatGPTAccessToken: vi.fn(async () => 'test-access-token'),
  getChatGPTStatus: vi.fn(async () => ({ signedIn: true, accountId: 'acct-123' })),
}));
vi.mock('../models/defaults.js', () => ({ getKgModel: modelMock, resolveProviderConfig: vi.fn(async () => ({ flavor: 'codex' })) }));
// The real Codex model, so classifyThread -> generateObjectSafe -> generateObject -> Codex adapter -> fetch is real.
vi.mock('../models/models.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../models/models.js')>()),
  createLanguageModel: vi.fn(() => codexModelRef.current),
}));
vi.mock('../models/reasoning.js', () => ({ directCallReasoningOptions: vi.fn(async () => ({})) }));
vi.mock('../analytics/usage.js', () => ({ captureLlmUsage: vi.fn() }));
vi.mock('../analytics/use_case.js', () => ({ withUseCase: (_c: unknown, fn: () => unknown) => fn() }));
vi.mock('./email_importance_feedback.js', () => ({ formatImportanceFeedbackForPrompt: () => '', maybeDistillImportanceRules: vi.fn(async () => undefined) }));
vi.mock('./email_category_feedback.js', () => ({ formatCategoryFeedbackForPrompt: () => '' }));
vi.mock('./email_instructions.js', () => ({ formatEmailInstructionsForPrompt: () => '' }));
vi.mock('./email_labels.js', () => ({ getEmailLabels: () => [{ id: 'correspondence', kind: 'builtin', description: 'd' }, { id: 'newsletter', kind: 'builtin', description: 'd' }] }));
vi.mock('./google-client-factory.js', () => ({ GoogleClientFactory: {} }));
vi.mock('./gmail-rate-limit.js', () => ({ noteGmailSuccess: vi.fn() }));

const { classifyThread, buildClassificationSchema } = await import('./classify_thread.js');
const { createProvider } = await import('../models/models.js');
const { getCodexProvider } = await import('../models/codex.js');
codexModelRef.current = getCodexProvider().languageModel('gpt-5.6-luna');

const LABELS = ['correspondence', 'newsletter'];
const ALL_KEYS = ['importance', 'category', 'knowledge', 'summary', 'draftResponse'];
const snapshot = { threadId: 't1', threadUrl: '', messages: [{ from: 'Sender <s@example.test>', to: 'owner@example.test', date: 'Tue, 8 Dec 2026', body: 'hello' }] } as never;

beforeEach(() => { fs.rmSync(path.join(WORKDIR, 'knowledge_graph_backoff.json'), { force: true }); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The JSON-schema object that lists the classifier's properties, wherever a provider nests it. */
function findSchema(o: unknown): Record<string, unknown> | undefined {
  if (o && typeof o === 'object') {
    const r = o as Record<string, unknown>;
    if (r.properties && typeof r.properties === 'object' && 'summary' in (r.properties as object)) return r;
    for (const v of Object.values(r)) { const f = findSchema(v); if (f) return f; }
  }
  return undefined;
}
const isNullableString = (p: unknown) => {
  const x = p as { anyOf?: Array<{ type?: string }>; nullable?: boolean; type?: string | string[] };
  return (Array.isArray(x.anyOf) && x.anyOf.some((a) => a.type === 'null') && x.anyOf.some((a) => a.type === 'string'))
    || (x.nullable === true && x.type === 'string')
    || (Array.isArray(x.type) && x.type.includes('null') && x.type.includes('string'));
};

/** What a provider actually puts on the wire for a schema (default: the real classifier schema; fetch is stubbed). */
async function serialize(flavor: string, zodSchema: ZodType = buildClassificationSchema(LABELS)): Promise<{ body: unknown; raw: string; schema: Record<string, unknown> | undefined }> {
  let captured = '';
  vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => { captured = String(init?.body ?? ''); return new Response('{}', { status: 500 }); }));
  const provider = createProvider({ flavor, apiKey: 'k', baseURL: flavor === 'ollama' ? 'http://h.test' : flavor === 'openai-compatible' ? 'http://h.test/v1' : undefined } as never);
  try { await generateObject({ model: provider.languageModel('m') as never, prompt: 'p', schema: zodSchema, maxRetries: 0 }); } catch { /* the stub fails the call on purpose */ }
  vi.unstubAllGlobals();
  const body: unknown = JSON.parse(captured);
  return { body, raw: captured, schema: findSchema(body) };
}

describe('classifier schema on the wire, per provider', () => {
  for (const flavor of ['codex', 'openai', 'anthropic', 'google', 'ollama', 'openrouter', 'aigateway']) {
    it(`${flavor}: every property is required; summary and draftResponse are nullable strings with their descriptions`, async () => {
      const { schema } = await serialize(flavor);
      expect(schema).toBeDefined();
      const props = schema!.properties as Record<string, { description?: string }>;
      expect(Object.keys(props).sort()).toEqual([...ALL_KEYS].sort());
      expect([...(schema!.required as string[])].sort()).toEqual([...ALL_KEYS].sort()); // before: summary/draftResponse were missing here
      expect(isNullableString(props.summary)).toBe(true);
      expect(isNullableString(props.draftResponse)).toBe(true);
      expect(props.summary.description).toContain('Use null when other');
      expect(props.draftResponse.description).toContain('Use null when other');
      if (flavor !== 'google') expect(schema!.additionalProperties).toBe(false); // strict object stays strict
    });

    it(`${flavor}: each field's wire schema equals a plain .nullable()'s (apart from the description)`, async () => {
      const real = (await serialize(flavor)).schema!.properties as Record<string, Record<string, unknown>>;
      const plain = (await serialize(flavor, z.object({ summary: z.string().nullable(), draftResponse: z.string().nullable() }))).schema!.properties as Record<string, Record<string, unknown>>;
      for (const field of ['summary', 'draftResponse']) {
        const withoutDescription = { ...real[field] };
        delete withoutDescription.description;
        expect(withoutDescription).toEqual(plain[field]);
      }
    });
  }

  it('openai-compatible (JSON mode) sends no schema (no property list anywhere in the request, not even as prompt text): the zod validation below is the only enforcement there', async () => {
    const { body, raw, schema } = await serialize('openai-compatible');
    expect(schema).toBeUndefined();
    expect(raw).not.toContain('summary');
    expect(raw).not.toContain('draftResponse');
    expect((body as { response_format: { type: string } }).response_format.type).toBe('json_object');
  });

  it('the Codex request keeps strict json_schema (the adapter is untouched) and now satisfies its all-required rule', async () => {
    const { body } = await serialize('codex');
    const format = (body as { text: { format: { type: string; strict: boolean; schema: { properties: object; required: string[] } } } }).text.format;
    expect(format.type).toBe('json_schema');
    expect(format.strict).toBe(true);
    expect([...format.schema.required].sort()).toEqual(Object.keys(format.schema.properties).sort());
  });
});

describe('classifier schema validation', () => {
  const schema = () => buildClassificationSchema(LABELS);
  const base = { importance: 'important', category: 'correspondence', knowledge: 'extract' };

  it('accepts explicit nulls and strings', () => {
    expect(schema().parse({ ...base, summary: null, draftResponse: null })).toMatchObject({ summary: null, draftResponse: null });
    expect(schema().parse({ ...base, summary: 's', draftResponse: 'Hi,\n\nThanks.\n\nBest,\nJo' })).toMatchObject({ summary: 's' });
  });

  it('still accepts an OMITTED summary/draftResponse (lenient providers, local models) and normalizes them to null', () => {
    expect(schema().parse(base)).toMatchObject({ summary: null, draftResponse: null });
    expect(schema().parse({ ...base, summary: undefined })).toMatchObject({ summary: null });
  });

  it('stays strict about everything else: wrong types and missing/invalid required fields are rejected', () => {
    expect(schema().safeParse({ ...base, summary: 5, draftResponse: null }).success).toBe(false);
    expect(schema().safeParse({ ...base, summary: null, draftResponse: { a: 1 } }).success).toBe(false);
    expect(schema().safeParse({ category: 'correspondence', knowledge: 'extract' }).success).toBe(false); // importance missing
    expect(schema().safeParse({ importance: 'important', knowledge: 'extract' }).success).toBe(false); // category missing
    expect(schema().safeParse({ ...base, category: 'not-a-label' }).success).toBe(false);
    expect(schema().safeParse({ ...base, importance: 'urgent' }).success).toBe(false);
    expect(schema().safeParse({ ...base, knowledge: 'maybe' }).success).toBe(false);
  });
});

/** Run the REAL classifyThread -> generateObjectSafe -> Codex adapter path with a stubbed endpoint. */
async function classifyVia(modelJson: unknown, options?: { skipDraft?: boolean }) {
  let request: { input: unknown; text: { format: { strict: boolean; schema: { properties: object; required: string[] } } } } | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
    request = JSON.parse(String(init.body));
    const completed = { type: 'response.completed', response: { id: 'r1', created_at: 1, model: 'm', output: [{ type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(modelJson), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1 } } };
    return new Response(`data: ${JSON.stringify(completed)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }));
  const result = await classifyThread(snapshot, 'owner@example.test', options);
  return { result, request: request!, prompt: strings(request!.input).join('\n') };
}
/** Every string in a JSON value: the system prompt travels as an `input` message in the Responses request. */
function strings(o: unknown): string[] {
  if (typeof o === 'string') return [o];
  if (o && typeof o === 'object') return Object.values(o).flatMap(strings);
  return [];
}
const verdict = { importance: 'important', category: 'correspondence', knowledge: 'extract' };

describe('classifyThread end to end (stubbed Codex endpoint)', () => {
  it('important with a summary and a draft: both are returned', async () => {
    const { result } = await classifyVia({ ...verdict, summary: 'They ask for pricing.', draftResponse: 'Hi,\n\nHere it is.\n\nBest,\nJo' });
    expect(result).toMatchObject({ importance: 'important', summary: 'They ask for pricing.', draftResponse: 'Hi,\n\nHere it is.\n\nBest,\nJo' });
  });

  it('important, no reply wanted (draftResponse null): summary kept, no draft key', async () => {
    const { result } = await classifyVia({ ...verdict, summary: 'FYI only.', draftResponse: null });
    expect(result.summary).toBe('FYI only.');
    expect('draftResponse' in result).toBe(false);
  });

  it('other with both null: no summary/draft keys, verdict stamped as before', async () => {
    const { result } = await classifyVia({ importance: 'other', category: 'newsletter', knowledge: 'skip', summary: null, draftResponse: null });
    expect(result).toEqual({ importance: 'other', category: 'newsletter', knowledge: 'skip' });
  });

  it('keys omitted entirely by the model: same result as null, no failure, no deferral', async () => {
    const { result } = await classifyVia({ importance: 'other', category: 'newsletter', knowledge: 'skip' });
    expect(result).toEqual({ importance: 'other', category: 'newsletter', knowledge: 'skip' });
    expect(result.deferredUntilMs).toBeUndefined();
  });

  it('an empty string behaves like null (nothing is stamped)', async () => {
    const { result } = await classifyVia({ ...verdict, summary: '', draftResponse: '' });
    expect('summary' in result).toBe(false);
    expect('draftResponse' in result).toBe(false);
  });

  it('skip-draft: a draft the model returns anyway is dropped, and the prompt asks for null (not "omit")', async () => {
    const { result, prompt } = await classifyVia({ ...verdict, summary: 'Has own draft.', draftResponse: 'should never be used' }, { skipDraft: true });
    expect(result.summary).toBe('Has own draft.');
    expect('draftResponse' in result).toBe(false);
    expect(prompt).toContain('Always set draftResponse to null.');
    expect(prompt).not.toContain('Always omit the draftResponse');
  });

  it('skip-draft with a null draft: unchanged result', async () => {
    const { result } = await classifyVia({ ...verdict, summary: 'x', draftResponse: null }, { skipDraft: true });
    expect('draftResponse' in result).toBe(false);
  });

  it('the real request: strict json_schema, all five properties required, prompt and schema agree on null', async () => {
    const { request, prompt } = await classifyVia({ ...verdict, summary: null, draftResponse: null });
    expect(request.text.format.strict).toBe(true);
    expect([...request.text.format.schema.required].sort()).toEqual([...ALL_KEYS].sort());
    expect(prompt).toContain('You classify a Gmail thread'); // the real system prompt, not the adapter's default
    expect(prompt).toContain('Use null for draftResponse when:');
    expect(prompt).toContain('Use null for the summary when "other"');
    expect(prompt).not.toMatch(/\bOmit\b|\bomit\b/);
  });

  it('a model answer with a wrongly typed summary is a classification failure (fail-open, unstamped), not a silent pass', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = await classifyVia({ ...verdict, summary: 42, draftResponse: null });
    expect(result.importance).toBe('important'); // fail-open on importance
    expect(result.category).toBeUndefined();
    expect(result.knowledge).toBeUndefined();
  });
});
