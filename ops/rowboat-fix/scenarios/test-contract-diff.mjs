// Controls for the comparison behind protocol-contract-diff.mjs (2026-12-10), on hand-written JSON Schema fixtures: no zod, no Docker.
//   usage: node test-contract-diff.mjs
// Each case states the direction and whether a breaking difference MUST (or must not) be reported, so the tool is shown to see
// the changes a contract review cares about and to stay quiet about the harmless ones. The first group are the blind spots a
// review reproduced against the first version (same-length positional unions, record values, tuples, $ref'd types).
import { diffSchemas } from './contract-diff-lib.mjs';
let pass = 0, fail = 0;
const t = (name, a, b, side, want, fragment) => {
  const out = diffSchemas(a, b, side);
  const breaking = out.filter((c) => c.kind === 'breaking');
  const got = want === 'breaking' ? breaking.length > 0 : want === 'note' ? breaking.length === 0 && out.length > 0 : out.length === 0;
  const frag = fragment ? out.some((c) => `${c.at} ${c.msg}`.includes(fragment)) : true;
  if (got && frag) { console.log(`PASS  ${name}`); pass++; } else { console.log(`FAIL  ${name}  (wanted ${want}${fragment ? ` mentioning "${fragment}"` : ''}; got ${JSON.stringify(out)})`); fail++; }
};
const obj = (props, required = []) => ({ type: 'object', properties: props, required });
const str = { type: 'string' }, num = { type: 'number' }, bool = { type: 'boolean' };

console.log('== blind spots found by review');
t('a same-length positional union whose member changes type', { anyOf: [{ type: 'string', minLength: 2 }, { type: 'integer' }] }, { anyOf: [{ type: 'string', minLength: 2 }, bool] }, 'response', 'breaking', 'type');
t('a record whose value type changes', { type: 'object', additionalProperties: str }, { type: 'object', additionalProperties: num }, 'response', 'breaking', 'type');
t('a record whose value gains a required property', { type: 'object', additionalProperties: obj({ a: str }, ['a']) }, { type: 'object', additionalProperties: obj({ a: str, b: str }, ['a', 'b']) }, 'response', 'breaking', 'REQUIRED');
t('a tuple element changes type', { type: 'array', prefixItems: [str, num] }, { type: 'array', prefixItems: [str, bool] }, 'response', 'breaking', 'type');
t('a tuple gains an element', { type: 'array', prefixItems: [str] }, { type: 'array', prefixItems: [str, num] }, 'response', 'breaking', 'tuple length');
t('a $ref\'d type gains a required property', { properties: { x: { $ref: '#/$defs/X' } }, required: ['x'], $defs: { X: obj({ a: str }, ['a']) } },
  { properties: { x: { $ref: '#/$defs/X' } }, required: ['x'], $defs: { X: obj({ a: str, b: str }, ['a', 'b']) } }, 'response', 'breaking', 'REQUIRED');
t('a nullable (positional union with null) becomes non-null', { anyOf: [str, { type: 'null' }] }, { anyOf: [str, str] }, 'response', 'breaking', 'type');

console.log('== constraints a first version did not look at');
t('multipleOf changes', { type: 'number', multipleOf: 5 }, { type: 'number', multipleOf: 10 }, 'response', 'breaking', 'multipleOf');
t('uniqueItems is added', { type: 'array', items: str }, { type: 'array', items: str, uniqueItems: true }, 'response', 'breaking', 'uniqueItems');
t('minProperties is tightened', { type: 'object', minProperties: 1 }, { type: 'object', minProperties: 3 }, 'response', 'breaking', 'minProperties');
t('maxProperties is loosened: the new core may send more keys', { type: 'object', maxProperties: 3 }, { type: 'object', maxProperties: 9 }, 'request', 'breaking', 'maxProperties');
t('propertyNames change', { type: 'object', propertyNames: { pattern: '^[a-z]+$' } }, { type: 'object', propertyNames: { pattern: '^[A-Z]+$' } }, 'response', 'breaking', 'pattern');

console.log('== response direction (a new core reading an old Harbor)');
t('identical schemas: nothing', obj({ a: str }, ['a']), obj({ a: str }, ['a']), 'response', 'none');
t('an optional property added: a note only', obj({ a: str }, ['a']), obj({ a: str, b: str }, ['a']), 'response', 'note');
t('a REQUIRED property added', obj({ a: str }, ['a']), obj({ a: str, b: str }, ['a', 'b']), 'response', 'breaking', 'REQUIRED');
t('an optional property becomes required', obj({ a: str }, []), obj({ a: str }, ['a']), 'response', 'breaking', 'became required');
t('a property removed: a note only (the new core ignores what it no longer reads)', obj({ a: str, b: str }, ['a']), obj({ a: str }, ['a']), 'response', 'note');
t('a type change', obj({ a: str }, ['a']), obj({ a: num }, ['a']), 'response', 'breaking', 'type');
t('enum values removed', { enum: ['a', 'b'] }, { enum: ['a'] }, 'response', 'breaking', 'removed');
t('enum values added: a note only', { enum: ['a'] }, { enum: ['a', 'b'] }, 'response', 'note');
t('a discriminated-union variant removed', { oneOf: [obj({ type: { const: 'x' } }), obj({ type: { const: 'y' } })] }, { oneOf: [obj({ type: { const: 'x' } })] }, 'response', 'breaking', 'removed');
t('a discriminated-union variant added: a note only', { oneOf: [obj({ type: { const: 'x' } })] }, { oneOf: [obj({ type: { const: 'x' } }), obj({ type: { const: 'y' } })] }, 'response', 'note');
t('a bound tightened (minLength)', { type: 'string', minLength: 1 }, { type: 'string', minLength: 5 }, 'response', 'breaking', 'minLength');
t('a bound loosened (maxLength): a note only', { type: 'string', maxLength: 5 }, { type: 'string', maxLength: 50 }, 'response', 'note');

console.log('== request direction (an old Harbor reading a new core)');
t('a property the old schema requires is dropped', obj({ a: str, b: str }, ['a', 'b']), obj({ a: str }, ['a']), 'request', 'breaking', 'REQUIRES');
t('a required property added: a note (the new core sends it, the old Harbor ignores it)', obj({ a: str }, ['a']), obj({ a: str, b: str }, ['a', 'b']), 'request', 'note');
t('enum values added: the new core may send a value the old Harbor rejects', { enum: ['a'] }, { enum: ['a', 'b'] }, 'request', 'breaking', 'added');
t('a union variant added: the new core may send it', { anyOf: [str] }, { anyOf: [str, num] }, 'request', 'breaking', 'variants');
t('a bound loosened: the new core may send a longer value', { type: 'string', maxLength: 5 }, { type: 'string', maxLength: 50 }, 'request', 'breaking', 'maxLength');
t('a bound tightened: a note only', { type: 'string', maxLength: 50 }, { type: 'string', maxLength: 5 }, 'request', 'note');

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
