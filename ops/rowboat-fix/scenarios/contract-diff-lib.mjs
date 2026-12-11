// The comparison behind protocol-contract-diff.mjs (2026-12-10), on JSON Schema documents so that it can be tested with hand-written
// fixtures (test-contract-diff.mjs) and needs no zod.
//
//   diffSchemas(oldDoc, newDoc, side) -> [{ kind: 'breaking' | 'note', at, msg }]
//
// side 'response': the OLD Harbor's answer must satisfy the NEW schema (a new core reading an old Harbor).
//   breaking: a property that is required in the new schema and absent from the old one, a type change, fewer allowed values or
//   variants, a tightened bound.
// side 'request': what the NEW core sends must satisfy the OLD schema (an old Harbor reading a new core).
//   breaking: a property the old schema requires that the new one dropped, a type change, more values or variants than the old
//   one allows, a loosened bound.
// Handled: properties and required, enum and const, type, string/number/array/object bounds, multipleOf, uniqueItems, pattern and
// format, propertyNames, array items, tuple
// items (prefixItems), record values (additionalProperties as a schema), anyOf/oneOf/allOf (variants matched by their
// discriminator constant where there is one, by position otherwise), and local $ref into $defs (cycles are cut at a depth limit).
// NOT represented in JSON Schema, therefore NOT detected: refinements and transforms (`.refine`, `.transform`), default values,
// custom error messages, whether an object is strict or strips unknown keys (zod emits `additionalProperties: false` for both in
// its output mode), and anything a Harbor checks in code rather than in its schema.
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_DEPTH = 14;

function deref(node, root) {
  let n = node, hops = 0;
  while (isObj(n) && typeof n.$ref === 'string' && hops++ < 8) {
    const m = n.$ref.match(/^#\/\$defs\/(.+)$/);
    const target = m && isObj(root?.$defs) ? root.$defs[m[1]] : undefined;
    if (!isObj(target)) return n;
    n = target;
  }
  return n;
}

export function diffSchemas(oldDoc, newDoc, side) {
  const out = [];
  const emit = (kind, at, msg) => out.push({ kind, at: at || '(root)', msg });
  const widerIsBreaking = side === 'request';   // more values / variants than the old schema allows
  const narrowerIsBreaking = side === 'response'; // fewer values / variants than the old answers may carry

  function walk(a0, b0, path, depth) {
    if (depth > MAX_DEPTH) return;
    const a = deref(a0, oldDoc), b = deref(b0, newDoc);
    if (!isObj(a) || !isObj(b)) return;

    if (JSON.stringify(a.type) !== JSON.stringify(b.type) && (a.type !== undefined || b.type !== undefined)) emit('breaking', path, `type ${JSON.stringify(a.type)} -> ${JSON.stringify(b.type)}`);
    if (Array.isArray(a.enum) || Array.isArray(b.enum)) {
      const A = new Set((a.enum ?? []).map(String)), B = new Set((b.enum ?? []).map(String));
      const added = [...B].filter((x) => !A.has(x)), removed = [...A].filter((x) => !B.has(x));
      if (added.length) emit(widerIsBreaking ? 'breaking' : 'note', path, `values added: ${added.join(', ')}`);
      if (removed.length) emit(narrowerIsBreaking ? 'breaking' : 'note', path, `values removed: ${removed.join(', ')}`);
    }
    if (('const' in a || 'const' in b) && a.const !== b.const) emit('breaking', path, `const ${JSON.stringify(a.const)} -> ${JSON.stringify(b.const)}`);
    for (const k of ['minLength', 'minimum', 'exclusiveMinimum', 'minItems', 'minProperties']) {
      if (a[k] === b[k]) continue;
      const tighter = (b[k] ?? -Infinity) > (a[k] ?? -Infinity);
      emit((side === 'response' ? tighter : !tighter) ? 'breaking' : 'note', path, `${k} ${a[k]} -> ${b[k]}`);
    }
    for (const k of ['maxLength', 'maximum', 'exclusiveMaximum', 'maxItems', 'maxProperties']) {
      if (a[k] === b[k]) continue;
      const tighter = (b[k] ?? Infinity) < (a[k] ?? Infinity);
      emit((side === 'response' ? tighter : !tighter) ? 'breaking' : 'note', path, `${k} ${a[k]} -> ${b[k]}`);
    }
    if (a.pattern !== b.pattern) emit('breaking', path, `pattern ${a.pattern} -> ${b.pattern}`);
    for (const k of ['multipleOf', 'uniqueItems']) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) emit('breaking', path, `${k} ${JSON.stringify(a[k])} -> ${JSON.stringify(b[k])}`);
    if (isObj(a.propertyNames) && isObj(b.propertyNames)) walk(a.propertyNames, b.propertyNames, `${path}{names}`, depth + 1);
    if (a.format !== b.format) emit('breaking', path, `format ${a.format} -> ${b.format}`);

    if (isObj(a.properties) || isObj(b.properties)) {
      const ap = a.properties ?? {}, bp = b.properties ?? {};
      const ar = new Set(a.required ?? []), br = new Set(b.required ?? []);
      for (const k of new Set([...Object.keys(ap), ...Object.keys(bp)])) {
        const here = `${path}.${k}`;
        if (!(k in ap)) {
          if (side === 'response') emit(br.has(k) ? 'breaking' : 'note', here, br.has(k) ? 'property added and REQUIRED (the old Harbor does not send it)' : 'property added (optional)');
          else emit('note', here, br.has(k) ? 'property added (required: the new core sends it)' : 'property added (optional)');
        } else if (!(k in bp)) {
          if (side === 'request' && ar.has(k)) emit('breaking', here, 'property the old schema REQUIRES was dropped');
          else emit('note', here, 'property removed');
        } else {
          if (side === 'response' && !ar.has(k) && br.has(k)) emit('breaking', here, 'property became required');
          if (side === 'request' && ar.has(k) && !br.has(k)) emit('breaking', here, 'property the old schema requires is now optional (the new core may omit it)');
          walk(ap[k], bp[k], here, depth + 1);
        }
      }
    }
    // records (z.record) and strictness
    const aAdd = a.additionalProperties, bAdd = b.additionalProperties;
    if (isObj(aAdd) && isObj(bAdd)) walk(aAdd, bAdd, `${path}{}`, depth + 1);
    else if (JSON.stringify(aAdd) !== JSON.stringify(bAdd)) emit('note', path, `additionalProperties ${JSON.stringify(aAdd)} -> ${JSON.stringify(bAdd)}`);
    // arrays and tuples
    if (isObj(a.items) && isObj(b.items)) walk(a.items, b.items, `${path}[]`, depth + 1);
    if (Array.isArray(a.prefixItems) || Array.isArray(b.prefixItems)) {
      const A = a.prefixItems ?? [], B = b.prefixItems ?? [];
      if (A.length !== B.length) emit('breaking', path, `tuple length ${A.length} -> ${B.length}`);
      for (let i = 0; i < Math.min(A.length, B.length); i++) walk(A[i], B[i], `${path}[${i}]`, depth + 1);
    }
    // unions and intersections
    for (const u of ['anyOf', 'oneOf', 'allOf']) {
      if (!Array.isArray(a[u]) && !Array.isArray(b[u])) continue;
      const A = a[u] ?? [], B = b[u] ?? [];
      const tagOf = (v, i, doc) => {
        const d = deref(v, doc);
        for (const [key, prop] of Object.entries(d?.properties ?? {})) if (isObj(prop) && 'const' in prop) return `${key}=${JSON.stringify(prop.const)}`;
        if (isObj(d) && 'const' in d) return `const=${JSON.stringify(d.const)}`;
        return `#${i}`;
      };
      const at = A.map((v, i) => tagOf(v, i, oldDoc)), bt = B.map((v, i) => tagOf(v, i, newDoc));
      const discriminated = at.some((t) => !t.startsWith('#')) || bt.some((t) => !t.startsWith('#'));
      if (discriminated) {
        const aSet = new Set(at), bSet = new Set(bt);
        const added = bt.filter((x) => !aSet.has(x)), removed = at.filter((x) => !bSet.has(x));
        if (added.length) emit(widerIsBreaking ? 'breaking' : 'note', path, `variants added: ${added.join(', ')}`);
        if (removed.length) emit(narrowerIsBreaking ? 'breaking' : 'note', path, `variants removed: ${removed.join(', ')}`);
        const byTag = new Map(B.map((v, i) => [bt[i], v]));
        A.forEach((v, i) => { const m = byTag.get(at[i]); if (m) walk(v, m, `${path}<${at[i]}>`, depth + 1); });
      } else {
        // no discriminator: variants are compared by position (a nullable is [x, null]); a different count is a change of the union
        if (A.length !== B.length) emit(A.length < B.length ? (widerIsBreaking ? 'breaking' : 'note') : (narrowerIsBreaking ? 'breaking' : 'note'), path, `${u} variants ${A.length} -> ${B.length}`);
        for (let i = 0; i < Math.min(A.length, B.length); i++) walk(A[i], B[i], `${path}<#${i}>`, depth + 1);
      }
    }
  }
  walk(oldDoc, newDoc, '', 0);
  return out;
}
