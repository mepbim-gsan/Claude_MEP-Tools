"""建築IFCの IfcSpace を設備IFCへ移植する。
usage: python3 -I transplant.py A.ifc EM.ifc OUT.ifc
- 形状・配置は参照をたどって丸ごとコピー（ID をずらす）
- OwnerHistory・表現コンテキストは設備側のものに付け替え
- 部屋の配置は設備側の同名階の配置にぶら下げる（階の原点はどちらも原点）
- 設備側に無い階の部屋、および名前が「面積」の面積算定用の部屋は除外
"""
import re, sys

def load(path):
    t = open(path, encoding='latin1').read()
    ents = {}
    for m in re.finditer(r'^#(\d+)\s*=\s*(.*?);\s*$', t, re.M | re.S):
        ents[int(m.group(1))] = m.group(2)
    return t, ents

def refs(s):
    # 文字列リテラル内の # を除外して参照を拾う
    s = re.sub(r"'(?:[^']|'')*'", "''", s)
    return [int(x) for x in re.findall(r'#(\d+)', s)]

def dec(s):
    return re.sub(r'\\X2\\([0-9A-F]+)\\X0\\', lambda m: ''.join(chr(int(m.group(1)[i:i+4], 16)) for i in range(0, len(m.group(1)), 4)), s)

def strval(s, idx):
    toks = re.findall(r"'(?:[^']|'')*'|\$|\*|#\d+|\.[A-Z_]+\.|[^,()]+", s[s.index('(')+1:])
    return toks[idx]

srcA, dstE, out = sys.argv[1:4]
_, A = load(srcA)
tE, E = load(dstE)

def first(ents, prefix):
    return next(k for k, v in ents.items() if v.startswith(prefix))

ohA, ohE = first(A, 'IFCOWNERHISTORY('), first(E, 'IFCOWNERHISTORY(')
def ctx_map():
    m = {}
    subE = {re.match(r"IFCGEOMETRICREPRESENTATIONSUBCONTEXT\('([^']*)'", v).group(1): k for k, v in E.items() if v.startswith('IFCGEOMETRICREPRESENTATIONSUBCONTEXT(')}
    mainE = first(E, 'IFCGEOMETRICREPRESENTATIONCONTEXT(')
    for k, v in A.items():
        if v.startswith('IFCGEOMETRICREPRESENTATIONSUBCONTEXT('):
            m[k] = subE.get(re.match(r"IFCGEOMETRICREPRESENTATIONSUBCONTEXT\('([^']*)'", v).group(1), mainE)
        elif v.startswith('IFCGEOMETRICREPRESENTATIONCONTEXT('):
            m[k] = mainE
    return m
fixed = {ohA: ohE, **ctx_map()}

def storeys(ents):
    d = {}
    for k, v in ents.items():
        if v.startswith('IFCBUILDINGSTOREY('):
            d[k] = (dec(strval(v, 2)).strip("'"), refs(v)[1])  # 名前, ObjectPlacement
    return d
stA, stE = storeys(A), storeys(E)
stE_by_name = {n: (k, pl) for k, (n, pl) in stE.items()}
plA_storey = {pl: n for k, (n, pl) in stA.items()}

# 部屋 → 階
space_storey = {}
for k, v in A.items():
    if v.startswith('IFCRELAGGREGATES('):
        r = refs(v)
        if r[1] in stA:
            for s in r[2:]:
                if A.get(s, '').startswith('IFCSPACE('):
                    space_storey[s] = stA[r[1]][0]

targets, skipped = [], []
for k, v in A.items():
    if not v.startswith('IFCSPACE('):
        continue
    name = dec(strval(v, 7)).strip("'")
    st = space_storey.get(k)
    if st not in stE_by_name or name == '面積':
        skipped.append((st, name)); continue
    targets.append(k)

# 部屋の配置: 親（階の配置）を設備側の階の配置に付け替える
for k in targets:
    pl = refs(A[k])[1]
    parent = refs(A[pl])[0]
    if parent in plA_storey:
        fixed[parent] = stE_by_name[plA_storey[parent]][1]

# 参照を再帰的に集める
need, stack = set(), list(targets)
while stack:
    k = stack.pop()
    if k in need or k in fixed:
        continue
    need.add(k)
    stack.extend(r for r in refs(A[k]) if r not in fixed)

offset = max(E) + 1 - min(need)
idmap = {k: k + offset for k in need}
idmap.update(fixed)

def remap(s):
    parts = re.split(r"('(?:[^']|'')*')", s)
    return ''.join(p if i % 2 else re.sub(r'#(\d+)', lambda m: '#%d' % idmap[int(m.group(1))], p) for i, p in enumerate(parts))

lines = ['#%d=%s;' % (idmap[k], remap(A[k])) for k in sorted(need)]
nid = max(idmap.values()) + 1
by_storey = {}
for k in targets:
    by_storey.setdefault(space_storey[k], []).append(idmap[k])
for n, sp in by_storey.items():
    lines.append("#%d=IFCRELAGGREGATES('%s',#%d,$,$,#%d,(%s));" % (nid, ('0VentSpaces%04d' % nid)[:22].ljust(22, '0'), ohE, stE_by_name[n][0], ','.join('#%d' % x for x in sp)))
    nid += 1

i = tE.rindex('ENDSEC;')
open(out, 'w', encoding='latin1').write(tE[:i] + '\n'.join(lines) + '\n' + tE[i:])
print('移植', len(targets), '室 / 除外', len(skipped), skipped[:10])
print({n: len(v) for n, v in by_storey.items()})
