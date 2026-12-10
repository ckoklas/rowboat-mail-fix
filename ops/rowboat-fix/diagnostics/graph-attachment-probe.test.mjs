// Offline check of graph-attachment-probe.mjs (run: node --test ops/rowboat-fix/diagnostics/).
// The probe is run as a child process under a stubbed global fetch: no network, no credentials. What is verified:
// it refuses to start without its guards, makes exactly the four documented requests, never asks for attachment
// bytes, and prints structure only (no token, no message id, no attachment id or name).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'graph-attachment-probe.mjs');
const TOKEN = 'SENTINEL-TOKEN-0f3a';
const MESSAGE_ID = 'AAMkSENTINELmessageId0001=';
const ATT_ID = 'ATT-SENTINEL-id-0001';
const SECRET_NAME = 'secret-contract-name.pdf';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-test-'));
const preload = path.join(dir, 'stub-fetch.mjs');
fs.writeFileSync(preload, `
import fs from 'node:fs';
const responses = JSON.parse(process.env.PROBE_STUB_RESPONSES ?? '[]');
globalThis.fetch = async (url, init) => {
  fs.appendFileSync(process.env.PROBE_STUB_LOG, JSON.stringify({ url: String(url), auth: init?.headers?.Authorization, redirect: init?.redirect }) + '\\n');
  const next = responses.shift();
  if (!next) throw new Error('unscripted request');
  return { status: next.status, json: async () => next.body };
};
`);

function run(env, responses = []) {
  const log = path.join(dir, `log-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(log, '');
  const r = spawnSync(process.execPath, ['--import', preload, PROBE], {
    env: { PATH: process.env.PATH, PROBE_STUB_LOG: log, PROBE_STUB_RESPONSES: JSON.stringify(responses), ...env },
    encoding: 'utf8',
  });
  const requests = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { ...r, requests, all: `${r.stdout}\n${r.stderr}` };
}
const GOOD = { I_AM_AUTHORIZED: 'yes', GRAPH_TEST_TOKEN: TOKEN, GRAPH_TEST_MESSAGE_ID: MESSAGE_ID };

const err400 = { status: 400, body: { error: { code: 'ErrorInvalidProperty', message: "Parsing OData Select and Expand failed: Could not find a property named 'contentId' on type 'microsoft.graph.attachment'." } } };
const baseItems = [
  { '@odata.type': '#microsoft.graph.fileAttachment', id: ATT_ID, name: SECRET_NAME, contentType: 'application/pdf', size: 10, isInline: false },
  { '@odata.type': '#microsoft.graph.itemAttachment', id: 'ATT-2', name: 'x', contentType: 'message/rfc822', size: 5, isInline: false },
  { '@odata.type': '#microsoft.graph.referenceAttachment', id: 'ATT-3', name: 'y', contentType: 'text/plain', size: 1, isInline: false },
];
const ok = (body) => ({ status: 200, body });

test('refuses to start without every guard, and makes no request', () => {
  for (const [missing, env] of [
    ['I_AM_AUTHORIZED', { ...GOOD, I_AM_AUTHORIZED: undefined }],
    ['I_AM_AUTHORIZED=no', { ...GOOD, I_AM_AUTHORIZED: 'no' }],
    ['GRAPH_TEST_TOKEN', { ...GOOD, GRAPH_TEST_TOKEN: undefined }],
    ['GRAPH_TEST_MESSAGE_ID', { ...GOOD, GRAPH_TEST_MESSAGE_ID: undefined }],
    ['malformed message id', { ...GOOD, GRAPH_TEST_MESSAGE_ID: 'x; rm -rf /' }],
  ]) {
    const r = run(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)));
    assert.equal(r.status, 2, `${missing}: expected exit 2`);
    assert.equal(r.requests.length, 0, `${missing}: no request may be made`);
  }
});

test('makes exactly the four documented requests, each projected, none for bytes', () => {
  const r = run(GOOD, [err400, ok({ value: baseItems }), ok({ value: baseItems }), ok({ ...baseItems[0] })]);
  assert.equal(r.status, 0, r.all);
  assert.equal(r.requests.length, 4);
  const paths = r.requests.map((q) => q.url);
  const attachments = `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(MESSAGE_ID)}/attachments`;
  assert.equal(paths[0], `${attachments}?$select=id,name,contentType,size,isInline,contentId`);
  assert.equal(paths[1], `${attachments}?$select=id,name,contentType,size,isInline`);
  assert.equal(paths[2], `${attachments}?$select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId`);
  assert.equal(paths[3], `${attachments}/${encodeURIComponent(ATT_ID)}?$select=id,name,contentType,size,isInline`);
  for (const q of r.requests) {
    assert.match(q.url, /^https:\/\/graph\.microsoft\.com\/v1\.0\//);
    assert.match(q.url, /[?&]\$select=/, 'every request must project, so no attachment bytes are requested');
    assert.doesNotMatch(q.url, /contentBytes|\$value/);
    assert.equal(q.auth, `Bearer ${TOKEN}`);
    assert.equal(q.redirect, 'manual');
  }
});

test('prints structure only: never the token, ids or names', () => {
  const r = run(GOOD, [err400, ok({ value: baseItems }), ok({ value: baseItems }), ok({ ...baseItems[0] })]);
  for (const secret of [TOKEN, MESSAGE_ID, ATT_ID, SECRET_NAME, encodeURIComponent(MESSAGE_ID)]) {
    assert.ok(!r.all.includes(secret), `output must not contain ${secret}`);
  }
  const out = r.stdout.split(/\n(?=\{)/).map((j) => JSON.parse(j));
  assert.deepEqual([out[0].status, out[0].errorNamesContentId, out[0].errorNamesBaseAttachmentType], [400, true, true]);
  assert.deepEqual(out[1].odataTypeCounts, { fileAttachment: 1, itemAttachment: 1, referenceAttachment: 1 });
  assert.equal(out[1].anyContentBytes, false);
  assert.equal(out[1].itemsWithContentId, 0);
  assert.equal(out[4].requestsMade, 4);
});

test('reports a response that leaks bytes or exposes contentId instead of hiding it', () => {
  const leaking = baseItems.map((i) => ({ ...i, contentBytes: 'AAAA', contentId: i['@odata.type'].endsWith('fileAttachment') ? 'cid-1' : null }));
  const r = run(GOOD, [err400, ok({ value: baseItems }), ok({ value: leaking }), ok({ ...baseItems[0] })]);
  const out = r.stdout.split(/\n(?=\{)/).map((j) => JSON.parse(j));
  assert.equal(out[2].anyContentBytes, true);
  assert.equal(out[2].itemsWithContentId, 1);
  assert.ok(!r.all.includes('cid-1'), 'the content id value itself is never printed');
});

test('skips the single-attachment request when no attachment id came back', () => {
  const r = run(GOOD, [err400, ok({ value: [] }), err400]);
  assert.equal(r.status, 0, r.all);
  assert.equal(r.requests.length, 3);
  assert.match(r.stdout, /"skipped"/);
});
