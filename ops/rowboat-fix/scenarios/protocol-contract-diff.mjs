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
// JSON Schema comes from zod's own toJSONSchema; both builds are expected to use the same zod major.
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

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
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// side: 'response' (new must accept old's output) or 'request' (old must accept new's input)
function diff(a, b, path, side, out, depth = 0) {
  if (depth > 12 || !isObj(a) || !isObj(b)) return;
  const emit = (kind, msg) => out.push({ kind, at: path || '(root)', msg });
  // resolve local refs naively by inlining ($defs are inlined by `reused: inline`; leave anything else alone)
  if (a.type !== b.type && (a.type || b.type)) emit('breaking', `type ${JSON.stringify(a.type)} -> ${JSON.stringify(b.type)}`);
  if (Array.isArray(a.enum) || Array.isArray(b.enum)) {
    const A = new Set((a.enum ?? []).map(String)), B = new Set((b.enum ?? []).map(String));
    const added = [...B].filter((x) => !A.has(x)), removed = [...A].filter((x) => !B.has(x));
    if (added.length) emit(side === 'request' ? 'breaking' : 'note', `values added: ${added.join(', ')}`);
    if (removed.length) emit(side === 'response' ? 'breaking' : 'note', `values removed: ${removed.join(', ')}`);
  }
  if ('const' in a || 'const' in b) if (a.const !== b.const) emit('breaking', `const ${JSON.stringify(a.const)} -> ${JSON.stringify(b.const)}`);
  for (const key of ['minLength', 'minimum', 'exclusiveMinimum', 'minItems']) {
    if (a[key] !== b[key]) emit((side === 'response' ? (b[key] ?? -Infinity) > (a[key] ?? -Infinity) : (b[key] ?? -Infinity) < (a[key] ?? -Infinity)) ? 'breaking' : 'note', `${key} ${a[key]} -> ${b[key]}`);
  }
  for (const key of ['maxLength', 'maximum', 'exclusiveMaximum', 'maxItems']) {
    if (a[key] !== b[key]) emit((side === 'response' ? (b[key] ?? Infinity) < (a[key] ?? Infinity) : (b[key] ?? Infinity) > (a[key] ?? Infinity)) ? 'breaking' : 'note', `${key} ${a[key]} -> ${b[key]}`);
  }
  if (a.pattern !== b.pattern) emit('breaking', `pattern ${a.pattern} -> ${b.pattern}`);
  if (a.format !== b.format) emit('breaking', `format ${a.format} -> ${b.format}`);
  if (isObj(a.properties) || isObj(b.properties)) {
    const ap = a.properties ?? {}, bp = b.properties ?? {};
    const ar = new Set(a.required ?? []), br = new Set(b.required ?? []);
    for (const k of new Set([...Object.keys(ap), ...Object.keys(bp)])) {
      const here = `${path}.${k}`;
      if (!(k in ap)) {
        if (side === 'response') emit(br.has(k) ? 'breaking' : 'note', `property added${br.has(k) ? ' and REQUIRED (the old Harbor does not send it)' : ' (optional)'}: ${k}`);
        else emit('note', `property added${br.has(k) ? ' (required: the new core sends it)' : ' (optional)'}: ${k}`);
      } else if (!(k in bp)) {
        if (side === 'request' && ar.has(k)) emit('breaking', `property the old schema REQUIRES was dropped: ${k}`);
        else emit('note', `property removed: ${k}`);
      } else {
        if (side === 'response' && !ar.has(k) && br.has(k)) emit('breaking', `property became required: ${k}`);
        if (side === 'request' && !br.has(k) && ar.has(k)) emit('breaking', `property the old schema requires is now optional (the new core may omit it): ${k}`);
        diff(ap[k], bp[k], here, side, out, depth + 1);
      }
    }
  }
  if (isObj(a.items) && isObj(b.items)) diff(a.items, b.items, `${path}[]`, side, out, depth + 1);
  for (const u of ['anyOf', 'oneOf']) {
    if (Array.isArray(a[u]) || Array.isArray(b[u])) {
      const A = a[u] ?? [], B = b[u] ?? [];
      // A variant is identified by its discriminator: the first property that is a constant (type, kind, state, op, outcome …).
      // Variants without one are identified by their position, so they are only compared when both sides have the same count.
      const tag = (v, i) => {
        for (const [key, prop] of Object.entries(v?.properties ?? {})) if (isObj(prop) && 'const' in prop) return `${key}=${JSON.stringify(prop.const)}`;
        if (v && 'const' in v) return `const=${JSON.stringify(v.const)}`;
        return `#${i}:${v?.type ?? v?.$ref ?? '?'}`;
      };
      const at = A.map(tag), bt = B.map(tag);
      const positional = at.every((t) => t.startsWith('#')) && bt.every((t) => t.startsWith('#'));
      if (!positional || A.length !== B.length) {
        const aSet = new Set(at), bSet = new Set(bt);
        const added = bt.filter((x) => !aSet.has(x)), removed = at.filter((x) => !bSet.has(x));
        if (added.length) emit(side === 'request' ? 'breaking' : 'note', `variants added: ${added.join(', ')}`);
        if (removed.length) emit(side === 'response' ? 'breaking' : 'note', `variants removed: ${removed.join(', ')}`);
      }
      const byTag = new Map(B.map((v, i) => [bt[i], v]));
      A.forEach((v, i) => { const m = byTag.get(at[i]); if (m) diff(v, m, `${path}<${at[i]}>`, side, out, depth + 1); });
    }
  }
}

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
    const before = [];
    diff(toSchema(or[part], io), toSchema(nr[part], io), part, side, before);
    out.push(...before);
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
  const out = [];
  diff(toSchema(oldP[name], 'output'), toSchema(newP[name], 'output'), name, name === 'ClientFrame' ? 'request' : 'response', out);
  console.log(`${out.some((c) => c.kind === 'breaking') ? 'BREAKING' : out.length ? 'note    ' : 'same    '} ${name}${out.length ? '' : ' (no difference)'}`);
  for (const c of out) console.log(`    ${c.kind === 'breaking' ? '!!' : '  '} ${c.at}: ${c.msg}`);
  if (out.some((c) => c.kind === 'breaking')) breaking += out.filter((c) => c.kind === 'breaking').length;
}
process.exit(breaking > 0 ? 1 : 0);
