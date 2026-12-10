import * as pdfjsLib from 'pdfjs-dist/build/pdf.mjs';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

(async () => {

const APP_VERSION = 'v01_2026-12-10.2';
document.querySelectorAll('.app-ver').forEach(el => el.textContent = APP_VERSION);

pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(
  new Blob([document.getElementById('pdfWorkerSrc').textContent], { type: 'text/javascript' }));

const PT_MM = 25.4 / 72;          // PDF 1pt の紙上寸法(mm)
const DEFAULT_SCALE = 100;        // 基点未設定の階は 1:100 として仮配置
const $ = id => document.getElementById(id);
const uid = () => Math.random().toString(36).slice(2, 10);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = n => Number(n).toLocaleString('ja-JP', { maximumFractionDigits: 1 });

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

let project = (await idbGet('kv', 'project')) || { pdfs: [], floors: [] };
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
const xfScale = xf => Math.hypot(xf.a.x, xf.a.y) / PT_MM;   // 縮尺 1:N の N

// ---------- 状態 ----------
const sel = { pdfId: null, page: 1, floorId: null };
let mode = null;   // null | 'crop' | 'recrop' | 'ref1' | 'ref2'
let refTmp = null;
let view3d = false;
const floorsSorted = () => [...project.floors].sort((a, b) => b.fl - a.fl);
const curFloor = () => project.floors.find(f => f.id === sel.floorId);

// ---------- サイドパネル ----------
function renderSide() {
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
  $('btnRef').onclick = () => { if (mode === 'ref1' || mode === 'ref2') setMode(null); else { if (view3d) setView(false); refTmp = {}; setMode('ref1'); } };
  $('btnDelFloor').onclick = () => {
    if (!confirm(`「${f.name}」を削除しますか？`)) return;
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

// ---------- 2D ビュー ----------
const cv = $('cv2d'), ctx = cv.getContext('2d');
const vw = { s: 1, ox: 0, oy: 0 };       // 画面px = pt * s + o
let img = null;                          // 表示中ページの画像
let patch = null, patchTask = null, patchTm = null;
let mouse = null;

async function openPage(pdfId, pageNo) {
  sel.pdfId = pdfId; sel.page = pageNo; sel.floorId = null; setMode(null);
  if (view3d) setView(false);
  renderSide();
  img = await getPageImage(pdfId, pageNo); patch = null;
  if (img) fitRect({ x: 0, y: 0, w: img.w, h: img.h });
  updateToolbar(); draw();
}
async function openFloor(id) {
  const f = project.floors.find(x => x.id === id); if (!f) return;
  sel.floorId = id; sel.pdfId = f.pdfId; sel.page = f.page;
  if (mode) setMode(null);
  renderSide(); highlight3d();
  if (view3d) return;
  img = await getPageImage(f.pdfId, f.page); patch = null;
  fitRect(f.crop); updateToolbar(); draw();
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
  draw(); if (view3d) resize3d();
}
new ResizeObserver(resize).observe($('stage'));

// 拡大したときは表示範囲だけ高解像度で描き直す
function schedulePatch() {
  clearTimeout(patchTm);
  patchTm = setTimeout(async () => {
    if (!img || view3d) return;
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
    const r = mode === 'ref1' || mode === 'ref2' ? refTmp : f.ref;
    if (r?.p1) drawMark(r.p1, '1');
    if (r?.p2) drawMark(r.p2, '2');
    if (r?.p1 && r?.p2) {
      const a = toSc(r.p1), b = toSc(r.p2);
      ctx.setLineDash([6, 4]); ctx.strokeStyle = '#e8590c'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); ctx.setLineDash([]);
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

// マウス操作: 左ドラッグ=移動（範囲指定中は矩形）、ホイール=拡大縮小
let drag = null, space = false;
cv.addEventListener('pointerdown', e => {
  if (!img) return;
  cv.setPointerCapture(e.pointerId);
  const p = toPt(e.offsetX, e.offsetY);
  if ((mode === 'crop' || mode === 'recrop') && e.button === 0 && !space) drag = { type: 'rect', a: p, b: p };
  else drag = { type: 'pan', x: e.offsetX, y: e.offsetY, moved: false, btn: e.button };
});
cv.addEventListener('pointermove', e => {
  mouse = { x: e.offsetX, y: e.offsetY };
  if (drag?.type === 'rect') drag.b = toPt(e.offsetX, e.offsetY);
  else if (drag?.type === 'pan') {
    const dx = e.offsetX - drag.x, dy = e.offsetY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.moved) { vw.ox += dx; vw.oy += dy; drag.x = e.offsetX; drag.y = e.offsetY; schedulePatch(); }
  }
  draw();
});
cv.addEventListener('pointerup', e => {
  const d = drag; drag = null;
  if (!d) return;
  if (d.type === 'rect') {
    const r = clampRect(normRect(d.a, d.b));
    if (r.w * vw.s < 8 || r.h * vw.s < 8) { draw(); return; }
    if (mode === 'crop') createFloorDialog(r);
    else if (mode === 'recrop') { const f = curFloor(); f.crop = r; setMode(null); save(); fitRect(r); renderSide(); rebuild3d(); }
    draw(); return;
  }
  if (!d.moved && d.btn === 0 && (mode === 'ref1' || mode === 'ref2')) {
    const p = toPt(e.offsetX, e.offsetY);
    if (mode === 'ref1') { refTmp = { p1: p }; setMode('ref2'); }
    else { refTmp.p2 = p; draw(); refDialog(); }
  }
  draw();
});
cv.addEventListener('pointerleave', () => { mouse = null; draw(); });
cv.addEventListener('wheel', e => {
  e.preventDefault(); if (!img) return;
  const k = Math.exp(-e.deltaY * 0.0015), p = toPt(e.offsetX, e.offsetY);
  vw.s = Math.min(Math.max(vw.s * k, 0.02), 60);
  vw.ox = e.offsetX - p.x * vw.s; vw.oy = e.offsetY - p.y * vw.s;
  schedulePatch(); draw();
}, { passive: false });
cv.addEventListener('contextmenu', e => e.preventDefault());
addEventListener('keydown', e => {
  if (e.target.matches('input')) return;
  if (e.code === 'Space') { space = true; e.preventDefault(); }
  if (e.key === 'Escape' && mode) { setMode(null); }
});
addEventListener('keyup', e => { if (e.code === 'Space') space = false; });

function setMode(m) {
  mode = m;
  if (!m) refTmp = null;
  cv.style.cursor = m === 'crop' || m === 'recrop' || m === 'ref1' || m === 'ref2' ? 'crosshair' : 'grab';
  updateToolbar(); renderSide(); draw();
}
function startRecrop(f) {
  if (view3d) setView(false);
  fitRect({ x: 0, y: 0, w: img?.w ?? f.crop.w, h: img?.h ?? f.crop.h });
  setMode('recrop');
}

function updateToolbar() {
  const tb = $('toolbar');
  if (view3d) { tb.innerHTML = ''; return; }
  const hints = {
    crop: '階にする範囲をドラッグで囲んでください（Space+ドラッグで移動・Esc で終了）',
    recrop: '新しい範囲をドラッグで囲んでください（Esc で中止）',
    ref1: '基点1をクリック（通り芯の交点・建物の角など。ホイールで拡大）',
    ref2: '基点2をクリック（基点1から離れた点ほど精度が上がります）',
  };
  let btns = '';
  if (img && !sel.floorId) btns = `
    <button id="tbCrop" class="${mode === 'crop' ? 'on' : ''}">✂ 範囲を切り出して階を作成</button>
    <button id="tbWhole">ページ全体で階を作成</button>`;
  if (img) btns += `<button id="tbFit">⤢ 全体</button>`;
  tb.innerHTML = btns + `<span class="hint">${mode ? hints[mode] : (img ? '' : '左のリストから PDF のページか階を選んでください')}</span>`;
  $('tbCrop') && ($('tbCrop').onclick = () => setMode(mode === 'crop' ? null : 'crop'));
  $('tbWhole') && ($('tbWhole').onclick = () => createFloorDialog({ x: 0, y: 0, w: img.w, h: img.h }));
  $('tbFit') && ($('tbFit').onclick = () => { const f = curFloor(); fitRect(f && mode !== 'recrop' ? f.crop : { x: 0, y: 0, w: img.w, h: img.h }); draw(); });
}

// ---------- ダイアログ ----------
function dialog(html, onOk, onInit) {
  const d = $('dlg');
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

// ---------- 3D ----------
let renderer, scene, camera, controls, group;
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

function disposeFloor3d(id) {
  const o = floor3d.get(id); if (!o) return;
  for (const m of [o.mesh, o.frame, o.label]) { group.remove(m); m.geometry?.dispose(); m.material?.map?.dispose(); m.material?.dispose(); }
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
    o.mesh.visible = o.frame.visible = !f.hidden;
    o.label.visible = !f.hidden && $('chkLabel').checked;
    o.frame.visible = !f.hidden && $('chkFrame').checked;
    o.mesh.material.opacity = op;
  }
  highlight3d();
  if (!rebuild3d.fitted && floor3d.size) { rebuild3d.fitted = true; fit3d(); }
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
function setLabel(s, text) {
  if (s.userData.text === text) return; s.userData.text = text;
  const c = s.userData.canvas, g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  g.font = '600 44px sans-serif';
  const w = Math.min(c.width, g.measureText(text).width + 28);
  g.fillStyle = 'rgba(26,58,107,.9)'; g.fillRect(0, 8, w, 80);
  g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.fillText(text, 14, 50);
  s.material.map.needsUpdate = true;
}
function highlight3d() {
  for (const [id, o] of floor3d) {
    const on = id === sel.floorId;
    o.frame.material.color.set(on ? 0xe8590c : 0x1a73e8);
    o.frame.material.linewidth = on ? 2 : 1;
  }
  render3d();
}
function fit3d() {
  const box = new THREE.Box3();
  for (const [id, o] of floor3d) if (o.mesh.visible) box.expandByObject(o.mesh);
  if (box.isEmpty()) return;
  const c = box.getCenter(new THREE.Vector3()), r = box.getSize(new THREE.Vector3()).length() / 2 || 10;
  const dist = r / Math.sin(camera.fov * Math.PI / 360) * 1.05;
  camera.position.copy(c).add(new THREE.Vector3(1, 0.8, 1).normalize().multiplyScalar(dist));
  camera.near = dist / 1000; camera.far = dist * 10; camera.updateProjectionMatrix();
  controls.target.copy(c); controls.update(); render3d();
}

function setView(is3d) {
  view3d = is3d;
  $('btn2d').classList.toggle('on', !is3d); $('btn3d').classList.toggle('on', is3d);
  $('v3d').style.display = $('panel3d').style.display = is3d ? 'block' : 'none';
  cv.style.display = is3d ? 'none' : 'block';
  if (is3d) { if (mode) setMode(null); init3d(); resize3d(); rebuild3d(); }
  else { resize(); schedulePatch(); }
  updateToolbar();
}
$('btn2d').onclick = () => setView(false);
$('btn3d').onclick = () => setView(true);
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
      floors: project.floors };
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
  project = { pdfs: [], floors: j.floors || [] };
  for (const p of j.pdfs || []) {
    const { data, ...meta } = p; project.pdfs.push(meta);
    if (data) { const buf = unb64(data); pdfData.set(p.id, buf); await idbPut('pdfs', p.id, buf); }
  }
  await idbPut('kv', 'project', project);
  sel.floorId = null; sel.pdfId = null; img = null; rebuild3d.fitted = false;
  const missing = project.pdfs.filter(p => !pdfData.has(p.id)).length;
  toast(missing ? `読み込みました（PDF未読込 ${missing} 件: 同じ名前の PDF を追加してください）` : '読み込みました');
  renderSide(); updateToolbar(); draw(); rebuild3d();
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
