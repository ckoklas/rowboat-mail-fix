#!/usr/bin/env bash
# Mutation test of the contract comparison (2026-12-10): break scenarios/contract-diff-lib.mjs in one specific way, in a scratch
# COPY, and require that scenarios/test-contract-diff.mjs notices. Needs node and python3; no Docker; a few seconds. Exit 0 only if
# the fixtures pass on the unmodified library first and every mutation is then caught by a FAILING fixture.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
command -v python3 >/dev/null && command -v node >/dev/null || { echo "node and python3 are required" >&2; exit 2; }
exec python3 - "$HERE/scenarios" <<'PYEND'
import os, re, shutil, subprocess, sys, tempfile
SC = sys.argv[1]
M = [
 ("positional union members are not compared", "for (let i = 0; i < Math.min(A.length, B.length); i++) walk(A[i], B[i], `${path}<#${i}>`, depth + 1);", ""),
 ("$ref is not resolved", "while (isObj(n) && typeof n.$ref === 'string' && hops++ < 8) {", "while (false) {"),
 ("record values are not compared", "if (isObj(aAdd) && isObj(bAdd)) walk(aAdd, bAdd, `${path}{}`, depth + 1);", "if (false) {}"),
 ("tuples are not compared", "if (Array.isArray(a.prefixItems) || Array.isArray(b.prefixItems)) {", "if (false) {"),
 ("response: a required addition is a note", "emit(br.has(k) ? 'breaking' : 'note', here, br.has(k) ?", "emit('note', here, br.has(k) ?"),
 ("direction of removed enum values is flipped", "emit(narrowerIsBreaking ? 'breaking' : 'note', path, `values removed:", "emit(widerIsBreaking ? 'breaking' : 'note', path, `values removed:"),
 ("direction of added enum values is flipped", "emit(widerIsBreaking ? 'breaking' : 'note', path, `values added:", "emit(narrowerIsBreaking ? 'breaking' : 'note', path, `values added:"),
 ("request: a dropped required property is a note", "if (side === 'request' && ar.has(k)) emit('breaking', here, 'property the old schema REQUIRES was dropped');", "if (false) {}"),
 ("variants removed never break", "if (removed.length) emit(narrowerIsBreaking ? 'breaking' : 'note', path, `variants removed: ${removed.join(', ')}`);", ""),
 ("tightened bounds are ignored", "emit((side === 'response' ? tighter : !tighter) ? 'breaking' : 'note', path, `${k} ${a[k]} -> ${b[k]}`);\n    }\n    for (const k of ['maxLength'", "emit('note', path, `${k} ${a[k]} -> ${b[k]}`);\n    }\n    for (const k of ['maxLength'"),
 ("multipleOf and uniqueItems are ignored", "for (const k of ['multipleOf', 'uniqueItems']) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) emit('breaking', path, `${k} ${JSON.stringify(a[k])} -> ${JSON.stringify(b[k])}`);", ""),
 ("propertyNames are not compared", "if (isObj(a.propertyNames) && isObj(b.propertyNames)) walk(a.propertyNames, b.propertyNames, `${path}{names}`, depth + 1);", ""),
 ("object bounds are not looked at", "['minLength', 'minimum', 'exclusiveMinimum', 'minItems', 'minProperties']", "['minLength', 'minimum', 'exclusiveMinimum', 'minItems']"),
]
def run(dst):
    return subprocess.run(['node', os.path.join(dst, 'test-contract-diff.mjs')], capture_output=True, text=True)
d = tempfile.mkdtemp(); dst = os.path.join(d, 's'); shutil.copytree(SC, dst)
b = run(dst); mm = re.search(r"RESULT: (\d+) passed, (\d+) failed", b.stdout)
shutil.rmtree(d)
if b.returncode != 0 or not mm or int(mm.group(2)) != 0 or int(mm.group(1)) < 25:
    print(f"BASELINE FAILED: the fixtures do not pass on the unmodified library ({mm.group(0) if mm else 'no RESULT line'})"); sys.exit(2)
print(f"baseline: {mm.group(1)} fixtures pass on the unmodified library")
caught = bad = 0
for name, old, new in M:
    d = tempfile.mkdtemp(); dst = os.path.join(d, 's'); shutil.copytree(SC, dst)
    p = os.path.join(dst, 'contract-diff-lib.mjs'); s = open(p).read()
    if s.count(old) != 1:
        print(f"BAD PATTERN  {name}: {s.count(old)} match(es)"); bad += 1; shutil.rmtree(d); continue
    open(p, 'w').write(s.replace(old, new))
    r = run(dst); first = next((l for l in r.stdout.splitlines() if l.startswith('FAIL ')), '')
    ok = r.returncode != 0 and first
    caught += bool(ok)
    print(("caught    " if ok else "SURVIVED  ") + name + (f"   <- {first[6:80]}" if ok else ""))
    shutil.rmtree(d)
print(f"\nmutations: {len(M)}; caught {caught}; survived {len(M) - caught - bad}; bad patterns {bad}")
sys.exit(0 if caught == len(M) else 1)
PYEND
