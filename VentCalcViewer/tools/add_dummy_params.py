"""移植済み IFC に仮の換気パラメータ（Pset 換気計算）と機器パラメータを付ける。
usage: python3 -I add_dummy.py IN.ifc geom.json OUT.ifc
"""
import json, math, re, sys, itertools

src, gpath, out = sys.argv[1:4]
t = open(src, encoding='latin1').read()
g = json.load(open(gpath))
oh = int(re.search(r'^#(\d+)=IFCOWNERHISTORY\(', t, re.M).group(1))
nid = max(int(x) for x in re.findall(r'^#(\d+)=', t, re.M)) + 1
B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$'
cnt = itertools.count(1)
def guid():
    n = next(cnt); s = ''
    for _ in range(6):
        s = B64[n % 64] + s; n //= 64
    return '1Vent' + s.rjust(17, '0')

def x2(s):
    o = ''
    for ch in s:
        o += ch if ord(ch) < 128 else '\\X2\\%04X\\X0\\' % ord(ch)
    return o.replace('\\X0\\\\X2\\', '')
lines = []
def add(s):
    global nid
    lines.append('#%d=%s;' % (nid, s)); nid += 1; return nid - 1

def val(k, v):
    if isinstance(v, bool): return 'IFCBOOLEAN(.%s.)' % ('T' if v else 'F')
    if isinstance(v, str): return "IFCLABEL('%s')" % x2(v)
    if k in ('天井高h', 'シックハウス天井高hs'): return 'IFCLENGTHMEASURE(%r)' % float(round(v * 1000, 1))  # mm
    if k in ('床面積Af', 'シックハウス床面積As'): return 'IFCAREAMEASURE(%r)' % float(v)
    return 'IFCREAL(%r)' % float(v)

def pset(obj, name, props):
    ps = [add("IFCPROPERTYSINGLEVALUE('%s',$,%s,$)" % (x2(k), val(k, v))) for k, v in props.items() if v is not None]
    p = add("IFCPROPERTYSET('%s',#%d,'%s',$,(%s))" % (guid(), oh, x2(name), ','.join('#%d' % x for x in ps)))
    add("IFCRELDEFINESBYPROPERTIES('%s',#%d,$,$,(#%d),#%d)" % (guid(), oh, obj, p))

def ceil50(v): return int(math.ceil(v / 50.0) * 50)

KYO = [(r'会議室', 3), (r'事務室', 5), (r'署長室|支局長室|庁舎管理室|庁務員室', 10), (r'休憩室', 5)]
floor_of = {}
spaces = sorted(g['spaces'], key=lambda s: (s['mn'][1], str(s['number'])))
rooms = {}
ng_left, miss_left, sep_left, hs_left = 2, 1, 1, 1
for s in spaces:
    name, no = s['name'], str(s['number'])
    Af = round(s['area'], 2)
    h = round(s['mx'][1] - s['mn'][1], 2)
    fl = round(s['mn'][1] / 4.1)
    floor_of[no] = fl
    p = {'居室': False, '床面積Af': Af, '天井高h': h}
    req = []
    N = next((n for r, n in KYO if re.search(r, name)), None)
    if N:
        p.update({'居室': True, '占有面積N': N, 'シックハウス換気回数ns': 0.3})
        req += [20 * Af / N, 0.3 * Af * h]
        if hs_left and re.search('事務室', name):
            p['シックハウス天井高hs'] = 3.5; req[-1] = 0.3 * Af * 3.5; hs_left -= 1
        if re.search('会議室', name):
            p.update({'人員密度np': 0.5, '1人あたり外気量Qp': 25})
            req.append(0.5 * Af * 25)
        p['換気種別'] = '第1種'
    elif re.search('便所|便房', name):
        p.update({'換気回数n': 10, '換気種別': '第3種'}); req.append(10 * Af * h)
    elif re.search('湯沸', name):
        if sep_left:
            p.update({'調理室等別紙': True, '調理室等有効換気量': 250}); req.append(250); sep_left -= 1
        else:
            p.update({'フード別定数NF': 40, '理論排ガス量K': 0.93, '燃料消費量Q': 5.8}); req.append(40 * 0.93 * 5.8)
        p['換気種別'] = '第3種'
    elif re.search('電気室|電算室', name):
        Hs = 15 if '電気' in name else 8
        p.update({'発生熱量Hs': Hs, '温度差ΔT': 10, '換気種別': '第1種'}); req.append(3600 * Hs / (1.2 * 1.006 * 10))
    elif re.search('機械室|ポンプ', name):
        p.update({'換気回数n': 5, '換気種別': '第1種'}); req.append(5 * Af * h)
    elif re.search('倉庫|書庫|SK|更衣', name):
        n = 5 if re.search('SK|更衣', name) else 3
        p.update({'換気回数n': n, '換気種別': '第3種'}); req.append(n * Af * h)
    if req:
        vd = ceil50(max(req) * 1.1)
        if ng_left and p.get('居室') and re.search('会議室', name):
            vd = ceil50(max(req) * 0.8); ng_left -= 1
        elif ng_left and re.search('機械室', name):
            vd = ceil50(max(req) * 0.8); ng_left -= 1
        if miss_left and p.get('居室') and re.search('事務室', name):
            vd = None; miss_left -= 1
        p['設計換気量'] = vd
        if vd:
            if p['換気種別'] == '第1種':
                p['外気量'] = vd; p['排気量'] = ceil50(vd * 0.9)
            else:
                p['排気量'] = vd
    rooms[no] = p
    pset(s['id'], '換気計算', p)

# 機器: 機器番号・設置場所・対象室
seq = {}
for e in g['equips']:
    tp = e['type'] or ''
    if 'FAN' in tp: pre = 'EF'
    elif '全熱交付' in tp: pre = 'ACC'
    elif '全熱交換器' in tp: pre = 'HEU'
    else: continue
    seq[pre] = seq.get(pre, 0) + 1
    no = '%s-%d' % (pre, seq[pre])
    place = e['room']
    if pre == 'ACC' and place is not None:
        fl = floor_of.get(str(place))
        target = [k for k, v in rooms.items() if v['居室'] and floor_of[k] == fl]
    else:
        target = [str(place)] if place is not None else []
    pset(e['id'], '換気機器', {'機器番号': no, '設置場所': str(place) if place is not None else None, '対象室': ';'.join(target) or None})

i = t.rindex('ENDSEC;')
open(out, 'w', encoding='latin1').write(t[:i] + '\n'.join(lines) + '\n' + t[i:])
print('rooms', len(rooms), 'equips', seq)
