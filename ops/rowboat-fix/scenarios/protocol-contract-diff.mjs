#!/usr/bin/env node
// Static contract diff between two builds of the Harbor protocol (2026-12-10).
//   usage: node protocol-contract-diff.mjs <old-protocol-index.js> <new-protocol-index.js>
//
// Companion of harbor-compat-probe.mjs: the probe calls a real older Harbor but can only reach the GET routes it can seed; this
// reads the contracts themselves, for EVERY route (any method), and classifies each difference for the direction that matters to
// a NEW core talking to an OLD Harbor (the core validates every response with its own protocol, and the old Harbor validates
// every request with its own):
//   RESPONSE  the old Harbor's answer must satisfy the new schema. Breaking: a property that is required in the new schema and
//             absent from the old one, a type change, fewer allowed values or variants, a tightened bound.
//   REQUEST   what the new core sends must satisfy the old schema. Breaking: a property the old schema requires that the new one
//             dropped, a type change, more values or variants than the old one allows, a loosened bound. An extra optional
//             property is reported as "note": it is harmless unless the old Harbor rejects unknown keys.
// Routes present in only one build are listed (a route only in the new build is a feature the old Harbor lacks).
// JSON Schema comes from zod's own toJSONSchema; both builds are expected to use the same zod major. The comparison is in
// contract-diff-lib.mjs (tested by test-contract-diff.mjs). What a JSON Schema cannot say is NOT detected: refinements and
// transforms, default values, and checks a Harbor makes in code. The tool prints that limit with its result.
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { diffSchemas } from './contract-diff-lib.mjs';

const [oldIndex, newIndex] = process.argv.slice(2);
if (!oldIndex || !newIndex) { console.error('usage: protocol-contract-diff.mjs <old-protocol-index.js> <new-protocol-index.js>'); process.exit(2); }
const oldP = await import(pathToFileURL(oldIndex).href);
const newP = await import(pathToFileURL(newIndex).href);
const require = createRequire(newIndex);
const { z } = require('zod');

const toSchema = (schema, io) => {
  if (!schema) return undefined;
  try { return z.toJSONSchema(schema, { io, unrepresentable: 'any', cycles: 'ref', reused: 'inline' }); } catch { return { unrepresentable: true }; }
};

const results = [];
const oldRoutes = oldP.routes ?? {}, newRoutes = newP.routes ?? {};
const keyOf = (r) => `${r.method} ${r.path}`;
const oldByKey = new Map(Object.entries(oldRoutes).map(([n, r]) => [keyOf(r), [n, r]]));
const newByKey = new Map(Object.entries(newRoutes).map(([n, r]) => [keyOf(r), [n, r]]));
const onlyNew = [...newByKey.keys()].filter((k) => !oldByKey.has(k));
const onlyOld = [...oldByKey.keys()].filter((k) => !newByKey.has(k));

for (const [k, [name, nr]] of newByKey) {
  const found = oldByKey.get(k);
  if (!found) continue;
  const or = found[1];
  const out = [];
  for (const [part, side, io] of [['response', 'response', 'output'], ['request', 'request', 'input'], ['params', 'request', 'input'], ['query', 'request', 'input']]) {
    const a = toSchema(or[part], io), b = toSchema(nr[part], io);
    if (a && b) out.push(...diffSchemas(a, b, side).map((c) => ({ ...c, at: `${part}${c.at === '(root)' ? '' : c.at}` })));
    else if (!!a !== !!b) out.push({ kind: 'breaking', at: part, msg: a ? `the ${part} schema was removed` : `a ${part} schema was added` });
  }
  if (out.length) results.push({ route: `${name} (${k})`, changes: out });
}

let breaking = 0;
for (const { route, changes } of results) {
  const b = changes.filter((c) => c.kind === 'breaking');
  breaking += b.length;
  console.log(`${b.length ? 'BREAKING' : 'note    '} ${route}`);
  for (const c of changes) console.log(`    ${c.kind === 'breaking' ? '!!' : '  '} ${c.at}: ${c.msg}`);
}
console.log(`\nroutes in both builds: ${[...newByKey.keys()].filter((k) => oldByKey.has(k)).length}; with any difference: ${results.length}; breaking differences: ${breaking}`);
console.log(`routes only in the NEW build (${onlyNew.length}): ${onlyNew.join('; ') || 'none'}`);
console.log(`routes only in the OLD build (${onlyOld.length}): ${onlyOld.join('; ') || 'none'}`);
// Event frames (live socket): variants of the discriminated unions, response direction (the new client parses what the old server sends).
for (const name of ['SpaceEvent', 'ServerFrame', 'ClientFrame']) {
  if (!oldP[name] || !newP[name]) continue;
  const out = diffSchemas(toSchema(oldP[name], 'output'), toSchema(newP[name], 'output'), name === 'ClientFrame' ? 'request' : 'response').map((c) => ({ ...c, at: `${name}${c.at === '(root)' ? '' : c.at}` }));
  console.log(`${out.some((c) => c.kind === 'breaking') ? 'BREAKING' : out.length ? 'note    ' : 'same    '} ${name}${out.length ? '' : ' (no difference)'}`);
  for (const c of out) console.log(`    ${c.kind === 'breaking' ? '!!' : '  '} ${c.at}: ${c.msg}`);
  if (out.some((c) => c.kind === 'breaking')) breaking += out.filter((c) => c.kind === 'breaking').length;
}
console.log('\nNot detected by this tool: refinements and transforms, default values, and checks a Harbor makes in code (a JSON Schema cannot say them).');
process.exit(breaking > 0 ? 1 : 0);
