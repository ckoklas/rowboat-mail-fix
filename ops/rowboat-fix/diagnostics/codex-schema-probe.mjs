#!/usr/bin/env node
// CONTROLLED LIVE DIAGNOSTIC — NOT RUN AS PART OF THE REPAIR PROGRAM.
// Establishes whether the Codex backend rejects a strict json_schema that has an optional,
// non-required property (what the AI SDK sends for the email classifier's schema).
//
//   ROWBOAT_WORKDIR=<EMPTY dir signed in to a DISPOSABLE ChatGPT account> \
//   CODEX_PROBE_MODEL=<an exact model id that account lists> CODEX_PROBE_AUTHORIZED=yes \
//   node codex-schema-probe.mjs <path to apps/x/packages/core/dist>
//
// Exactly 2 generation requests, maxRetries: 0 (the AI SDK's own retries are disabled), so the
// total request count is 2. The prompt is synthetic; no email, notes or account data is sent.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.argv[2];
const workdir = process.env.ROWBOAT_WORKDIR;
const model = process.env.CODEX_PROBE_MODEL;
if (process.env.CODEX_PROBE_AUTHORIZED !== 'yes') { console.error('Refusing: set CODEX_PROBE_AUTHORIZED=yes (owner authorization required).'); process.exit(2); }
if (!dist || !workdir || !model) { console.error('Usage: see header. Need <core dist>, ROWBOAT_WORKDIR and CODEX_PROBE_MODEL.'); process.exit(2); }
// Guard: never run against a real work dir.
for (const marker of ['knowledge', 'gmail_sync', 'outlook_sync', 'conversations']) {
  if (fs.existsSync(path.join(workdir, marker))) { console.error(`Refusing: ${workdir} contains "${marker}" — use an empty, disposable work dir.`); process.exit(2); }
}
process.env.ROWBOAT_WORKDIR = workdir;
const { z } = await import('zod');
const { generateObject } = await import('ai');
const { getCodexProvider } = await import(pathToFileURL(path.join(dist, 'models/codex.js')).href);
const languageModel = getCodexProvider().languageModel(model);

const prompt = 'Return the JSON object with a set to the word ok.';
// A: what the AI SDK sends for the classifier shape: `b` is a property but NOT in `required`.
const withOptional = z.object({ a: z.string(), b: z.string().optional() });
// B: control — every property required (the nullable form).
const allRequired = z.object({ a: z.string(), b: z.string().nullable() });

async function attempt(label, schema) {
  try {
    const r = await generateObject({ model: languageModel, prompt, schema, maxRetries: 0 });
    console.log(JSON.stringify({ case: label, outcome: 'accepted', keys: Object.keys(r.object) }));
    return 'accepted';
  } catch (e) {
    const status = e?.statusCode ?? e?.lastError?.statusCode ?? null;
    // Only the status and the provider's error code/first 160 chars of its message — no request body.
    let msg = ''; try { msg = String(JSON.parse(e?.responseBody ?? '{}')?.error?.message ?? e?.message ?? '').slice(0, 160); } catch { msg = String(e?.message ?? '').slice(0, 160); }
    console.log(JSON.stringify({ case: label, outcome: 'rejected', status, message: msg }));
    return `rejected:${status}`;
  }
}
const a = await attempt('A optional non-required property (strict json_schema)', withOptional);
const b = await attempt('B all properties required (control)', allRequired);
console.log(JSON.stringify({ requestsMade: 2, A: a, B: b, reading:
  a.startsWith('rejected:400') && b === 'accepted' ? 'CONFIRMED: strict schema with optional property is rejected (HTTP 400); required form accepted.'
  : a === 'accepted' && b === 'accepted' ? 'NOT the cause: both forms accepted.'
  : 'INCONCLUSIVE: see statuses (auth/quota/model errors on either case invalidate the comparison).' }, null, 2));
