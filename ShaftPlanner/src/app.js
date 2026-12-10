import * as pdfjsLib from 'pdfjs-dist/build/pdf.mjs';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

(async () => {

const APP_VERSION = 'v02_2026-12-10';
document.querySelectorAll('.app-ver').forEach(el => el.textContent = APP_VERSION);

pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(
  new Blob([document.getElementById('pdfWorkerSrc').textContent], { type: 'text/javascript' }));

const PT_MM = 25.4 / 72;          // PDF 1pt の紙上寸法(mm)
const DEFAULT_SCALE = 100;        // 基点未設定の階は 1:100 として仮配置
const DEFAULT_STORY = 3500;       // 最上階のシャフトの高さ(mm)
const KINDS = { PS: '#2563eb', DS: '#16a34a', ES: '#ea580c', 'その他': '#6b7280' };
const DEFAULT_TYPES = [['冷媒', '#0ea5e9'], ['給水', '#2563eb'], ['給湯', '#dc2626'], ['排水', '#a16207'], ['通気', '#65a30d'],
  ['雨水', '#0891b2'], ['消火', '#e11d48'], ['ガス', '#ca8a04'], ['予備', '#6b7280']];
const $ = id => document.getElementById(id);
const uid = () => Math.random().toString(36).slice(2, 10);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (n, d = 1) => Number(n).toLocaleString('ja-JP', { maximumFractionDigits: d });
const clone = o => JSON.parse(JSON.stringify(o));
const GRID = 10;   // シャフトの座標は 10mm 単位に丸める（Shift で 1mm）
const rnd = (v, free) => free ? Math.round(v) : Math.round(v / GRID) * GRID;

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.tm); toast.tm = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- 保存（IndexedDB） ----------
const db = await new Promise((res, rej) => {
  const r = indexedDB.open('ShaftPlanner', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('pdfs'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
const idb = (store, mode, fn) => new Promise((res, rej) => {
  const tx = db.transaction(store, mode); const req = fn(tx.objectStore(store));
  tx.oncomplete = () => res(req?.result); tx.onerror = () => rej(tx.error);
});
const idbGet = (s, k) => idb(s, 'readonly', st => st.get(k));
const idbPut = (s, k, v) => idb(s, 'readwrite', st => st.put(v, k));
const idbDel = (s, k) => idb(s, 'readwrite', st => st.delete(k));

function normalize(p) {
  p.pdfs ??= []; p.floors ??= []; p.shafts ??= [];
  p.pipeTypes ??= DEFAULT_TYPES.map(([name, color]) => ({ id: uid(), name, color }));
  return p;
}
let project = normalize((await idbGet('kv', 'project')) || {});
const pdfData = new Map();   // pdfId → ArrayBuffer
for (const p of project.pdfs) { const d = await idbGet('pdfs', p.id); if (d) pdfData.set(p.id, d); }

function save() { idbPut('kv', 'project', project); }

// ---------- PDF ----------
const docs = new Map();      // pdfId → PDFDocumentProxy
async function getDoc(pdfId) {
  if (docs.has(pdfId)) return docs.get(pdfId);
  const data = pdfData.get(pdfId); if (!data) return null;
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(data.slice(0)) }).promise;
  docs.set(pdfId, doc); return doc;
}

const pageCache = new Map(); // `${pdfId}:${page}` → { canvas, R, w, h }
async function getPageImage(pdfId, pageNo) {
  const key = pdfId + ':' + pageNo;
  if (pageCache.has(key)) { const v = pageCache.get(key); pageCache.delete(key); pageCache.set(key, v); return v; }
  const doc = await getDoc(pdfId); if (!doc) return null;
  const page = await doc.getPage(pageNo);
  const vp1 = page.getViewport({ scale: 1 });
  const R = Math.min(4, 5000 / Math.max(vp1.width, vp1.height));
  const vp = page.getViewport({ scale: R });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const v = { canvas, R, w: vp1.width, h: vp1.height };
  pageCache.set(key, v);
  while (pageCache.size > 6) pageCache.delete(pageCache.keys().next().value);
  return v;
}

// ページの一部（pt 単位の矩形）を倍率 k で描画
async function renderRegion(pdfId, pageNo, rect, k, canvas) {
  const doc = await getDoc(pdfId); if (!doc) return null;
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale: k });
  canvas = canvas || document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(rect.w * k)); canvas.height = Math.max(1, Math.round(rect.h * k));
  const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  const task = page.render({ canvasContext: ctx, viewport: vp, transform: [1, 0, 0, 1, -rect.x * k, -rect.y * k] });
  return { canvas, task };
}

async function addPdfFiles(files) {
  for (const f of files) {
    const buf = await f.arrayBuffer();
    let doc;
    try { doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise; }
    catch { toast(f.name + ' を開けませんでした'); continue; }
    let p = project.pdfs.find(x => x.name === f.name && !pdfData.has(x.id));   // JSON(PDFなし)から読み込んだ階に再接続
    if (!p) { p = { id: uid(), name: f.name, pages: doc.numPages }; project.pdfs.push(p); }
    else p.pages = doc.numPages;
    pdfData.set(p.id, buf); docs.set(p.id, doc);
    await idbPut('pdfs', p.id, buf);
    if (!sel.floorId) openPage(p.id, 1);
  }
  save(); renderSide(); rebuild3d();
}

// ---------- 座標変換 ----------
// 画像座標(pt, y下向き) → 実座標(mm, Y上向き)。2点の対応から相似変換（複素数 a で拡大・回転）
function floorXf(f) {
  const r = f.ref;
  if (r && r.p1 && r.p2) {
    const u1 = { x: r.p1.x, y: -r.p1.y }, u2 = { x: r.p2.x, y: -r.p2.y };
    const du = { x: u2.x - u1.x, y: u2.y - u1.y }, dw = { x: r.w2.x - r.w1.x, y: r.w2.y - r.w1.y };
    const d = du.x * du.x + du.y * du.y;
    if (d > 0) {
      const a = { x: (dw.x * du.x + dw.y * du.y) / d, y: (dw.y * du.x - dw.x * du.y) / d };
      return { a, u1, w1: r.w1, ok: true };
    }
  }
  const c = f.crop;
  return { a: { x: DEFAULT_SCALE * PT_MM, y: 0 }, u1: { x: c.x + c.w / 2, y: -(c.y + c.h / 2) }, w1: { x: 0, y: 0 }, ok: false };
}
function toWorld(xf, p) {
  const ux = p.x - xf.u1.x, uy = -p.y - xf.u1.y;
  return { x: xf.a.x * ux - xf.a.y * uy + xf.w1.x, y: xf.a.y * ux + xf.a.x * uy + xf.w1.y };
}
function toPage(xf, w) {
  const dx = w.x - xf.w1.x, dy = w.y - xf.w1.y, d = xf.a.x * xf.a.x + xf.a.y * xf.a.y;
  const ux = (dx * xf.a.x + dy * xf.a.y) / d, uy = (dy * xf.a.x - dx * xf.a.y) / d;
  return { x: ux + xf.u1.x, y: -(uy + xf.u1.y) };
}
const xfScale = xf => Math.hypot(xf.a.x, xf.a.y) / PT_MM;   // 縮尺 1:N の N

// ---------- シャフト ----------
const polyArea = poly => Math.abs(poly.reduce((s, p, i) => { const q = poly[(i + 1) % poly.length]; return s + p.x * q.y - q.x * p.y; }, 0)) / 2 / 1e6;   // m²
const polyCenter = poly => ({ x: poly.reduce((s, p) => s + p.x, 0) / poly.length, y: poly.reduce((s, p) => s + p.y, 0) / poly.length });
function rectOf(poly) {   // 軸に沿った矩形なら {x,y,w,h}
  if (poly.length !== 4) return null;
  for (let i = 0; i < 4; i++) { const p = poly[i], q = poly[(i + 1) % 4]; if (Math.abs(p.x - q.x) > 0.5 && Math.abs(p.y - q.y) > 0.5) return null; }
  const xs = poly.map(p => p.x), ys = poly.map(p => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}
function inPoly(pt, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < (b.x - a.x) * (pt.y - a.y) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}
const flOf = id => project.floors.find(f => f.id === id)?.fl;
function shaftFloors(s) {   // 通る階（FL の高い順）
  const a = flOf(s.from), b = flOf(s.to);
  if (a == null && b == null) return [];
  const lo = Math.min(a ?? b, b ?? a), hi = Math.max(a ?? b, b ?? a);
  return floorsSorted().filter(f => f.fl >= lo && f.fl <= hi);
}
const inRange = (s, fid) => shaftFloors(s).some(f => f.id === fid);
const newData = () => ({ pipes: [], rack: '', panels: '', memo: '' });
function shaftVal(s, fid, key) {
  if (key === 'area') return polyArea(s.poly);
  const d = s.data?.[fid]; if (!d) return 0;
  if (key === 'rack') return Number(d.rack) || 0;
  if (key === 'panels') return Number(d.panels) || 0;
  return d.pipes.filter(r => key === 'all' || r.t === key).reduce((a, r) => a + (Number(r.n) || 0), 0);
}
const dispUnit = key => key === 'area' ? 'm²' : key === 'rack' ? 'mm' : key === 'panels' ? '面' : '本';
const dispColor = key => project.pipeTypes.find(t => t.id === key)?.color ?? '#7c3aed';
const groupsOf = () => [...new Set(project.shafts.map(s => s.group || ''))].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, 'ja'));
const kindOrder = k => Object.keys(KINDS).indexOf(k);
const shaftsSorted = () => [...project.shafts].sort((a, b) =>
  ((a.group || '') === '') - ((b.group || '') === '') || (a.group || '').localeCompare(b.group || '', 'ja') || kindOrder(a.kind) - kindOrder(b.kind) || a.name.localeCompare(b.name, 'ja', { numeric: true }));
const curShaft = () => project.shafts.find(s => s.id === sel.shaftId);

// ---------- 状態 ----------
const sel = { pdfId: null, page: 1, floorId: null, shaftId: null };
let mode = null;   // null | 'crop' | 'recrop' | 'ref1' | 'ref2' | 'shaft'
let refTmp = null;
let view = '2d';   // '2d' | '3d' | 'table'
let tab = 'plan';
let disp = '';     // '' | 配管種別id | 'all' | 'rack' | 'panels' | 'area'
const floorsSorted = () => [...project.floors].sort((a, b) => b.fl - a.fl);
const curFloor = () => project.floors.find(f => f.id === sel.floorId);

// ---------- サイドパネル ----------
function setTab(t) {
  tab = t;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  for (const k of ['plan', 'shaft', 'types']) $('tab-' + k).hidden = k !== t;
}
document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });

function renderSide() {
  renderPlanTab(); renderShaftTab(); renderTypesTab(); renderDispSel();
  $('groupList').innerHTML = groupsOf().filter(g => g).map(g => `<option value="${esc(g)}">`).join('');
}

function renderPlanTab() {
  $('pdfList').innerHTML = project.pdfs.length ? project.pdfs.map(p => `
    <div class="pdf-item">
      <div class="pdf-name">📄 ${esc(p.name)}${pdfData.has(p.id) ? '' : ' <span class="miss">（PDF未読込）</span>'}
        <button class="icon" data-delpdf="${p.id}" title="削除" style="margin-left:auto">🗑</button></div>
      <div class="pages">${Array.from({ length: p.pages }, (_, i) =>
        `<button data-pdf="${p.id}" data-page="${i + 1}" class="${!sel.floorId && sel.pdfId === p.id && sel.page === i + 1 ? 'on' : ''}">${i + 1}</button>`).join('')}</div>
    </div>`).join('') : '<div class="empty">「PDF追加」またはドロップで建築図を読み込みます</div>';

  $('floorList').innerHTML = project.floors.length ? floorsSorted().map(f => `
    <div class="floor-row ${f.id === sel.floorId ? 'sel' : ''}" data-floor="${f.id}">
      <button class="icon" data-vis="${f.id}" title="3Dで表示/非表示">${f.hidden ? '◌' : '●'}</button>
      <span class="nm">${esc(f.name)}</span><span class="fl">FL ${fmt(f.fl)}</span>
      <span class="badge ${f.ref ? 'ok' : 'ng'}">${f.ref ? '基点済' : '基点未'}</span>
    </div>`).join('') : '<div class="empty">PDF のページを開き「範囲を切り出して階を作成」で階を作ります</div>';

  const f = curFloor();
  const det = $('floorDetail');
  if (!f) { det.innerHTML = ''; det.style.display = 'none'; return; }
  det.style.display = '';
  const pdf = project.pdfs.find(p => p.id === f.pdfId);
  const xf = floorXf(f);
  det.innerHTML = `
    <h2><span>階の設定</span><button class="icon" id="btnDelFloor" title="この階を削除">🗑</button></h2>
    <div class="grid2">
      <label>階名</label><input type="text" id="fName" value="${esc(f.name)}">
      <label>FL (mm)</label><input type="number" id="fFl" value="${f.fl}" step="100">
      <label>図面</label><div style="font-size:12px;word-break:break-all">${esc(pdf?.name ?? '?')} / p.${f.page}</div>
    </div>
    <div class="btns">
      <button id="btnRecrop">✂ 範囲を変更</button>
      <button id="btnRef" class="${mode === 'ref1' || mode === 'ref2' ? 'on' : ''}">⌖ 基点を設定</button>
    </div>
    <div class="info">${f.ref
      ? `基点1 (${fmt(f.ref.w1.x)}, ${fmt(f.ref.w1.y)}) / 基点2 (${fmt(f.ref.w2.x)}, ${fmt(f.ref.w2.y)})<br>縮尺 約 1:${fmt(xfScale(xf))}　回転 ${fmt(Math.atan2(xf.a.y, xf.a.x) * 180 / Math.PI)}°`
      : '基点が未設定のため、3D では 1:100・範囲の中心を原点として仮に配置しています'}</div>`;
  $('fName').onchange = e => { f.name = e.target.value.trim() || f.name; save(); renderSide(); rebuild3d(); };
  $('fFl').onchange = e => { const v = Number(e.target.value); if (isFinite(v)) f.fl = v; save(); renderSide(); rebuild3d(); };
  $('btnRecrop').onclick = () => startRecrop(f);
  $('btnRef').onclick = () => { if (mode === 'ref1' || mode === 'ref2') setMode(null); else { if (view !== '2d') setView('2d'); refTmp = {}; setMode('ref1'); } };
  $('btnDelFloor').onclick = () => {
    if (!confirm(`「${f.name}」を削除しますか？`)) return;
    for (const s of project.shafts) {   // 範囲の端の階を消したときは残りの階で範囲を張り直す
      const rest = shaftFloors(s).filter(g => g !== f);
      s.from = rest.at(-1)?.id ?? null; s.to = rest[0]?.id ?? null;
      if (s.data) delete s.data[f.id];
    }
    project.floors = project.floors.filter(x => x !== f); disposeFloor3d(f.id);
    sel.floorId = null; sel.pdfId = f.pdfId; sel.page = f.page; setMode(null);
    save(); renderSide(); rebuild3d(); openPage(f.pdfId, f.page);
  };
}

$('pdfList').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.delpdf) {
    const p = project.pdfs.find(x => x.id === b.dataset.delpdf);
    const used = project.floors.filter(f => f.pdfId === p.id);
    if (!confirm(`「${p.name}」を削除しますか？${used.length ? `\nこの PDF を使う ${used.length} 階も削除されます` : ''}`)) return;
    used.forEach(f => disposeFloor3d(f.id));
    project.floors = project.floors.filter(f => f.pdfId !== p.id);
    project.pdfs = project.pdfs.filter(x => x !== p);
    pdfData.delete(p.id); docs.delete(p.id); idbDel('pdfs', p.id);
    if (sel.pdfId === p.id) { sel.pdfId = null; sel.floorId = null; }
    if (curFloor() == null) sel.floorId = null;
    save(); renderSide(); rebuild3d(); draw();
  } else if (b.dataset.pdf) openPage(b.dataset.pdf, Number(b.dataset.page));
});
$('floorList').addEventListener('click', e => {
  const v = e.target.closest('[data-vis]');
  if (v) { const f = project.floors.find(x => x.id === v.dataset.vis); f.hidden = !f.hidden; save(); renderSide(); rebuild3d(); return; }
  const r = e.target.closest('[data-floor]'); if (r) openFloor(r.dataset.floor);
});

// シャフトタブ
const kindBadge = k => `<span class="kind" style="background:${KINDS[k] ?? KINDS['その他']}">${esc(k)}</span>`;
const rangeText = s => { const fs = shaftFloors(s); return fs.length ? (fs.length === 1 ? fs[0].name : `${fs.at(-1).name}〜${fs[0].name}`) : '階なし'; };
const floorOpts = selId => floorsSorted().map(f => `<option value="${f.id}" ${f.id === selId ? 'selected' : ''}>${esc(f.name)}</option>`).join('');

function renderShaftTab() {
  $('shaftFloorSel').innerHTML = project.floors.length ? floorOpts(sel.floorId) + (sel.floorId ? '' : '<option value="" selected>（未選択）</option>') : '<option value="">階がありません</option>';
  $('btnNewShaft').classList.toggle('on', mode === 'shaft');
  $('btnNewShaft').disabled = !curFloor();
  let html = '', g0 = null;
  for (const s of shaftsSorted()) {
    const g = s.group || '';
    if (g !== g0) { html += `<div class="grp">${g ? esc(g) : '（エリア未設定）'}</div>`; g0 = g; }
    html += `<div class="shaft-row ${s.id === sel.shaftId ? 'sel' : ''}" data-shaft="${s.id}">${kindBadge(s.kind)}<span class="nm">${esc(s.name)}</span>
      <span class="sub">${esc(rangeText(s))}・${fmt(polyArea(s.poly), 2)}m²</span></div>`;
  }
  $('shaftList').innerHTML = html || '<div class="empty">階を開いて「▭ シャフト作成」で平面図上に範囲を囲みます</div>';
  renderShaftDetail();
}
$('shaftFloorSel').onchange = e => e.target.value && openFloor(e.target.value);
$('btnNewShaft').onclick = () => { if (view !== '2d') setView('2d'); setMode(mode === 'shaft' ? null : 'shaft'); };
$('shaftList').addEventListener('click', e => { const r = e.target.closest('[data-shaft]'); if (r) selectShaft(r.dataset.shaft, true); });

function selectShaft(id, focus) {
  sel.shaftId = id;
  const s = curShaft();
  if (s && focus && sel.floorId && !inRange(s, sel.floorId)) { const f = shaftFloors(s)[0]; if (f) { openFloor(f.id); return; } }
  if (s) setTab('shaft');
  renderSide(); updateToolbar(); draw(); rebuildShafts3d();
}

function renderShaftDetail() {
  const det = $('shaftDetail'), s = curShaft();
  if (!s) { det.style.display = 'none'; det.innerHTML = ''; return; }
  det.style.display = '';
  const r = rectOf(s.poly), f = curFloor(), on = f && inRange(s, f.id);
  const d = on ? (s.data?.[f.id] ?? newData()) : null;
  const typeOpts = t => project.pipeTypes.map(x => `<option value="${x.id}" ${x.id === t ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  det.innerHTML = `
    <h2><span>シャフトの設定</span><button class="icon" id="sDel" title="このシャフトを削除">🗑</button></h2>
    <div class="grid2">
      <label>名前</label><input type="text" id="sName" value="${esc(s.name)}">
      <label>種別</label><select id="sKind">${Object.keys(KINDS).map(k => `<option ${k === s.kind ? 'selected' : ''}>${k}</option>`).join('')}</select>
      <label>エリア</label><input type="text" id="sGroup" list="groupList" value="${esc(s.group)}" placeholder="例: Aコア">
      <label>最下階</label><select id="sFrom">${floorOpts(s.from)}</select>
      <label>最上階</label><select id="sTo">${floorOpts(s.to)}</select>
      ${r ? `<label>W × D (mm)</label><div style="display:flex;gap:4px;align-items:center"><input type="number" id="sW" value="${Math.round(r.w)}" step="50">×<input type="number" id="sD" value="${Math.round(r.h)}" step="50"></div>` : ''}
      <label>面積</label><div>${fmt(polyArea(s.poly), 3)} m²<span style="color:var(--sub);font-size:11px">（${s.poly.length}頂点）</span></div>
    </div>
    <div class="info">平面図上で頂点をドラッグして変形、辺をダブルクリックで頂点を追加、頂点を右クリックで削除、内側をドラッグで移動</div>
    <h3 class="sub">${f ? `${esc(f.name)} の内容` : '階を選んでください'}</h3>
    ${!f ? '' : !on ? '<div class="empty">この階はシャフトの範囲外です</div>' : `
    <table class="pipes"><tr><th style="width:38%">配管種別</th><th>呼び径</th><th style="width:22%">本数</th><th></th></tr>
      ${d.pipes.map((p, i) => `<tr><td><select data-k="t" data-i="${i}">${typeOpts(p.t)}</select></td>
        <td><input type="text" data-k="size" data-i="${i}" value="${esc(p.size)}" placeholder="50A"></td>
        <td><input type="number" data-k="n" data-i="${i}" value="${esc(p.n)}" min="0"></td>
        <td><button class="icon" data-delrow="${i}" title="行を削除">✕</button></td></tr>`).join('')}
    </table>
    <div class="btns" style="margin-top:4px"><button id="sAddRow">＋ 配管を追加</button></div>
    <div class="grid2" style="margin-top:8px">
      <label>ラック幅 (mm)</label><input type="number" data-k="rack" value="${esc(d.rack)}" step="50">
      <label>盤面数</label><input type="number" data-k="panels" value="${esc(d.panels)}" min="0">
      <label>メモ</label><input type="text" data-k="memo" value="${esc(d.memo)}">
    </div>
    <div class="btns"><button id="sCopyUp">⬇ 上の階からコピー</button><button id="sApplyAll">この内容を全階へ</button></div>`}`;

  const done = (all = true) => { save(); if (all) renderSide(); draw(); rebuildShafts3d(); if (view === 'table') renderTable(); };
  $('sName').onchange = e => { s.name = e.target.value.trim() || s.name; done(); };
  $('sKind').onchange = e => { s.kind = e.target.value; done(); };
  $('sGroup').onchange = e => { s.group = e.target.value.trim(); done(); };
  $('sFrom').onchange = e => { s.from = e.target.value; done(); };
  $('sTo').onchange = e => { s.to = e.target.value; done(); };
  if (r) {
    $('sW').onchange = $('sD').onchange = () => {
      const w = Number($('sW').value), h = Number($('sD').value); if (!(w > 0 && h > 0)) return;
      s.poly = [{ x: r.x, y: r.y }, { x: r.x + w, y: r.y }, { x: r.x + w, y: r.y + h }, { x: r.x, y: r.y + h }]; done();
    };
  }
  $('sDel').onclick = () => {
    if (!confirm(`「${s.name}」を削除しますか？`)) return;
    project.shafts = project.shafts.filter(x => x !== s); sel.shaftId = null; done(); updateToolbar();
  };
  if (!on) return;
  const ensure = () => { s.data ??= {}; return s.data[f.id] ??= d; };
  det.querySelectorAll('[data-k]').forEach(el => el.onchange = () => {
    const dd = ensure(), k = el.dataset.k, i = el.dataset.i;
    const v = el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value;
    if (i != null) dd.pipes[i][k] = v; else dd[k] = v;
    done(false);
  });
  det.querySelectorAll('[data-delrow]').forEach(b => b.onclick = () => { ensure().pipes.splice(Number(b.dataset.delrow), 1); done(); });
  $('sAddRow').onclick = () => {
    const dd = ensure(), used = new Set(dd.pipes.map(p => p.t));
    dd.pipes.push({ t: (project.pipeTypes.find(t => !used.has(t.id)) ?? project.pipeTypes[0])?.id, size: '', n: 1 }); done();
  };
  $('sCopyUp').onclick = () => {
    const fs = shaftFloors(s), i = fs.findIndex(x => x.id === f.id), up = fs[i - 1];
    if (!up) { toast('上の階がありません（このシャフトの最上階です）'); return; }
    s.data ??= {}; s.data[f.id] = clone(s.data[up.id] ?? newData()); done(); toast(`${up.name} の内容をコピーしました`);
  };
  $('sApplyAll').onclick = () => {
    const fs = shaftFloors(s);
    if (!confirm(`${f.name} の内容を ${s.name} の全階（${fs.length} 階）に上書きしますか？`)) return;
    s.data ??= {}; const src = ensure(); for (const x of fs) s.data[x.id] = clone(src); done();
  };
}

// 配管種別タブ
function renderTypesTab() {
  $('typeList').innerHTML = project.pipeTypes.map((t, i) => `
    <div class="type-row"><input type="color" data-tc="${i}" value="${t.color}"><input type="text" data-tn="${i}" value="${esc(t.name)}">
      <button class="icon" data-tu="${i}" title="上へ" ${i ? '' : 'disabled'}>↑</button>
      <button class="icon" data-td="${i}" title="下へ" ${i < project.pipeTypes.length - 1 ? '' : 'disabled'}>↓</button>
      <button class="icon" data-tx="${i}" title="削除">🗑</button></div>`).join('');
}
$('typeList').addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.tc) project.pipeTypes[t.dataset.tc].color = t.value;
  else if (t.dataset.tn) project.pipeTypes[t.dataset.tn].name = t.value.trim() || project.pipeTypes[t.dataset.tn].name;
  save(); renderSide(); draw(); rebuildShafts3d(); if (view === 'table') renderTable();
});
$('typeList').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const L = project.pipeTypes;
  if (b.dataset.tu) { const i = +b.dataset.tu; [L[i - 1], L[i]] = [L[i], L[i - 1]]; }
  else if (b.dataset.td) { const i = +b.dataset.td; [L[i + 1], L[i]] = [L[i], L[i + 1]]; }
  else if (b.dataset.tx) {
    const t = L[+b.dataset.tx];
    const used = project.shafts.reduce((a, s) => a + Object.values(s.data ?? {}).reduce((b2, d) => b2 + d.pipes.filter(p => p.t === t.id).length, 0), 0);
    if (!confirm(`「${t.name}」を削除しますか？${used ? `\n入力済みの ${used} 行も削除されます` : ''}`)) return;
    for (const s of project.shafts) for (const d of Object.values(s.data ?? {})) d.pipes = d.pipes.filter(p => p.t !== t.id);
    L.splice(+b.dataset.tx, 1);
    if (disp === t.id) disp = '';
  } else return;
  save(); renderSide(); draw(); rebuildShafts3d(); if (view === 'table') renderTable();
});
$('btnAddType').onclick = () => {
  project.pipeTypes.push({ id: uid(), name: '新しい種別', color: '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0') });
  save(); renderSide();
  const inp = $('typeList').querySelector(`[data-tn="${project.pipeTypes.length - 1}"]`); inp?.focus(); inp?.select();
};

// 表示切替（2D・3D・表で共通）
function renderDispSel() {
  const o = (v, t) => `<option value="${v}" ${v === disp ? 'selected' : ''}>${t}</option>`;
  $('dispSel').innerHTML = (view === 'table' ? '' : o('', '（なし）')) +
    `<optgroup label="配管本数">${project.pipeTypes.map(t => o(t.id, esc(t.name))).join('')}${o('all', '配管の合計')}</optgroup>` +
    `<optgroup label="その他">${o('rack', 'ラック幅')}${o('panels', '盤面数')}${o('area', '面積')}</optgroup>`;
}
$('dispSel').onchange = e => { disp = e.target.value; draw(); rebuildShafts3d(); if (view === 'table') renderTable(); };

// ---------- 2D ビュー ----------
const cv = $('cv2d'), ctx = cv.getContext('2d');
const vw = { s: 1, ox: 0, oy: 0 };       // 画面px = pt * s + o
let img = null;                          // 表示中ページの画像
let patch = null, patchTask = null, patchTm = null;
let mouse = null;

async function openPage(pdfId, pageNo) {
  sel.pdfId = pdfId; sel.page = pageNo; sel.floorId = null; setMode(null);
  if (view !== '2d') setView('2d');
  renderSide();
  img = await getPageImage(pdfId, pageNo); patch = null;
  if (img) fitRect({ x: 0, y: 0, w: img.w, h: img.h });
  updateToolbar(); draw();
}
async function openFloor(id) {
  const f = project.floors.find(x => x.id === id); if (!f) return;
  const same = sel.floorId === id;
  sel.floorId = id; sel.pdfId = f.pdfId; sel.page = f.page;
  if (mode && mode !== 'shaft') setMode(null);
  renderSide(); highlight3d();
  if (view !== '2d') return;
  img = await getPageImage(f.pdfId, f.page); patch = null;
  if (!same) fitRect(f.crop);
  updateToolbar(); draw();
}
function fitRect(r) {
  const W = cv.clientWidth, H = cv.clientHeight, m = 40;
  vw.s = Math.min((W - m * 2) / r.w, (H - m * 2) / r.h);
  vw.ox = (W - r.w * vw.s) / 2 - r.x * vw.s; vw.oy = (H - r.h * vw.s) / 2 - r.y * vw.s;
  schedulePatch();
}
const toPt = (sx, sy) => ({ x: (sx - vw.ox) / vw.s, y: (sy - vw.oy) / vw.s });
const toSc = p => ({ x: p.x * vw.s + vw.ox, y: p.y * vw.s + vw.oy });

function resize() {
  const dpr = devicePixelRatio || 1;
  cv.width = cv.clientWidth * dpr; cv.height = cv.clientHeight * dpr;
  draw(); if (view === '3d') resize3d();
}
new ResizeObserver(resize).observe($('stage'));

// 拡大したときは表示範囲だけ高解像度で描き直す
function schedulePatch() {
  clearTimeout(patchTm);
  patchTm = setTimeout(async () => {
    if (!img || view !== '2d') return;
    const k = vw.s * (devicePixelRatio || 1);
    if (k <= img.R * 1.15) { patch = null; draw(); return; }
    const a = toPt(0, 0), b = toPt(cv.clientWidth, cv.clientHeight);
    const rect = { x: Math.max(0, a.x), y: Math.max(0, a.y) };
    rect.w = Math.min(img.w, b.x) - rect.x; rect.h = Math.min(img.h, b.y) - rect.y;
    if (rect.w <= 0 || rect.h <= 0) return;
    patchTask?.cancel();
    const key = sel.pdfId + ':' + sel.page;
    const r = await renderRegion(sel.pdfId, sel.page, rect, k);
    if (!r) return;
    patchTask = r.task;
    try { await r.task.promise; } catch { return; }
    if (key !== sel.pdfId + ':' + sel.page) return;
    patch = { canvas: r.canvas, rect, key }; draw();
  }, 200);
}

// 現在の階でのシャフトの画面座標
const shaftScreen = (s, f) => { const xf = floorXf(f); return s.poly.map(w => toSc(toPage(xf, w))); };
function dispMax() {
  let m = 0;
  for (const s of project.shafts) for (const f of shaftFloors(s)) m = Math.max(m, shaftVal(s, f.id, disp));
  return m || 1;
}
function hexA(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; }

function draw() {
  const dpr = devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
  if (!img) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingQuality = 'high';
  const pw = img.w * vw.s, ph = img.h * vw.s;
  ctx.drawImage(img.canvas, vw.ox, vw.oy, pw, ph);
  if (patch && patch.key === sel.pdfId + ':' + sel.page) {
    const p = toSc(patch.rect); ctx.drawImage(patch.canvas, p.x, p.y, patch.rect.w * vw.s, patch.rect.h * vw.s);
  }
  ctx.strokeStyle = '#888'; ctx.lineWidth = 1; ctx.strokeRect(vw.ox, vw.oy, pw, ph);

  const f = curFloor();
  if (f && mode !== 'recrop') {
    // 範囲外を暗く
    const c = toSc(f.crop), cw = f.crop.w * vw.s, ch = f.crop.h * vw.s;
    ctx.fillStyle = 'rgba(0,0,0,.35)';
    ctx.beginPath(); ctx.rect(0, 0, cv.clientWidth, cv.clientHeight); ctx.rect(c.x, c.y, cw, ch); ctx.fill('evenodd');
    ctx.strokeStyle = '#1a73e8'; ctx.lineWidth = 2; ctx.strokeRect(c.x, c.y, cw, ch);
    if (mode !== 'ref1' && mode !== 'ref2') drawShafts(f);
    const r = mode === 'ref1' || mode === 'ref2' ? refTmp : f.ref;
    if (mode === 'ref1' || mode === 'ref2' || !project.shafts.length) {
      if (r?.p1) drawMark(r.p1, '1');
      if (r?.p2) drawMark(r.p2, '2');
      if (r?.p1 && r?.p2) {
        const a = toSc(r.p1), b = toSc(r.p2);
        ctx.setLineDash([6, 4]); ctx.strokeStyle = '#e8590c'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); ctx.setLineDash([]);
      }
    }
  } else {
    // ページ上の既存の階
    for (const g of project.floors) {
      if (g.pdfId !== sel.pdfId || g.page !== sel.page) continue;
      if (mode === 'recrop' && g.id === sel.floorId) continue;
      const c = toSc(g.crop);
      ctx.fillStyle = 'rgba(26,115,232,.08)'; ctx.fillRect(c.x, c.y, g.crop.w * vw.s, g.crop.h * vw.s);
      ctx.strokeStyle = '#1a73e8'; ctx.lineWidth = 1.5; ctx.strokeRect(c.x, c.y, g.crop.w * vw.s, g.crop.h * vw.s);
      label(g.name, c.x + 4, c.y + 4);
    }
  }
  if (drag?.type === 'rect') {
    const r = normRect(drag.a, drag.b), c = toSc(r);
    ctx.fillStyle = 'rgba(232,89,12,.1)'; ctx.fillRect(c.x, c.y, r.w * vw.s, r.h * vw.s);
    ctx.strokeStyle = '#e8590c'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
    ctx.strokeRect(c.x, c.y, r.w * vw.s, r.h * vw.s); ctx.setLineDash([]);
  }
  if ((mode === 'ref1' || mode === 'ref2') && mouse) {
    ctx.strokeStyle = 'rgba(232,89,12,.7)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, mouse.y + .5); ctx.lineTo(cv.clientWidth, mouse.y + .5);
    ctx.moveTo(mouse.x + .5, 0); ctx.lineTo(mouse.x + .5, cv.clientHeight); ctx.stroke();
    drawLoupe();
  }
}

function drawShafts(f) {
  const max = disp ? dispMax() : 1;
  const xf = floorXf(f);
  for (const s of shaftsSorted()) {
    const pts = shaftScreen(s, f), on = inRange(s, f.id), isSel = s.id === sel.shaftId;
    const col = KINDS[s.kind] ?? KINDS['その他'];
    ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.closePath();
    let txt = s.name;
    if (on) {
      if (disp) {
        const v = shaftVal(s, f.id, disp);
        ctx.fillStyle = hexA(disp === 'rack' || disp === 'panels' || disp === 'area' ? col : dispColor(disp), v ? 0.2 + 0.6 * v / max : 0.06);
        if (v) txt += ` ${fmt(v, disp === 'area' ? 2 : 1)}${dispUnit(disp)}`;
      } else ctx.fillStyle = hexA(col, 0.28);
      ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.setLineDash([]);
    } else { ctx.strokeStyle = hexA(col, 0.7); ctx.lineWidth = 1; ctx.setLineDash([4, 3]); }
    if (isSel) { ctx.strokeStyle = '#e8590c'; ctx.lineWidth = 2.5; }
    ctx.stroke(); ctx.setLineDash([]);
    const c = toSc(toPage(xf, polyCenter(s.poly)));
    ctx.font = '600 12px sans-serif';
    const tw = ctx.measureText(txt).width + 8;
    ctx.fillStyle = on ? col : hexA(col, 0.6); ctx.fillRect(c.x - tw / 2, c.y - 9, tw, 18);
    ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.fillText(txt, c.x, c.y); ctx.textAlign = 'left';
    if (isSel) {
      // 辺の長さと頂点
      ctx.font = '11px sans-serif'; ctx.textAlign = 'center';
      pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length], L = Math.hypot(s.poly[(i + 1) % pts.length].x - s.poly[i].x, s.poly[(i + 1) % pts.length].y - s.poly[i].y);
        if (Math.hypot(q.x - p.x, q.y - p.y) < 40) return;
        const t = fmt(L, 0), w = ctx.measureText(t).width + 6, mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
        ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fillRect(mx - w / 2, my - 8, w, 16);
        ctx.fillStyle = '#c2410c'; ctx.fillText(t, mx, my);
      });
      ctx.textAlign = 'left';
      for (const p of pts) { ctx.fillStyle = '#fff'; ctx.strokeStyle = '#e8590c'; ctx.lineWidth = 2; ctx.fillRect(p.x - 4, p.y - 4, 8, 8); ctx.strokeRect(p.x - 4, p.y - 4, 8, 8); }
    }
  }
}
function drawMark(p, t) {
  const s = toSc(p);
  ctx.strokeStyle = '#e8590c'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(s.x, s.y, 9, 0, Math.PI * 2);
  ctx.moveTo(s.x - 14, s.y); ctx.lineTo(s.x + 14, s.y); ctx.moveTo(s.x, s.y - 14); ctx.lineTo(s.x, s.y + 14); ctx.stroke();
  label(t, s.x + 10, s.y - 24, '#e8590c');
}
function label(t, x, y, bg = '#1a73e8') {
  ctx.font = '600 12px sans-serif';
  const w = ctx.measureText(t).width + 10;
  ctx.fillStyle = bg; ctx.fillRect(x, y, w, 18);
  ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(t, x + 5, y + 9);
}
// 基点指定中はカーソル付近を拡大表示
function drawLoupe() {
  const src = patch && patch.key === sel.pdfId + ':' + sel.page ? patch : null;
  const p = toPt(mouse.x, mouse.y), z = 4, size = 140, half = size / 2 / (vw.s * z);
  let x = mouse.x + 24, y = mouse.y + 24;
  if (x + size > cv.clientWidth) x = mouse.x - 24 - size;
  if (y + size > cv.clientHeight) y = mouse.y - 24 - size;
  ctx.save();
  ctx.beginPath(); ctx.rect(x, y, size, size); ctx.fillStyle = '#fff'; ctx.fill(); ctx.clip();
  if (src) {
    const k = src.canvas.width / src.rect.w;
    ctx.drawImage(src.canvas, (p.x - half - src.rect.x) * k, (p.y - half - src.rect.y) * k, half * 2 * k, half * 2 * k, x, y, size, size);
  } else {
    ctx.drawImage(img.canvas, (p.x - half) * img.R, (p.y - half) * img.R, half * 2 * img.R, half * 2 * img.R, x, y, size, size);
  }
  ctx.strokeStyle = '#e8590c'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(x, y + size / 2); ctx.lineTo(x + size, y + size / 2); ctx.moveTo(x + size / 2, y); ctx.lineTo(x + size / 2, y + size); ctx.stroke();
  ctx.restore();
  ctx.strokeStyle = '#555'; ctx.strokeRect(x, y, size, size);
}
const normRect = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
const clampRect = r => {
  const x = Math.max(0, r.x), y = Math.max(0, r.y);
  return { x, y, w: Math.min(img.w, r.x + r.w) - x, h: Math.min(img.h, r.y + r.h) - y };
};

// 頂点のスナップ: 同じシャフトの他の頂点の X / Y にそろえる（Shift で無効）
function snapVertex(s, i, w, f, free) {
  if (free) return { x: Math.round(w.x), y: Math.round(w.y) };
  const xf = floorXf(f), tol = 8 / (vw.s / Math.hypot(xf.a.x, xf.a.y));
  let bx = null, by = null, dx = tol, dy = tol;
  s.poly.forEach((p, j) => {
    if (j === i) return;
    if (Math.abs(p.x - w.x) < dx) { dx = Math.abs(p.x - w.x); bx = p.x; }
    if (Math.abs(p.y - w.y) < dy) { dy = Math.abs(p.y - w.y); by = p.y; }
  });
  return { x: bx ?? rnd(w.x), y: by ?? rnd(w.y) };
}
function hitVertex(s, f, sx, sy) {
  const pts = shaftScreen(s, f);
  return pts.findIndex(p => Math.abs(p.x - sx) <= 7 && Math.abs(p.y - sy) <= 7);
}
function hitShaft(f, sx, sy) {
  const list = shaftsSorted().reverse();
  const inside = list.filter(s => inPoly({ x: sx, y: sy }, shaftScreen(s, f)));
  return inside.find(s => inRange(s, f.id)) ?? inside[0];
}

// マウス操作: 左ドラッグ=移動（範囲指定中は矩形）、ホイール=拡大縮小
let drag = null, space = false;
cv.addEventListener('pointerdown', e => {
  if (!img) return;
  cv.setPointerCapture(e.pointerId);
  const p = toPt(e.offsetX, e.offsetY), f = curFloor(), s = curShaft();
  if ((mode === 'crop' || mode === 'recrop' || mode === 'shaft') && e.button === 0 && !space) { drag = { type: 'rect', a: p, b: p }; return; }
  if (!mode && f && s && e.button === 0 && !space) {
    const i = hitVertex(s, f, e.offsetX, e.offsetY);
    if (i >= 0) { drag = { type: 'vertex', s, i }; return; }
    if (inPoly({ x: e.offsetX, y: e.offsetY }, shaftScreen(s, f))) {
      drag = { type: 'move', s, w0: toWorld(floorXf(f), p), orig: clone(s.poly), moved: false, x: e.offsetX, y: e.offsetY }; return;
    }
  }
  drag = { type: 'pan', x: e.offsetX, y: e.offsetY, moved: false, btn: e.button };
});
cv.addEventListener('pointermove', e => {
  mouse = { x: e.offsetX, y: e.offsetY };
  const f = curFloor();
  if (drag?.type === 'rect') drag.b = toPt(e.offsetX, e.offsetY);
  else if (drag?.type === 'vertex') {
    drag.s.poly[drag.i] = snapVertex(drag.s, drag.i, toWorld(floorXf(f), toPt(e.offsetX, e.offsetY)), f, e.shiftKey); drag.changed = true;
  } else if (drag?.type === 'move') {
    if (Math.abs(e.offsetX - drag.x) + Math.abs(e.offsetY - drag.y) > 3) drag.moved = true;
    if (drag.moved) {
      const w = toWorld(floorXf(f), toPt(e.offsetX, e.offsetY)), dx = rnd(w.x - drag.w0.x, e.shiftKey), dy = rnd(w.y - drag.w0.y, e.shiftKey);
      drag.s.poly = drag.orig.map(p => ({ x: p.x + dx, y: p.y + dy }));
    }
  } else if (drag?.type === 'pan') {
    const dx = e.offsetX - drag.x, dy = e.offsetY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.moved) { vw.ox += dx; vw.oy += dy; drag.x = e.offsetX; drag.y = e.offsetY; schedulePatch(); }
  } else if (!mode && f && curShaft()) {
    cv.style.cursor = hitVertex(curShaft(), f, e.offsetX, e.offsetY) >= 0 ? 'move' : inPoly({ x: e.offsetX, y: e.offsetY }, shaftScreen(curShaft(), f)) ? 'move' : 'grab';
  }
  draw();
});
cv.addEventListener('pointerup', e => {
  const d = drag; drag = null;
  if (!d) return;
  const f = curFloor();
  if (d.type === 'rect') {
    const r = clampRect(normRect(d.a, d.b));
    if (r.w * vw.s < 8 || r.h * vw.s < 8) { draw(); return; }
    if (mode === 'crop') createFloorDialog(r);
    else if (mode === 'recrop') { f.crop = r; setMode(null); save(); fitRect(r); renderSide(); rebuild3d(); }
    else if (mode === 'shaft') createShaftDialog(f, r);
    draw(); return;
  }
  if (d.type === 'vertex' || (d.type === 'move' && d.moved)) { save(); renderSide(); rebuildShafts3d(); draw(); return; }
  if (d.type === 'move') { draw(); return; }   // 選択中シャフトのクリック
  if (!d.moved && d.btn === 0 && (mode === 'ref1' || mode === 'ref2')) {
    const p = toPt(e.offsetX, e.offsetY);
    if (mode === 'ref1') { refTmp = { p1: p }; setMode('ref2'); }
    else { refTmp.p2 = p; draw(); refDialog(); }
  } else if (!d.moved && d.btn === 0 && !mode && f) {
    const s = hitShaft(f, e.offsetX, e.offsetY);
    const keep = curShaft() && nearEdge(curShaft(), f, e.offsetX, e.offsetY);   // 辺のダブルクリックで選択が外れないように
    if (!keep && (s?.id ?? null) !== sel.shaftId) selectShaft(s?.id ?? null);
  }
  draw();
});
function nearEdge(s, f, sx, sy) {
  const pts = shaftScreen(s, f); let best = null;
  pts.forEach((p, i) => {
    const q = pts[(i + 1) % pts.length], vx = q.x - p.x, vy = q.y - p.y, L2 = vx * vx + vy * vy;
    if (!L2) return;
    const t = Math.max(0, Math.min(1, ((sx - p.x) * vx + (sy - p.y) * vy) / L2));
    const dist = Math.hypot(p.x + vx * t - sx, p.y + vy * t - sy);
    if (dist < 8 && t > 0.02 && t < 0.98 && (!best || dist < best.dist)) best = { i, t, dist };
  });
  return best;
}
cv.addEventListener('dblclick', e => {   // 辺をダブルクリックで頂点を追加
  const f = curFloor(), s = curShaft(); if (mode || !f || !s) return;
  const best = nearEdge(s, f, e.offsetX, e.offsetY);
  if (!best) return;
  const a = s.poly[best.i], b = s.poly[(best.i + 1) % s.poly.length];
  s.poly.splice(best.i + 1, 0, { x: rnd(a.x + (b.x - a.x) * best.t), y: rnd(a.y + (b.y - a.y) * best.t) });
  save(); renderSide(); rebuildShafts3d(); draw();
});
cv.addEventListener('contextmenu', e => {   // 頂点を右クリックで削除
  e.preventDefault();
  const f = curFloor(), s = curShaft(); if (mode || !f || !s) return;
  const i = hitVertex(s, f, e.offsetX, e.offsetY);
  if (i < 0) return;
  if (s.poly.length <= 3) { toast('頂点は3つ以上必要です'); return; }
  s.poly.splice(i, 1); save(); renderSide(); rebuildShafts3d(); draw();
});
cv.addEventListener('pointerleave', () => { mouse = null; draw(); });
cv.addEventListener('wheel', e => {
  e.preventDefault(); if (!img) return;
  const k = Math.exp(-e.deltaY * 0.0015), p = toPt(e.offsetX, e.offsetY);
  vw.s = Math.min(Math.max(vw.s * k, 0.02), 60);
  vw.ox = e.offsetX - p.x * vw.s; vw.oy = e.offsetY - p.y * vw.s;
  schedulePatch(); draw();
}, { passive: false });
addEventListener('keydown', e => {
  if (e.target.matches('input,select')) return;
  if (e.code === 'Space') { space = true; e.preventDefault(); }
  if (e.key === 'Escape') { if (mode) setMode(null); else if (sel.shaftId) selectShaft(null); }
});
addEventListener('keyup', e => { if (e.code === 'Space') space = false; });

function setMode(m) {
  mode = m;
  if (!m) refTmp = null;
  cv.style.cursor = m ? 'crosshair' : 'grab';
  updateToolbar(); renderSide(); draw();
}
function startRecrop(f) {
  if (view !== '2d') setView('2d');
  fitRect({ x: 0, y: 0, w: img?.w ?? f.crop.w, h: img?.h ?? f.crop.h });
  setMode('recrop');
}

function updateToolbar() {
  const tb = $('toolbar');
  if (view !== '2d') { tb.innerHTML = ''; return; }
  const hints = {
    crop: '階にする範囲をドラッグで囲んでください（Space+ドラッグで移動・Esc で終了）',
    recrop: '新しい範囲をドラッグで囲んでください（Esc で中止）',
    ref1: '基点1をクリック（通り芯の交点・建物の角など。ホイールで拡大）',
    ref2: '基点2をクリック（基点1から離れた点ほど精度が上がります）',
    shaft: 'シャフトの範囲をドラッグで囲んでください。作成後に頂点を追加して L 型などに変形できます（Esc で終了）',
  };
  let btns = '', hint = mode ? hints[mode] : (img ? '' : '左のリストから PDF のページか階を選んでください');
  if (img && !sel.floorId) btns = `
    <button id="tbCrop" class="${mode === 'crop' ? 'on' : ''}">✂ 範囲を切り出して階を作成</button>
    <button id="tbWhole">ページ全体で階を作成</button>`;
  if (img && sel.floorId) btns = `<button id="tbShaft" class="${mode === 'shaft' ? 'on' : ''}">▭ シャフト作成</button>`;
  if (img) btns += `<button id="tbFit">⤢ 全体</button>`;
  if (!mode && sel.floorId && curShaft()) hint = '頂点ドラッグ: 変形（10mm 単位・他の頂点の X/Y にそろう・Shift で自由）／辺をダブルクリック: 頂点を追加／頂点を右クリック: 削除／内側ドラッグ: 移動';
  tb.innerHTML = btns + `<span class="hint">${hint}</span>`;
  $('tbCrop') && ($('tbCrop').onclick = () => setMode(mode === 'crop' ? null : 'crop'));
  $('tbWhole') && ($('tbWhole').onclick = () => createFloorDialog({ x: 0, y: 0, w: img.w, h: img.h }));
  $('tbShaft') && ($('tbShaft').onclick = () => setMode(mode === 'shaft' ? null : 'shaft'));
  $('tbFit') && ($('tbFit').onclick = () => { const f = curFloor(); fitRect(f && mode !== 'recrop' ? f.crop : { x: 0, y: 0, w: img.w, h: img.h }); draw(); });
}

// ---------- ダイアログ ----------
function dialog(html, onOk, onInit) {
  const d = $('dlg');
  d.onclose = null;
  d.innerHTML = html + `<div class="row"><button id="dlgCancel">キャンセル</button><button id="dlgOk" class="primary">OK</button></div>`;
  $('dlgCancel').onclick = () => { d.close(); };
  $('dlgOk').onclick = () => { if (onOk() !== false) d.close(); };
  d.onkeydown = e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); $('dlgOk').click(); } };
  d.showModal(); onInit?.();
  d.querySelector('input')?.select();
}

function createFloorDialog(rect) {
  const top = project.floors.length ? Math.max(...project.floors.map(f => f.fl)) : null;
  const n = project.floors.length + 1;
  dialog(`<h3>階を作成</h3>
    <div class="grid2"><label>階名</label><input type="text" id="dName" value="${n}F">
    <label>FL (mm)</label><input type="number" id="dFl" value="${top == null ? 0 : top + 4000}" step="100"></div>
    <div class="note">FL は後から変更できます。続けて別の範囲を囲むと次の階を作成できます</div>`, () => {
    const f = { id: uid(), name: $('dName').value.trim() || `${n}F`, fl: Number($('dFl').value) || 0, pdfId: sel.pdfId, page: sel.page, crop: rect, ref: null };
    project.floors.push(f); save(); renderSide(); rebuild3d(); draw();
    toast(`${f.name} を作成しました`);
  });
}

function createShaftDialog(f, rect) {
  const xf = floorXf(f);
  const ws = [{ x: rect.x, y: rect.y }, { x: rect.x + rect.w, y: rect.y + rect.h }].map(p => toWorld(xf, p));
  const x0 = rnd(Math.min(ws[0].x, ws[1].x)), x1 = rnd(Math.max(ws[0].x, ws[1].x));
  const y0 = rnd(Math.min(ws[0].y, ws[1].y)), y1 = rnd(Math.max(ws[0].y, ws[1].y));
  const fs = floorsSorted(), last = project.shafts.at(-1);
  const kind = last?.kind ?? 'PS';
  const nextName = k => `${k}-${project.shafts.filter(s => s.kind === k).length + 1}`;
  dialog(`<h3>シャフトを作成</h3>
    <div class="grid2">
      <label>種別</label><select id="nKind">${Object.keys(KINDS).map(k => `<option ${k === kind ? 'selected' : ''}>${k}</option>`).join('')}</select>
      <label>名前</label><input type="text" id="nName" value="${nextName(kind)}">
      <label>エリア</label><input type="text" id="nGroup" list="groupList" value="${esc(last?.group ?? '')}" placeholder="例: Aコア">
      <label>最下階</label><select id="nFrom">${floorOpts(fs.at(-1).id)}</select>
      <label>最上階</label><select id="nTo">${floorOpts(fs[0].id)}</select>
    </div>
    <div class="note">寸法 ${fmt(x1 - x0, 0)} × ${fmt(y1 - y0, 0)} mm。範囲の階すべてに同じ形で入ります（後から変更可）</div>`, () => {
    const s = { id: uid(), name: $('nName').value.trim() || nextName($('nKind').value), kind: $('nKind').value, group: $('nGroup').value.trim(),
      poly: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }], from: $('nFrom').value, to: $('nTo').value, data: {} };
    project.shafts.push(s); save();
    setMode(null); selectShaft(s.id);
  }, () => {
    $('nKind').onchange = () => { $('nName').value = nextName($('nKind').value); };
  });
}

function refDialog() {
  const f = curFloor(), old = f.ref;
  const pdx = refTmp.p2.x - refTmp.p1.x, pdy = refTmp.p1.y - refTmp.p2.y;
  // 既定値: 基点1=(0,0)、基点2=画面上の向きに近い軸方向
  const guess = Math.abs(pdx) >= Math.abs(pdy) ? { x: Math.sign(pdx) * 7200, y: 0 } : { x: 0, y: Math.sign(pdy) * 7200 };
  const w1 = old?.w1 ?? { x: 0, y: 0 }, w2 = old?.w2 ?? guess;
  dialog(`<h3>基点の実座標 (mm)</h3>
    <div class="xy"><span></span><span class="h">X</span><span class="h">Y</span>
      <label>基点1</label><input type="number" id="rX1" value="${w1.x}"><input type="number" id="rY1" value="${w1.y}">
      <label>基点2</label><input type="number" id="rX2" value="${w2.x}"><input type="number" id="rY2" value="${w2.y}"></div>
    <div class="note" id="rInfo"></div>
    <div class="note">例: 通り芯 X1-Y1 を (0, 0)、X2-Y1（スパン 7200）を (7200, 0)。全階で同じ通り芯を同じ座標にすると上下の階が揃います</div>`,
  () => {
    const v = ['rX1', 'rY1', 'rX2', 'rY2'].map(id => Number($(id).value));
    if (v.some(x => !isFinite(x)) || (v[0] === v[2] && v[1] === v[3])) { toast('基点1と基点2は別の座標にしてください'); return false; }
    f.ref = { p1: refTmp.p1, p2: refTmp.p2, w1: { x: v[0], y: v[1] }, w2: { x: v[2], y: v[3] } };
    setMode(null); save(); renderSide(); rebuild3d(); draw();
  }, () => {
    const upd = () => {
      const v = ['rX1', 'rY1', 'rX2', 'rY2'].map(id => Number($(id).value));
      const xf = floorXf({ ref: { p1: refTmp.p1, p2: refTmp.p2, w1: { x: v[0], y: v[1] }, w2: { x: v[2], y: v[3] } }, crop: f.crop });
      $('rInfo').textContent = xf.ok ? `→ 縮尺 約 1:${fmt(xfScale(xf))}　回転 ${fmt(Math.atan2(xf.a.y, xf.a.x) * 180 / Math.PI)}°` : '';
    };
    $('dlg').querySelectorAll('input').forEach(i => i.oninput = upd); upd();
  });
  $('dlg').onclose = () => { if (mode === 'ref2' && refTmp?.p2) setMode(null); };
}

// ---------- 表ビュー（行=階、列=シャフト） ----------
function renderTable() {
  const el = $('vTable');
  const fs = floorsSorted(), ss = shaftsSorted();
  if (!fs.length || !ss.length) { el.innerHTML = '<div class="empty">階とシャフトを作成すると、ここに一覧表が出ます</div>'; return; }
  const key = disp, editable = key !== 'area' && key !== 'all';
  const groups = []; for (const s of ss) { const g = s.group || ''; if (groups.at(-1)?.g !== g) groups.push({ g, n: 0 }); groups.at(-1).n++; }
  const kinds = Object.keys(KINDS).filter(k => ss.some(s => s.kind === k));
  const dg = key === 'area' ? 2 : 1;
  let h = `<table><thead><tr><th rowspan="2">階</th>${groups.map(g => `<th colspan="${g.n}">${g.g ? esc(g.g) : '（エリア未設定）'}</th>`).join('')}
    <th colspan="${kinds.length + 1}">合計（${dispUnit(key)}）</th></tr>
    <tr>${ss.map(s => `<th>${kindBadge(s.kind)} ${esc(s.name)}</th>`).join('')}${kinds.map(k => `<th>${kindBadge(k)}</th>`).join('')}<th>計</th></tr></thead><tbody>`;
  const colTot = ss.map(() => 0), kindTotAll = {};
  for (const f of fs) {
    const kt = {}; let tot = 0;
    h += `<tr><th class="fl">${esc(f.name)}</th>`;
    ss.forEach((s, ci) => {
      if (!inRange(s, f.id)) { h += '<td class="off"></td>'; return; }
      const v = shaftVal(s, f.id, key);
      kt[s.kind] = (kt[s.kind] ?? 0) + v; tot += v; colTot[ci] += v;
      let multi = false;
      if (key !== 'rack' && key !== 'panels') multi = (s.data?.[f.id]?.pipes.filter(p => p.t === key).length ?? 0) > 1;
      if (editable && !multi) {
        const raw = key === 'rack' || key === 'panels' ? (s.data?.[f.id]?.[key] ?? '') : (v || '');
        h += `<td><input type="number" min="0" data-s="${s.id}" data-f="${f.id}" value="${raw}"></td>`;
      } else h += `<td ${multi ? 'title="呼び径別に複数行あります（シャフトの設定で編集）"' : ''}>${v ? fmt(v, dg) : ''}${multi ? '*' : ''}</td>`;
    });
    kinds.forEach(k => { kindTotAll[k] = (kindTotAll[k] ?? 0) + (kt[k] ?? 0); h += `<td class="sum">${kt[k] ? fmt(kt[k], dg) : ''}</td>`; });
    h += `<td class="sum">${tot ? fmt(tot, dg) : ''}</td></tr>`;
  }
  if (key === 'area' || key === 'panels') {
    const all = Object.values(kindTotAll).reduce((a, b) => a + b, 0);
    h += `<tr><th class="fl">全階</th>${colTot.map(v => `<td class="sum">${v ? fmt(v, dg) : ''}</td>`).join('')}${kinds.map(k => `<td class="sum">${kindTotAll[k] ? fmt(kindTotAll[k], dg) : ''}</td>`).join('')}<td class="sum">${all ? fmt(all, dg) : ''}</td></tr>`;
  }
  h += '</tbody></table>';
  if (key === 'all') h += '<div class="info">配管の合計は表示のみです。種別を選ぶと入力できます</div>';
  el.innerHTML = h;
}
$('vTable').addEventListener('change', e => {
  const t = e.target; if (!t.dataset.s) return;
  const s = project.shafts.find(x => x.id === t.dataset.s), fid = t.dataset.f;
  s.data ??= {}; const d = s.data[fid] ??= newData();
  const v = t.value === '' ? '' : Math.max(0, Number(t.value));
  if (disp === 'rack' || disp === 'panels') d[disp] = v;
  else {
    const row = d.pipes.find(p => p.t === disp);
    if (row) { if (v) row.n = v; else d.pipes = d.pipes.filter(p => p !== row); }
    else if (v) d.pipes.push({ t: disp, size: '', n: v });
  }
  save(); renderTable(); renderShaftDetail(); rebuildShafts3d();
});

// ---------- 3D ----------
let renderer, scene, camera, controls, group, shaftGroup;
const floor3d = new Map();   // floorId → { mesh, frame, label, tex, key }
function init3d() {
  if (renderer) return;
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(devicePixelRatio || 1);
  $('v3d').appendChild(renderer.domElement);
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
  camera.position.set(60, 60, 60);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.addEventListener('change', render3d);
  scene.add(new THREE.AmbientLight(0xffffff, 1));
  group = new THREE.Group(); scene.add(group);
  shaftGroup = new THREE.Group(); scene.add(shaftGroup);
  const axes = new THREE.AxesHelper(5); scene.add(axes);
  applyTheme3d();
}
function applyTheme3d() { scene.background = new THREE.Color(getComputedStyle(document.body).getPropertyValue('--view').trim() || '#e9ecf0'); }
function resize3d() {
  if (!renderer) return;
  const w = $('v3d').clientWidth, h = $('v3d').clientHeight;
  renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); render3d();
}
let rafPending = false;
function render3d() {
  if (!renderer || rafPending) return; rafPending = true;
  requestAnimationFrame(() => { rafPending = false; renderer.render(scene, camera); });
}
// 実座標(mm) → three（m、Y上向き）
const w3 = (p, fl) => new THREE.Vector3(p.x / 1000, fl / 1000, -p.y / 1000);

function disposeObj(o) { o.traverse(m => { m.geometry?.dispose(); m.material?.map?.dispose(); m.material?.dispose(); }); }
function disposeFloor3d(id) {
  const o = floor3d.get(id); if (!o) return;
  for (const m of [o.mesh, o.frame, o.label]) { group.remove(m); disposeObj(m); }
  o.tex?.dispose(); floor3d.delete(id);
}

let buildSeq = 0;
async function rebuild3d() {
  if (!renderer) return;
  const seq = ++buildSeq;
  const op = Number($('opacity').value);
  for (const id of [...floor3d.keys()]) if (!project.floors.some(f => f.id === id)) disposeFloor3d(id);
  const maxTex = Math.min(4096, renderer.capabilities.maxTextureSize);
  for (const f of project.floors) {
    const key = JSON.stringify([f.pdfId, f.page, f.crop]);
    let o = floor3d.get(f.id);
    if (!o || o.key !== key) {
      if (!pdfData.has(f.pdfId)) continue;
      const k = maxTex / Math.max(f.crop.w, f.crop.h);
      const r = await renderRegion(f.pdfId, f.page, f.crop, Math.min(k, 6));
      await r.task.promise;
      if (seq !== buildSeq) return;
      disposeFloor3d(f.id);
      const tex = new THREE.CanvasTexture(texCanvas(r.canvas));
      tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: op, side: THREE.DoubleSide, depthWrite: false });
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 0], 2));
      geo.setIndex([0, 3, 1, 1, 3, 2]);
      const mesh = new THREE.Mesh(geo, mat);
      const frame = new THREE.LineLoop(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x1a73e8 }));
      const label = makeLabel();
      group.add(mesh, frame, label);
      o = { mesh, frame, label, tex, key }; floor3d.set(f.id, o);
    }
    // 位置（基点・FL の変更はテクスチャを作り直さずに反映）
    const xf = floorXf(f), c = f.crop;
    const pts = [{ x: c.x, y: c.y }, { x: c.x + c.w, y: c.y }, { x: c.x + c.w, y: c.y + c.h }, { x: c.x, y: c.y + c.h }].map(p => w3(toWorld(xf, p), f.fl));
    o.mesh.geometry.setFromPoints(pts); o.mesh.geometry.computeBoundingSphere();
    o.frame.geometry.setFromPoints(pts); o.frame.geometry.computeBoundingSphere();
    setLabel(o.label, f.name + (xf.ok ? '' : '（基点未）'));
    o.label.position.copy(pts[0]).add(new THREE.Vector3(0, 0.3, 0));
    o.mesh.renderOrder = f.fl;
    o.mesh.visible = !f.hidden;
    o.label.visible = !f.hidden && $('chkLabel').checked;
    o.frame.visible = !f.hidden && $('chkFrame').checked;
    o.mesh.material.opacity = op;
  }
  rebuildShafts3d();
  highlight3d();
  if (!rebuild3d.fitted && floor3d.size) { rebuild3d.fitted = true; fit3d(); }
  render3d();
}

// シャフト: 階ごとに FL から上の階の FL までの柱
function rebuildShafts3d() {
  if (!renderer) return;
  for (const c of [...shaftGroup.children]) { shaftGroup.remove(c); disposeObj(c); }
  const fs = floorsSorted(), max = disp ? dispMax() : 1;
  for (const s of project.shafts) {
    if (s.poly.length < 3) continue;
    const shape = new THREE.Shape(s.poly.map(p => new THREE.Vector2(p.x / 1000, p.y / 1000)));
    const col = KINDS[s.kind] ?? KINDS['その他'], isSel = s.id === sel.shaftId;
    const range = shaftFloors(s);
    range.forEach((f, ri) => {
      if (f.hidden) return;
      const i = fs.indexOf(f), above = fs[i - 1];
      const h = (above ? above.fl - f.fl : DEFAULT_STORY) / 1000;
      if (h <= 0) return;
      const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false });
      geo.rotateX(-Math.PI / 2);
      let color = col, op = 0.35, v = 0;
      if (disp) {
        v = shaftVal(s, f.id, disp);
        if (!['rack', 'panels', 'area'].includes(disp)) color = dispColor(disp);
        op = v ? 0.25 + 0.6 * v / max : 0.05;
      }
      const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: op, depthWrite: false }));
      mesh.position.y = f.fl / 1000;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: isSel ? 0xe8590c : color }));
      edges.position.y = f.fl / 1000;
      shaftGroup.add(mesh, edges);
      const showLbl = $('chkLabel').checked && (disp ? v > 0 : ri === 0);
      if (showLbl) {
        const lb = makeLabel();
        setLabel(lb, disp ? `${s.name} ${fmt(v, disp === 'area' ? 2 : 1)}${dispUnit(disp)}` : s.name, color);
        const c = polyCenter(s.poly);
        lb.position.copy(w3(c, f.fl + h * 1000 * 0.5)); lb.center.set(0.5, 0.5); lb.scale.set(0.12, 0.0225, 1);
        shaftGroup.add(lb);
      }
    });
  }
  render3d();
}
// 縮小表示で線が消えないよう少し太らせ、白地は透明にする（重ねたときに下の階が見える）
function texCanvas(raw) {
  const c = document.createElement('canvas'); c.width = raw.width; c.height = raw.height;
  const g = c.getContext('2d');
  g.drawImage(raw, 0, 0);
  g.globalCompositeOperation = 'darken';
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1]]) g.drawImage(raw, dx, dy);
  g.globalCompositeOperation = 'source-over';
  if ($('chkWhite').checked) {
    const im = g.getImageData(0, 0, c.width, c.height), d = im.data, dark = isDark();
    for (let i = 0; i < d.length; i += 4) {
      const m = Math.min(d[i], d[i + 1], d[i + 2]), a = 255 - m;
      if (a === 0) { d[i + 3] = 0; continue; }
      const k = 255 / a;
      let r = (d[i] - m) * k, g2 = (d[i + 1] - m) * k, b = (d[i + 2] - m) * k;
      if (dark) { const o = 255 - Math.max(r, g2, b) - Math.min(r, g2, b); r += o; g2 += o; b += o; }   // 明暗だけ反転（色相は保つ）
      d[i] = r; d[i + 1] = g2; d[i + 2] = b; d[i + 3] = a;
    }
    g.putImageData(im, 0, 0);
  }
  return c;
}
function makeLabel() {
  const c = document.createElement('canvas'); c.width = 512; c.height = 96;
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, sizeAttenuation: false }));
  s.center.set(0, 0); s.scale.set(0.16, 0.03, 1); s.renderOrder = 1e9; s.userData.canvas = c; s.userData.text = '';
  return s;
}
function setLabel(s, text, bg = 'rgba(26,58,107,.9)') {
  if (s.userData.text === text) return; s.userData.text = text;
  const c = s.userData.canvas, g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  g.font = '600 44px sans-serif';
  const w = Math.min(c.width, g.measureText(text).width + 28);
  const x0 = s.center.x === 0.5 ? (c.width - w) / 2 : 0;
  g.fillStyle = bg; g.fillRect(x0, 8, w, 80);
  g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.fillText(text, x0 + 14, 50);
  s.material.map.needsUpdate = true;
}
function highlight3d() {
  for (const [id, o] of floor3d) o.frame.material.color.set(id === sel.floorId ? 0xe8590c : 0x1a73e8);
  render3d();
}
function fit3d() {
  const box = new THREE.Box3();
  for (const [, o] of floor3d) if (o.mesh.visible) box.expandByObject(o.mesh);
  if (box.isEmpty()) return;
  const c = box.getCenter(new THREE.Vector3()), r = box.getSize(new THREE.Vector3()).length() / 2 || 10;
  const dist = r / Math.sin(camera.fov * Math.PI / 360) * 1.05;
  camera.position.copy(c).add(new THREE.Vector3(1, 0.8, 1).normalize().multiplyScalar(dist));
  camera.near = dist / 1000; camera.far = dist * 10; camera.updateProjectionMatrix();
  controls.target.copy(c); controls.update(); render3d();
}

function setView(v) {
  view = v;
  for (const [id, k] of [['btn2d', '2d'], ['btn3d', '3d'], ['btnTable', 'table']]) $(id).classList.toggle('on', v === k);
  $('v3d').style.display = $('panel3d').style.display = v === '3d' ? 'block' : 'none';
  $('vTable').style.display = v === 'table' ? 'block' : 'none';
  cv.style.display = v === '2d' ? 'block' : 'none';
  if (v !== '2d' && mode) setMode(null);
  if (v === 'table' && !disp) disp = project.pipeTypes[0]?.id ?? 'area';
  renderDispSel();
  if (v === '3d') { init3d(); resize3d(); rebuild3d(); }
  else if (v === 'table') renderTable();
  else { resize(); schedulePatch(); if (sel.floorId && !img) openFloor(sel.floorId); }
  updateToolbar();
}
$('btn2d').onclick = () => setView('2d');
$('btn3d').onclick = () => setView('3d');
$('btnTable').onclick = () => setView('table');
$('opacity').oninput = () => { for (const o of floor3d.values()) o.mesh.material.opacity = Number($('opacity').value); render3d(); };
$('chkLabel').onchange = $('chkFrame').onchange = () => rebuild3d();
$('chkWhite').onchange = () => { for (const id of [...floor3d.keys()]) disposeFloor3d(id); rebuild3d(); };
$('btnFit3d').onclick = fit3d;

// ---------- JSON 書き出し・読み込み ----------
function b64(buf) {
  let s = ''; const u = new Uint8Array(buf);
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s) { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; }

$('btnExport').onclick = () => {
  if (!project.pdfs.length) { toast('書き出すデータがありません'); return; }
  dialog(`<h3>JSON書き出し</h3>
    <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="xPdf" checked> PDF を含める</label>
    <div class="note">PDF を含めない場合は、読み込み後に同じ名前の PDF を追加すると図面がつながります</div>`, () => {
    const withPdf = $('xPdf').checked;
    const out = { app: 'ShaftPlanner', version: APP_VERSION, saved: new Date().toISOString(),
      pdfs: project.pdfs.map(p => ({ ...p, data: withPdf && pdfData.has(p.id) ? b64(pdfData.get(p.id)) : undefined })),
      floors: project.floors, shafts: project.shafts, pipeTypes: project.pipeTypes };
    const a = document.createElement('a');
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    a.download = `ShaftPlanner_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.json`;
    a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
};
$('btnImport').onclick = () => $('fileJson').click();
$('btnAddPdf').onclick = () => $('filePdf').click();
$('filePdf').onchange = e => { addPdfFiles([...e.target.files]); e.target.value = ''; };
$('fileJson').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importJson(f); };

async function importJson(file) {
  let j;
  try { j = JSON.parse(await file.text()); } catch { toast('JSON を読み込めませんでした'); return; }
  if (j.app !== 'ShaftPlanner') { toast('Shaft Planner の JSON ではありません'); return; }
  if ((project.pdfs.length || project.floors.length) && !confirm('現在のデータを置き換えます。よろしいですか？')) return;
  for (const p of project.pdfs) await idbDel('pdfs', p.id);
  pdfData.clear(); docs.clear(); pageCache.clear();
  for (const id of [...floor3d.keys()]) disposeFloor3d(id);
  project = normalize({ pdfs: [], floors: j.floors || [], shafts: j.shafts, pipeTypes: j.pipeTypes });
  for (const p of j.pdfs || []) {
    const { data, ...meta } = p; project.pdfs.push(meta);
    if (data) { const buf = unb64(data); pdfData.set(p.id, buf); await idbPut('pdfs', p.id, buf); }
  }
  await idbPut('kv', 'project', project);
  sel.floorId = null; sel.pdfId = null; sel.shaftId = null; img = null; rebuild3d.fitted = false; disp = '';
  const missing = project.pdfs.filter(p => !pdfData.has(p.id)).length;
  toast(missing ? `読み込みました（PDF未読込 ${missing} 件: 同じ名前の PDF を追加してください）` : '読み込みました');
  renderSide(); updateToolbar(); draw(); rebuild3d(); if (view === 'table') renderTable();
  const f = floorsSorted()[0]; if (f && pdfData.has(f.pdfId)) openFloor(f.id);
}

// ドロップ
let dragDepth = 0;
addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; $('drop').style.display = 'flex'; });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').style.display = 'none'; } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; $('drop').style.display = 'none';
  const files = [...e.dataTransfer.files];
  const pdfs = files.filter(f => /\.pdf$/i.test(f.name)), json = files.find(f => /\.json$/i.test(f.name));
  if (json) importJson(json); else if (pdfs.length) addPdfFiles(pdfs);
});

// ---------- テーマ（自動 / ライト / ダーク） ----------
const isDark = () => document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
const THEMES = { auto: '🌓 自動', light: '☀ ライト', dark: '🌙 ダーク' };
function applyTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  $('btnTheme').textContent = THEMES[t];
  if (scene) { applyTheme3d(); for (const id of [...floor3d.keys()]) disposeFloor3d(id); rebuild3d(); }
}
let theme = localStorage.getItem('ShaftPlanner.theme') || 'auto';
if (!THEMES[theme]) theme = 'auto';
applyTheme(theme);
$('btnTheme').onclick = () => {
  const keys = Object.keys(THEMES); theme = keys[(keys.indexOf(theme) + 1) % keys.length];
  localStorage.setItem('ShaftPlanner.theme', theme); applyTheme(theme);
};
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(theme));

// ---------- 起動 ----------
setMode(null);
renderSide();
{ const f = floorsSorted()[0]; if (f && pdfData.has(f.pdfId)) openFloor(f.id); else if (project.pdfs[0] && pdfData.has(project.pdfs[0].id)) openPage(project.pdfs[0].id, 1); else updateToolbar(); }
})();
