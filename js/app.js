import { db, uid } from './db.js';
import { processor } from './processor.js';
import { Camera, normalizeImageFile } from './camera.js';
import { buildPdf } from './pdf.js';
import { h, esc, icon, toast, sheet, actionSheet, confirmDialog, promptDialog, formatBytes } from './ui.js';

const VERSION = '1.0.1';

const FILTERS = [
  { id: 'original', label: 'オリジナル' },
  { id: 'color', label: 'くっきり' },
  { id: 'gray', label: 'グレー' },
  { id: 'bw', label: '白黒' },
];

const PDF_QUALITY = {
  max: { label: '最高画質', maxSide: null, jpeg: 0.92 },
  std: { label: '標準', maxSide: 2600, jpeg: 0.85 },
  small: { label: '軽量', maxSide: 1700, jpeg: 0.75 },
};

/* ------------------------------------------------------------------ */
/* 設定                                                                 */
/* ------------------------------------------------------------------ */

const settings = (() => {
  const KEY = 'pocketscan.settings';
  const s = { defaultFilter: 'color', autoCapture: true, deviceId: '', pdfPageSize: 'a4', pdfQuality: 'max', lastMode: 'doc', hideInstallHint: false };
  try { Object.assign(s, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { /* 無視 */ }
  return new Proxy(s, {
    set(t, k, v) {
      t[k] = v;
      try { localStorage.setItem(KEY, JSON.stringify(t)); } catch { /* 無視 */ }
      return true;
    },
  });
})();

/* ------------------------------------------------------------------ */
/* ユーティリティ                                                       */
/* ------------------------------------------------------------------ */

const FULL_QUAD = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
const quadKey = (q) => (q ? q.map((c) => `${c.x.toFixed(4)},${c.y.toFixed(4)}`).join(';') : 'full');
const pageKey = (p) => `${p.filter}|${p.rotation}|${quadKey(p.quad)}`;
const quadDist = (a, b) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));
const lerpQuad = (a, b, t) => a.map((p, i) => ({ x: p.x + (b[i].x - p.x) * t, y: p.y + (b[i].y - p.y) * t }));
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const fmtDate = (t) => new Date(t).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const safeFileName = (s) => s.replace(/[\\/:*?"<>|]/g, '-').trim() || 'scan';
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function defaultTitle() {
  const d = new Date();
  return `スキャン ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
}

function containRect(iw, ih, cw, ch, inset = 0) {
  const aw = cw - inset * 2, ah = ch - inset * 2;
  if (!iw || !ih || aw <= 0 || ah <= 0) return { x: 0, y: 0, w: cw, h: ch };
  const s = Math.min(aw / iw, ah / ih);
  const w = iw * s, h = ih * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

function isConvexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const z = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(z) < 1e-6) return false;
    if (!sign) sign = Math.sign(z);
    else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

function progressOverlay(text) {
  const el = h(`<div class="busy"><div class="busy-box"><div class="spinner"></div><div class="busy-text"></div></div></div>`);
  el.querySelector('.busy-text').textContent = text;
  document.body.append(el);
  return {
    set: (t) => { el.querySelector('.busy-text').textContent = t; },
    close: () => el.remove(),
  };
}

function downloadFile(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

let persistRequested = false;
function requestPersist() {
  if (persistRequested) return;
  persistRequested = true;
  navigator.storage?.persist?.().catch(() => {});
}

/* ------------------------------------------------------------------ */
/* サムネイル・プレビュー                                                */
/* ------------------------------------------------------------------ */

const thumbUrls = new Map(); // pageId -> { key, url }
const thumbJobs = new Map();

function thumbUrl(page) {
  const key = pageKey(page);
  if (!page.thumb || page.thumbKey !== key) return null;
  const cur = thumbUrls.get(page.id);
  if (cur && cur.key === key) return cur.url;
  if (cur) URL.revokeObjectURL(cur.url);
  const url = URL.createObjectURL(page.thumb);
  thumbUrls.set(page.id, { key, url });
  return url;
}

function ensureThumb(page) {
  const key = pageKey(page);
  const jk = `${page.id}|${key}`;
  if (thumbJobs.has(jk)) return thumbJobs.get(jk);
  const job = (async () => {
    const r = await processor.render({
      blob: page.blob, quad: page.quad, filter: page.filter, rotation: page.rotation,
      maxSide: 520, out: 'jpeg', quality: 0.85, fast: true,
    });
    const fresh = await db.getPage(page.id);
    if (!fresh) return null;
    if (pageKey(fresh) !== key) return ensureThumb(fresh);
    fresh.thumb = r.blob;
    fresh.thumbKey = key;
    await db.putPage(fresh);
    return fresh;
  })().finally(() => thumbJobs.delete(jk));
  thumbJobs.set(jk, job);
  return job;
}

function bindThumb(img, page) {
  const url = thumbUrl(page);
  if (url) { img.src = url; img.classList.remove('loading'); return; }
  img.classList.add('loading');
  img.removeAttribute('src');
  ensureThumb(page).then((p) => {
    if (!p || !img.isConnected) return;
    const u = thumbUrl(p);
    if (u) { img.src = u; img.classList.remove('loading'); }
  }).catch((e) => console.error(e));
}

const previewCache = new Map();
async function previewUrl(page, filter, maxSide) {
  const key = `${page.id}|${filter}|${page.rotation}|${quadKey(page.quad)}|${maxSide}`;
  if (previewCache.has(key)) {
    const u = previewCache.get(key);
    previewCache.delete(key);
    previewCache.set(key, u);
    return u;
  }
  const r = await processor.render({
    blob: page.blob, quad: page.quad, filter, rotation: page.rotation,
    maxSide, out: 'jpeg', quality: 0.9, fast: maxSide <= 400,
  });
  const url = URL.createObjectURL(r.blob);
  previewCache.set(key, url);
  while (previewCache.size > 24) {
    const [k, u] = previewCache.entries().next().value;
    URL.revokeObjectURL(u);
    previewCache.delete(k);
  }
  return url;
}

/* ------------------------------------------------------------------ */
/* 画面遷移（スタック + 履歴）                                           */
/* ------------------------------------------------------------------ */

const stack = [];
const appRoot = document.getElementById('app');

function mount(screen) {
  appRoot.append(screen.el);
  stack.push(screen);
  requestAnimationFrame(() => requestAnimationFrame(() => screen.el.classList.add('in')));
  screen.refresh?.();
  screen.onShow?.();
}

function push(screen) {
  mount(screen);
  history.pushState({ depth: stack.length }, '');
}

function unmountTop() {
  const s = stack.pop();
  s.onClose?.();
  s.el.classList.remove('in');
  s.el.classList.add('out');
  setTimeout(() => s.el.remove(), 300);
  return s;
}

function closeTop() {
  if (stack.length <= 1) return;
  unmountTop();
  stack.at(-1).refresh?.();
}

/** 戻る（ブラウザ履歴と同期） */
function pop() {
  if (stack.length > 1) history.back();
}

/** 最前面の画面を別の画面に置き換える（履歴は増やさない） */
function replaceTop(screen) {
  if (stack.length > 1) unmountTop();
  mount(screen);
  history.replaceState({ depth: stack.length }, '');
}

window.addEventListener('popstate', () => closeTop());

const openDoc = (id) => push(docScreen(id));
const openEditor = (docId, pageId) => push(editorScreen(docId, pageId));
const openCrop = (pageId) => push(cropScreen(pageId));
const openCamera = (opts) => push(cameraScreen(opts));

/* ------------------------------------------------------------------ */
/* データ操作                                                           */
/* ------------------------------------------------------------------ */

async function createDoc() {
  const doc = { id: uid(), title: defaultTitle(), createdAt: Date.now(), pageIds: [] };
  await db.putDoc(doc);
  requestPersist();
  return doc;
}

function newPage(docId, cap) {
  return {
    id: uid(), docId, blob: cap.blob, width: cap.width, height: cap.height,
    quad: cap.quad || null, filter: settings.defaultFilter, rotation: 0,
    createdAt: Date.now(), thumb: null, thumbKey: null,
  };
}

async function detectSafe(imageData) {
  try {
    const r = await processor.detect(imageData);
    return r?.quad || null;
  } catch (e) {
    console.warn(e);
    return null;
  }
}

async function filesToCaptures(files, prog) {
  const caps = [];
  for (let i = 0; i < files.length; i++) {
    prog?.set(`読み込み中… ${i + 1} / ${files.length}`);
    const n = await normalizeImageFile(files[i]);
    caps.push({ blob: n.blob, width: n.width, height: n.height, quad: await detectSafe(n.detectData) });
  }
  return caps;
}

async function importIntoDoc(docOrNull, files) {
  const prog = progressOverlay('読み込み中…');
  try {
    const caps = await filesToCaptures(files, prog);
    if (!caps.length) return null;
    const doc = docOrNull || await createDoc();
    const updated = await db.addPages(doc, caps.map((c) => newPage(doc.id, c)));
    return updated;
  } catch (e) {
    console.error(e);
    toast('読み込みに失敗しました: ' + e.message);
    return null;
  } finally {
    prog.close();
  }
}

async function renameDoc(docId) {
  const doc = await db.getDoc(docId);
  const t = await promptDialog('書類の名前', doc.title);
  if (!t) return false;
  await db.putDoc({ ...doc, title: t });
  return true;
}

async function deleteDoc(docId) {
  const doc = await db.getDoc(docId);
  const ok = await confirmDialog(`「${doc.title}」を削除しますか？`, { ok: '削除', danger: true, detail: `${doc.pageIds.length}ページがすべて削除されます。` });
  if (!ok) return false;
  await db.deleteDoc(doc);
  return true;
}

/* ------------------------------------------------------------------ */
/* 共有                                                                 */
/* ------------------------------------------------------------------ */

function fileReadySheet(file, detail = '') {
  const canShare = !!navigator.canShare?.({ files: [file] });
  const c = h(`<div class="ready">
    <div class="ready-icon">${icon(file.type === 'application/pdf' ? 'pdf' : 'image')}</div>
    <div class="ready-name"></div>
    <div class="muted small">${formatBytes(file.size)}${detail ? ' · ' + esc(detail) : ''}</div>
    ${canShare ? `<button class="btn primary wide" data-act="share">${icon('share')}<span>共有・保存</span></button>` : ''}
    <button class="btn ghost wide" data-act="download">${icon('download')}<span>ダウンロード</span></button>
    ${canShare ? '<p class="muted small center">共有メニューから「ファイルに保存」「画像を保存」、AirDrop、メールなどを選べます。</p>' : ''}
  </div>`);
  c.querySelector('.ready-name').textContent = file.name;
  const s = sheet(c);
  c.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'share') {
      try {
        await navigator.share({ files: [file] });
        s.close();
      } catch (err) {
        if (err.name !== 'AbortError') toast('共有できませんでした: ' + err.message);
      }
    } else if (act === 'download') {
      downloadFile(file);
    }
  });
}

async function sharePageImage(page, title) {
  const prog = progressOverlay('画像を作成中…');
  try {
    const isBW = page.filter === 'bw';
    const r = await processor.render({
      blob: page.blob, quad: page.quad, filter: page.filter, rotation: page.rotation,
      maxSide: null, out: isBW ? 'png' : 'jpeg', quality: 0.95,
    });
    const file = new File([r.blob], `${safeFileName(title)}.${isBW ? 'png' : 'jpg'}`, { type: r.blob.type });
    prog.close();
    fileReadySheet(file, `${r.width}×${r.height}px`);
  } catch (e) {
    prog.close();
    console.error(e);
    toast('画像の作成に失敗しました');
  }
}

async function exportPdf(docId) {
  const doc = await db.getDoc(docId);
  const pages = await db.getPages(doc);
  if (!pages.length) { toast('ページがありません'); return; }

  const c = h(`<div class="export">
    <h2>PDFを作成</h2>
    <div class="field"><div class="label">用紙サイズ</div>
      <div class="seg" data-k="pdfPageSize"><button data-v="a4">A4</button><button data-v="fit">画像に合わせる</button></div></div>
    <div class="field"><div class="label">画質</div>
      <div class="seg" data-k="pdfQuality">${Object.entries(PDF_QUALITY).map(([k, v]) => `<button data-v="${k}">${v.label}</button>`).join('')}</div></div>
    <p class="muted small">最高画質は撮影した解像度のまま保存します。白黒のページは劣化しない形式で保存されるため、文字がくっきりしてファイルも小さくなります。</p>
    <div class="export-progress" hidden><div class="bar"><span></span></div><div class="muted small ptext"></div></div>
    <button class="btn primary wide" data-act="make">${icon('pdf')}<span>作成する（${pages.length}ページ）</span></button>
  </div>`);
  const sync = () => c.querySelectorAll('.seg').forEach((seg) => {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', settings[seg.dataset.k] === b.dataset.v));
  });
  sync();
  const s = sheet(c);
  let working = false;
  c.addEventListener('click', async (e) => {
    const segBtn = e.target.closest('.seg button');
    if (segBtn && !working) {
      settings[segBtn.closest('.seg').dataset.k] = segBtn.dataset.v;
      sync();
      return;
    }
    if (e.target.closest('[data-act=make]') && !working) {
      working = true;
      const btn = c.querySelector('[data-act=make]');
      btn.disabled = true;
      const progEl = c.querySelector('.export-progress');
      progEl.hidden = false;
      const bar = progEl.querySelector('.bar span');
      const ptext = progEl.querySelector('.ptext');
      const q = PDF_QUALITY[settings.pdfQuality] || PDF_QUALITY.max;
      try {
        const images = [];
        for (let i = 0; i < pages.length; i++) {
          ptext.textContent = `${i + 1} / ${pages.length} ページを処理中…`;
          bar.style.width = `${(i / pages.length) * 100}%`;
          const p = pages[i];
          images.push(await processor.render({
            blob: p.blob, quad: p.quad, filter: p.filter, rotation: p.rotation,
            maxSide: q.maxSide, out: p.filter === 'bw' ? 'bw1' : 'pdfjpeg', quality: q.jpeg,
          }));
        }
        bar.style.width = '100%';
        ptext.textContent = 'PDFを書き出し中…';
        const pdf = buildPdf(images, { title: doc.title, pageSize: settings.pdfPageSize });
        const file = new File([pdf], `${safeFileName(doc.title)}.pdf`, { type: 'application/pdf' });
        s.close();
        fileReadySheet(file, `${pages.length}ページ`);
      } catch (err) {
        console.error(err);
        toast('PDFの作成に失敗しました: ' + err.message);
        working = false;
        btn.disabled = false;
        progEl.hidden = true;
      }
    }
  });
}

/* ------------------------------------------------------------------ */
/* ホーム画面                                                           */
/* ------------------------------------------------------------------ */

function homeScreen() {
  const el = h(`<section class="screen home">
    <header class="appbar">
      <h1 class="brand">${icon('scan')}<span>PocketScan</span></h1>
      <button class="icon-btn" data-act="settings" aria-label="設定">${icon('settings')}</button>
    </header>
    <main class="content">
      <div class="install-hint" hidden>
        <div><strong>ホーム画面に追加</strong>すると、全画面のアプリとして使えます（オフライン対応）。<br>Safari の共有ボタン ${icon('share', 'sm')} →「ホーム画面に追加」</div>
        <button class="icon-btn sm" data-act="hide-hint" aria-label="閉じる">${icon('close')}</button>
      </div>
      <ul class="doc-list"></ul>
      <div class="empty" hidden>
        ${icon('scan', 'big')}
        <p class="empty-title">書類がありません</p>
        <p class="muted">「カメラ」で書類を撮影すると、輪郭を自動で検出して真上から撮ったように補正します。シャッター音は鳴りません。</p>
      </div>
    </main>
    <footer class="bottom-bar">
      <button class="btn ghost" data-act="import">${icon('image')}<span>写真から</span></button>
      <button class="btn primary grow" data-act="camera">${icon('camera')}<span>カメラ</span></button>
    </footer>
    <input type="file" accept="image/*" multiple hidden data-role="import">
  </section>`);
  const list = el.querySelector('.doc-list');
  el.querySelector('.install-hint').hidden = !(isIOS() && !isStandalone() && !settings.hideInstallHint);

  async function refresh() {
    const docs = await db.listDocs();
    el.querySelector('.empty').hidden = docs.length > 0;
    list.innerHTML = '';
    for (const doc of docs) {
      const li = h(`<li class="doc-row" data-id="${doc.id}">
        <div class="doc-thumb"><img alt=""></div>
        <div class="doc-info"><div class="doc-title"></div><div class="doc-meta">${fmtDate(doc.createdAt)} · ${doc.pageIds.length}ページ</div></div>
        <button class="icon-btn" data-act="doc-more" aria-label="その他">${icon('more')}</button>
      </li>`);
      li.querySelector('.doc-title').textContent = doc.title;
      list.append(li);
      if (doc.pageIds[0]) db.getPage(doc.pageIds[0]).then((p) => p && bindThumb(li.querySelector('img'), p));
    }
  }

  el.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const row = e.target.closest('.doc-row');
    if (act === 'settings') return openSettings(refresh);
    if (act === 'camera') return openCamera({});
    if (act === 'import') return el.querySelector('[data-role=import]').click();
    if (act === 'hide-hint') { settings.hideInstallHint = true; el.querySelector('.install-hint').hidden = true; return; }
    if (act === 'doc-more' && row) {
      const id = row.dataset.id;
      const choice = await actionSheet(null, [
        { label: '名前を変更', icon: 'edit', value: 'rename' },
        { label: 'PDFを作成', icon: 'pdf', value: 'pdf' },
        { label: '削除', icon: 'trash', value: 'delete', danger: true },
      ]);
      if (choice === 'rename' && await renameDoc(id)) refresh();
      if (choice === 'pdf') exportPdf(id);
      if (choice === 'delete' && await deleteDoc(id)) refresh();
      return;
    }
    if (row) openDoc(row.dataset.id);
  });

  el.querySelector('[data-role=import]').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    const doc = await importIntoDoc(null, files);
    if (doc) openDoc(doc.id);
  });

  return { el, refresh };
}

/* ------------------------------------------------------------------ */
/* 書類画面                                                             */
/* ------------------------------------------------------------------ */

function docScreen(docId) {
  let doc = null;
  let pages = [];
  let reorder = false;
  const el = h(`<section class="screen doc">
    <header class="appbar">
      <button class="icon-btn" data-act="back" aria-label="戻る">${icon('back')}</button>
      <button class="title-btn" data-act="rename"><span class="t"></span>${icon('edit', 'sm')}</button>
      <button class="text-btn" data-act="reorder">並べ替え</button>
    </header>
    <main class="content"><div class="page-grid"></div><p class="muted center empty-pages" hidden>ページがありません。「追加」から撮影してください。</p></main>
    <footer class="bottom-bar">
      <button class="btn ghost" data-act="add">${icon('plus')}<span>追加</span></button>
      <button class="btn ghost square" data-act="more" aria-label="その他">${icon('more')}</button>
      <button class="btn primary grow" data-act="pdf">${icon('pdf')}<span>PDFを作成</span></button>
    </footer>
    <input type="file" accept="image/*" multiple hidden data-role="import">
    <input type="file" accept="image/*" capture="environment" hidden data-role="native">
  </section>`);
  const grid = el.querySelector('.page-grid');

  async function refresh() {
    doc = await db.getDoc(docId);
    if (!doc) return;
    pages = await db.getPages(doc);
    el.querySelector('.t').textContent = doc.title;
    if (pages.length < 2 && reorder) reorder = false;
    const rb = el.querySelector('[data-act=reorder]');
    rb.textContent = reorder ? '完了' : '並べ替え';
    rb.hidden = pages.length < 2;
    el.querySelector('.empty-pages').hidden = pages.length > 0;
    el.querySelector('[data-act=pdf]').disabled = !pages.length;
    grid.classList.toggle('reorder', reorder);
    grid.innerHTML = '';
    pages.forEach((p, i) => {
      const card = h(`<div class="page-card" data-id="${p.id}">
        <div class="page-img"><img alt="${i + 1}ページ"></div>
        <span class="page-num">${i + 1}</span>
        ${reorder ? `
          <div class="reorder-ctl">
            <button data-act="mv-l" aria-label="前へ" ${i === 0 ? 'disabled' : ''}>${icon('left')}</button>
            <button data-act="mv-r" aria-label="後へ" ${i === pages.length - 1 ? 'disabled' : ''}>${icon('right')}</button>
          </div>
          <button class="del-badge" data-act="del" aria-label="削除">${icon('close')}</button>` : ''}
      </div>`);
      grid.append(card);
      bindThumb(card.querySelector('img'), p);
    });
  }

  async function move(id, delta) {
    const ids = [...doc.pageIds];
    const i = ids.indexOf(id), j = i + delta;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await db.putDoc({ ...doc, pageIds: ids });
    refresh();
  }

  el.addEventListener('click', async (e) => {
    const actEl = e.target.closest('[data-act]');
    const act = actEl?.dataset.act;
    const card = e.target.closest('.page-card');
    if (act === 'back') return pop();
    if (act === 'rename') { if (await renameDoc(docId)) refresh(); return; }
    if (act === 'reorder') { reorder = !reorder; refresh(); return; }
    if (act === 'pdf') return exportPdf(docId);
    if (act === 'add') {
      const choice = await actionSheet('ページを追加', [
        { label: 'カメラ（無音）', icon: 'camera', value: 'camera' },
        { label: '純正カメラ（最高画質・シャッター音あり）', icon: 'hd', value: 'native' },
        { label: '写真から', icon: 'image', value: 'import' },
      ]);
      if (choice === 'camera') openCamera({ docId, allowPhoto: false });
      if (choice === 'native') el.querySelector('[data-role=native]').click();
      if (choice === 'import') el.querySelector('[data-role=import]').click();
      return;
    }
    if (act === 'more') {
      const choice = await actionSheet(null, [
        { label: '名前を変更', icon: 'edit', value: 'rename' },
        { label: '書類を削除', icon: 'trash', value: 'delete', danger: true },
      ]);
      if (choice === 'rename' && await renameDoc(docId)) refresh();
      if (choice === 'delete' && await deleteDoc(docId)) pop();
      return;
    }
    if (card && act === 'mv-l') return move(card.dataset.id, -1);
    if (card && act === 'mv-r') return move(card.dataset.id, 1);
    if (card && act === 'del') {
      if (await confirmDialog('このページを削除しますか？', { ok: '削除', danger: true })) {
        await db.deletePage(doc, card.dataset.id);
        refresh();
      }
      return;
    }
    if (card && !reorder) openEditor(docId, card.dataset.id);
  });

  const onFiles = async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    await importIntoDoc(await db.getDoc(docId), files);
    refresh();
  };
  el.querySelector('[data-role=import]').addEventListener('change', onFiles);
  el.querySelector('[data-role=native]').addEventListener('change', onFiles);

  return { el, refresh };
}

/* ------------------------------------------------------------------ */
/* ページ編集画面                                                       */
/* ------------------------------------------------------------------ */

function editorScreen(docId, initialPageId) {
  let pageId = initialPageId;
  let doc, pages, page, idx;
  let token = 0;
  const el = h(`<section class="screen editor">
    <header class="appbar">
      <button class="icon-btn" data-act="back" aria-label="戻る">${icon('back')}</button>
      <div class="appbar-title"></div>
      <button class="icon-btn" data-act="share" aria-label="画像を共有">${icon('share')}</button>
    </header>
    <main class="editor-main">
      <div class="preview">
        <img class="pv" alt="">
        <div class="spinner pv-spin" hidden></div>
        <button class="nav prev" data-act="prev" aria-label="前のページ">${icon('left')}</button>
        <button class="nav next" data-act="next" aria-label="次のページ">${icon('right')}</button>
      </div>
      <div class="filters">${FILTERS.map((f) => `<button class="filter" data-filter="${f.id}"><span class="fimg"><img alt=""></span><span class="flabel">${f.label}</span></button>`).join('')}</div>
      <div class="tools">
        <button class="tool" data-act="rotl">${icon('rotl')}<span>左に回転</span></button>
        <button class="tool" data-act="rotr">${icon('rotr')}<span>右に回転</span></button>
        <button class="tool" data-act="crop">${icon('crop')}<span>トリミング</span></button>
        <button class="tool danger" data-act="delete">${icon('trash')}<span>削除</span></button>
      </div>
    </main>
  </section>`);
  const pv = el.querySelector('.pv');
  const spin = el.querySelector('.pv-spin');

  async function refresh() {
    doc = await db.getDoc(docId);
    if (!doc) return;
    pages = await db.getPages(doc);
    if (!pages.length) { pop(); return; }
    idx = pages.findIndex((p) => p.id === pageId);
    if (idx < 0) idx = 0;
    page = pages[idx];
    pageId = page.id;
    el.querySelector('.appbar-title').textContent = `${idx + 1} / ${pages.length}`;
    el.querySelector('[data-act=prev]').hidden = idx === 0;
    el.querySelector('[data-act=next]').hidden = idx === pages.length - 1;
    el.querySelectorAll('.filter').forEach((b) => b.classList.toggle('on', b.dataset.filter === page.filter));

    const my = ++token;
    const tu = thumbUrl(page);
    if (tu) pv.src = tu;
    spin.hidden = false;
    try {
      const url = await previewUrl(page, page.filter, 1800);
      if (my !== token) return;
      pv.src = url;
    } catch (e) {
      console.error(e);
      toast('表示に失敗しました');
    } finally {
      if (my === token) spin.hidden = true;
    }
    for (const f of FILTERS) {
      const img = el.querySelector(`.filter[data-filter="${f.id}"] img`);
      previewUrl(page, f.id, 260).then((u) => { if (my === token) img.src = u; }).catch(() => {});
    }
  }

  async function update(patch) {
    page = { ...(await db.getPage(pageId)), ...patch };
    await db.putPage(page);
    ensureThumb(page).catch(() => {});
    refresh();
  }

  el.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const fb = e.target.closest('.filter');
    if (fb && page && fb.dataset.filter !== page.filter) return update({ filter: fb.dataset.filter });
    if (!act || !page) { if (act === 'back') pop(); return; }
    if (act === 'back') return pop();
    if (act === 'prev' && idx > 0) { pageId = pages[idx - 1].id; return refresh(); }
    if (act === 'next' && idx < pages.length - 1) { pageId = pages[idx + 1].id; return refresh(); }
    if (act === 'rotl') return update({ rotation: (page.rotation + 3) % 4 });
    if (act === 'rotr') return update({ rotation: (page.rotation + 1) % 4 });
    if (act === 'crop') return openCrop(pageId);
    if (act === 'share') return sharePageImage(page, `${doc.title}_${idx + 1}`);
    if (act === 'delete') {
      if (await confirmDialog('このページを削除しますか？', { ok: '削除', danger: true })) {
        const nextId = pages[idx + 1]?.id || pages[idx - 1]?.id;
        await db.deletePage(doc, pageId);
        if (!nextId) return pop();
        pageId = nextId;
        refresh();
      }
    }
  });

  // 左右スワイプでページ移動
  let sx = null, sy = 0;
  const pvBox = el.querySelector('.preview');
  pvBox.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  pvBox.addEventListener('touchend', (e) => {
    if (sx === null) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    sx = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (dx < 0 && idx < pages.length - 1) { pageId = pages[idx + 1].id; refresh(); }
      if (dx > 0 && idx > 0) { pageId = pages[idx - 1].id; refresh(); }
    }
  });

  return { el, refresh };
}

/* ------------------------------------------------------------------ */
/* トリミング画面（四隅・辺のドラッグ＋ルーペ）                          */
/* ------------------------------------------------------------------ */

function cropScreen(pageId) {
  let page = null, bmp = null, disp = null;
  let quad = FULL_QUAD.map((c) => ({ ...c }));
  let rect = { x: 0, y: 0, w: 1, h: 1 };
  let dpr = 1, active = null, dragStart = null, startQuad = null, finger = null;

  const el = h(`<section class="screen crop">
    <header class="appbar dark">
      <button class="text-btn" data-act="cancel">キャンセル</button>
      <div class="appbar-title">トリミング</div>
      <button class="text-btn strong" data-act="done">完了</button>
    </header>
    <main class="crop-main"><canvas></canvas><div class="spinner crop-spin"></div></main>
    <footer class="bottom-bar dark">
      <button class="btn ghost-dark" data-act="full">${icon('scan')}<span>全体</span></button>
      <button class="btn ghost-dark" data-act="auto">${icon('lens')}<span>自動検出</span></button>
    </footer>
  </section>`);
  const main = el.querySelector('.crop-main');
  const canvas = el.querySelector('canvas');
  const ctx = canvas.getContext('2d');

  function layout() {
    if (!bmp) return;
    dpr = window.devicePixelRatio || 1;
    const cw = main.clientWidth, ch = main.clientHeight;
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    canvas.style.width = cw + 'px';
    canvas.style.height = ch + 'px';
    rect = containRect(bmp.width, bmp.height, cw, ch, 28);
    disp = document.createElement('canvas');
    disp.width = Math.round(rect.w * dpr);
    disp.height = Math.round(rect.h * dpr);
    const dctx = disp.getContext('2d');
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(bmp, 0, 0, disp.width, disp.height);
    draw();
  }

  const toView = (c) => ({ x: rect.x + c.x * rect.w, y: rect.y + c.y * rect.h });
  const toNorm = (p) => ({ x: Math.min(1, Math.max(0, (p.x - rect.x) / rect.w)), y: Math.min(1, Math.max(0, (p.y - rect.y) / rect.h)) });
  const handles = () => {
    const c = quad.map(toView);
    const mids = [0, 1, 2, 3].map((i) => ({ x: (c[i].x + c[(i + 1) % 4].x) / 2, y: (c[i].y + c[(i + 1) % 4].y) / 2 }));
    return { c, mids };
  };

  function draw() {
    if (!disp) return;
    const W = canvas.width, H = canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.scale(dpr, dpr);
    ctx.drawImage(disp, rect.x, rect.y, rect.w, rect.h);
    const { c, mids } = handles();
    // 外側を暗く
    ctx.beginPath();
    ctx.rect(0, 0, W / dpr, H / dpr);
    ctx.moveTo(c[0].x, c[0].y);
    for (let i = 3; i >= 0; i--) ctx.lineTo(c[i].x, c[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fill('evenodd');
    ctx.beginPath();
    c.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#3d8bff';
    ctx.stroke();
    mids.forEach((m, i) => {
      const a = c[i], b = c[(i + 1) % 4];
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      ctx.save();
      ctx.translate(m.x, m.y);
      ctx.rotate(ang);
      ctx.fillStyle = active === `m${i}` ? '#3d8bff' : '#fff';
      roundRect(ctx, -14, -4, 28, 8, 4);
      ctx.fill();
      ctx.restore();
    });
    c.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
      ctx.fillStyle = active === `c${i}` ? '#3d8bff' : '#fff';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#3d8bff';
      ctx.stroke();
    });
    if (active && finger) drawLoupe();
  }

  function drawLoupe() {
    const R = 62, zoom = 3;
    // 指で隠れないよう反対側の上部に表示
    const lx = finger.x < rect.x + rect.w / 2 ? (canvas.width / dpr) - R - 16 : R + 16;
    const ly = R + 16;
    let target;
    if (active.startsWith('c')) target = toView(quad[+active[1]]);
    else { const i = +active[1]; const a = toView(quad[i]), b = toView(quad[(i + 1) % 4]); target = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    const n = toNorm(target);
    const srcPerView = bmp.width / rect.w;
    const srcR = (R / zoom) * srcPerView;
    ctx.save();
    ctx.beginPath();
    ctx.arc(lx, ly, R, 0, Math.PI * 2);
    ctx.fillStyle = '#000';
    ctx.fill();
    ctx.clip();
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, n.x * bmp.width - srcR, n.y * bmp.height - srcR, srcR * 2, srcR * 2, lx - R, ly - R, R * 2, R * 2);
    // ルーペ内に枠線も描く
    ctx.translate(lx - target.x * zoom, ly - target.y * zoom);
    ctx.scale(zoom, zoom);
    ctx.beginPath();
    quad.map(toView).forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.lineWidth = 1.5 / zoom;
    ctx.strokeStyle = '#3d8bff';
    ctx.stroke();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(lx, ly, R, 0, Math.PI * 2);
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(lx - 10, ly); ctx.lineTo(lx + 10, ly);
    ctx.moveTo(lx, ly - 10); ctx.lineTo(lx, ly + 10);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#3d8bff';
    ctx.stroke();
  }

  const pt = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  canvas.addEventListener('pointerdown', (e) => {
    if (!bmp) return;
    const p = pt(e);
    const { c, mids } = handles();
    let best = null, bd = 34;
    c.forEach((q, i) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bd) { bd = d; best = `c${i}`; } });
    if (!best) mids.forEach((q, i) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d < 30) { if (d < bd) { bd = d; best = `m${i}`; } } });
    if (!best) return;
    active = best;
    dragStart = p;
    finger = p;
    startQuad = quad.map((q) => ({ ...q }));
    canvas.setPointerCapture(e.pointerId);
    draw();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!active) return;
    const p = pt(e);
    finger = p;
    if (active[0] === 'c') {
      quad[+active[1]] = toNorm(p);
    } else {
      const i = +active[1], j = (i + 1) % 4;
      const dx = (p.x - dragStart.x) / rect.w, dy = (p.y - dragStart.y) / rect.h;
      const clamp = (v) => Math.min(1, Math.max(0, v));
      quad[i] = { x: clamp(startQuad[i].x + dx), y: clamp(startQuad[i].y + dy) };
      quad[j] = { x: clamp(startQuad[j].x + dx), y: clamp(startQuad[j].y + dy) };
    }
    draw();
  });
  const end = () => { active = null; finger = null; draw(); };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  el.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return pop();
    if (act === 'full') { quad = FULL_QUAD.map((c) => ({ ...c })); draw(); return; }
    if (act === 'auto' && page) {
      const prog = progressOverlay('検出中…');
      try {
        const c = document.createElement('canvas');
        const s = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
        c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
        const cctx = c.getContext('2d', { willReadFrequently: true });
        cctx.drawImage(bmp, 0, 0, c.width, c.height);
        const q = await detectSafe(cctx.getImageData(0, 0, c.width, c.height));
        if (q) { quad = q; draw(); } else toast('書類を検出できませんでした');
      } finally { prog.close(); }
      return;
    }
    if (act === 'done' && page) {
      if (!isConvexQuad(quad)) { toast('四隅の形が正しくありません'); return; }
      const fresh = await db.getPage(pageId);
      const isFull = quadDist(quad, FULL_QUAD) < 0.002;
      await db.putPage({ ...fresh, quad: isFull ? null : quad });
      ensureThumb({ ...fresh, quad: isFull ? null : quad }).catch(() => {});
      pop();
    }
  });

  const onResize = () => layout();
  return {
    el,
    async onShow() {
      page = await db.getPage(pageId);
      if (!page) return pop();
      quad = (page.quad || FULL_QUAD).map((c) => ({ ...c }));
      bmp = await createImageBitmap(page.blob);
      el.querySelector('.crop-spin').remove();
      window.addEventListener('resize', onResize);
      requestAnimationFrame(layout);
    },
    onClose() {
      window.removeEventListener('resize', onResize);
      bmp?.close?.();
    },
  };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ------------------------------------------------------------------ */
/* カメラ画面                                                           */
/* ------------------------------------------------------------------ */

function cameraScreen({ docId = null, allowPhoto = true } = {}) {
  let mode = allowPhoto ? settings.lastMode : 'doc';
  if (mode !== 'doc' && mode !== 'photo') mode = 'doc';
  const batch = [];
  const photos = [];

  const el = h(`<section class="screen camera">
    <div class="cam-stage">
      <video playsinline muted autoplay></video>
      <canvas class="cam-overlay"></canvas>
      <div class="cam-flash"></div>
      <div class="cam-focus"></div>
      <div class="cam-status"></div>
    </div>
    <header class="cam-top">
      <button class="cam-btn" data-act="close" aria-label="閉じる">${icon('close')}</button>
      <span class="cam-res"></span>
      <span class="spacer"></span>
      <button class="cam-btn" data-act="lens" aria-label="レンズ" hidden>${icon('lens')}</button>
      <button class="cam-btn" data-act="torch" aria-label="ライト" hidden>${icon('torch')}</button>
      <button class="cam-pill" data-act="auto">自動</button>
    </header>
    <div class="cam-zoom" hidden></div>
    <footer class="cam-bottom">
      <div class="cam-modes" ${allowPhoto ? '' : 'hidden'}>
        <button data-mode="doc">書類</button><button data-mode="photo">写真</button>
      </div>
      <div class="cam-row">
        <button class="cam-thumb" data-act="review" aria-label="撮影したもの"><img alt=""><span class="cam-count"></span></button>
        <button class="shutter" data-act="shutter" aria-label="撮影"><span></span></button>
        <button class="cam-done" data-act="done">完了</button>
      </div>
      <div class="cam-extra">
        <button class="cam-link" data-act="native">${icon('hd')}<span>純正カメラで最高画質</span></button>
        <button class="cam-link" data-act="import">${icon('image')}<span>写真から</span></button>
      </div>
    </footer>
    <input type="file" accept="image/*" capture="environment" hidden data-role="native">
    <input type="file" accept="image/*" multiple hidden data-role="import">
  </section>`);

  const $ = (s) => el.querySelector(s);
  const video = $('video');
  const cam = new Camera(video);
  const overlay = $('.cam-overlay');
  const octx = overlay.getContext('2d');
  const probe = document.createElement('canvas');
  const stage = $('.cam-stage');

  let running = false, starting = false, detecting = false, capturing = false;
  let liveQuad = null, shownQuad = null, missCount = 0;
  let stableAnchor = null, stableSince = 0, lockedQuad = null, autoProgress = 0;
  let torchOn = false, wakeLock = null, closed = false;
  let batchThumbUrl = null, photoThumbUrl = null;

  const setStatus = (t, isError = false) => {
    const s = $('.cam-status');
    s.textContent = t;
    s.hidden = !t;
    s.classList.toggle('error', isError);
  };

  async function start() {
    if (running || starting || closed) return;
    starting = true;
    setStatus('カメラを起動中…');
    processor.warmUpDetector();
    try {
      const res = await cam.open(settings.deviceId || undefined);
      if (closed) { cam.close(); return; }
      running = true;
      const mp = (res.width * res.height) / 1e6;
      $('.cam-res').textContent = `${Math.max(res.width, res.height)}×${Math.min(res.width, res.height)} · ${mp.toFixed(1)}MP`;
      updateControls();
      updateStatus();
      loop();
      try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 無視 */ }
      Camera.listBackCameras().then((cams) => { $('[data-act=lens]').hidden = cams.length < 2; }).catch(() => {});
    } catch (e) {
      console.error(e);
      const denied = e.name === 'NotAllowedError' || e.name === 'SecurityError';
      setStatus(denied
        ? 'カメラへのアクセスが許可されていません。設定アプリ → Safari → カメラ で「許可」にしてから、画面をタップしてください。'
        : `カメラを起動できませんでした（${e.message}）。画面をタップすると再試行します。`, true);
    } finally {
      starting = false;
    }
  }

  function stop() {
    running = false;
    cam.close();
    torchOn = false;
    wakeLock?.release?.().catch(() => {});
    wakeLock = null;
  }

  function loop() {
    if (!running) return;
    if (mode === 'doc' && !detecting && !capturing && video.readyState >= 2) {
      const data = cam.grabSmall(480, probe);
      if (data) {
        detecting = true;
        processor.detect(data).then(onDetect, () => {}).finally(() => { detecting = false; });
      }
    }
    setTimeout(loop, 70);
  }

  function onDetect(res) {
    if (!running || mode !== 'doc') return;
    if (res?.quad) {
      missCount = 0;
      liveQuad = res.quad;
      evaluateAuto(res.quad);
    } else if (++missCount >= 3) {
      liveQuad = null;
      stableAnchor = null;
      autoProgress = 0;
      lockedQuad = null;
    }
    updateStatus();
  }

  function evaluateAuto(q) {
    if (lockedQuad) {
      if (quadDist(q, lockedQuad) > 0.12) lockedQuad = null;
      else { autoProgress = 0; return; }
    }
    if (!settings.autoCapture || capturing) { autoProgress = 0; stableAnchor = null; return; }
    const now = performance.now();
    if (stableAnchor && quadDist(q, stableAnchor) < 0.025) {
      autoProgress = Math.min(1, (now - stableSince) / 1100);
      if (autoProgress >= 1) {
        stableAnchor = null;
        autoProgress = 0;
        lockedQuad = q;
        capture();
      }
    } else {
      stableAnchor = q;
      stableSince = now;
      autoProgress = 0;
    }
  }

  function updateStatus() {
    if (!running) return;
    if (mode !== 'doc') return setStatus('');
    if (capturing) return setStatus('撮影中…');
    if (lockedQuad) return setStatus('撮影しました。次のページをどうぞ');
    if (!liveQuad) return setStatus('書類を画面に収めてください');
    setStatus(settings.autoCapture ? 'そのまま動かさないでください…' : 'シャッターを押してください');
  }

  function draw() {
    if (closed) return;
    requestAnimationFrame(draw);
    const r = stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
    if (overlay.width !== W || overlay.height !== H) { overlay.width = W; overlay.height = H; }
    octx.clearRect(0, 0, W, H);
    const vr = containRect(video.videoWidth, video.videoHeight, r.width, r.height);
    // プレビューをキャンバスに描画（iOS の PWA で <video> が黒く表示される問題の対策）
    if (running && video.videoWidth && video.readyState >= 2) {
      try { octx.drawImage(video, vr.x * dpr, vr.y * dpr, vr.w * dpr, vr.h * dpr); } catch { /* 無視 */ }
    }
    if (mode !== 'doc' || !liveQuad || !video.videoWidth) { shownQuad = null; return; }
    shownQuad = shownQuad && quadDist(shownQuad, liveQuad) < 0.15 ? lerpQuad(shownQuad, liveQuad, 0.35) : liveQuad;
    const pts = shownQuad.map((c) => ({ x: (vr.x + c.x * vr.w) * dpr, y: (vr.y + c.y * vr.h) * dpr }));
    octx.beginPath();
    pts.forEach((p, i) => (i ? octx.lineTo(p.x, p.y) : octx.moveTo(p.x, p.y)));
    octx.closePath();
    octx.fillStyle = lockedQuad ? 'rgba(52,199,89,0.22)' : 'rgba(255,196,0,0.2)';
    octx.fill();
    octx.lineJoin = 'round';
    octx.lineWidth = 3 * dpr;
    octx.strokeStyle = lockedQuad ? '#34c759' : '#ffc400';
    octx.stroke();
    if (autoProgress > 0) {
      const cx = pts.reduce((s, p) => s + p.x, 0) / 4, cy = pts.reduce((s, p) => s + p.y, 0) / 4;
      octx.beginPath();
      octx.arc(cx, cy, 28 * dpr, 0, Math.PI * 2);
      octx.fillStyle = 'rgba(0,0,0,0.35)';
      octx.fill();
      octx.beginPath();
      octx.arc(cx, cy, 28 * dpr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * autoProgress);
      octx.lineWidth = 5 * dpr;
      octx.strokeStyle = '#fff';
      octx.lineCap = 'round';
      octx.stroke();
    }
  }

  function flash() {
    const f = $('.cam-flash');
    f.classList.remove('go');
    void f.offsetWidth;
    f.classList.add('go');
    navigator.vibrate?.(25);
  }

  async function capture() {
    if (capturing || !running) return;
    capturing = true;
    updateStatus();
    flash();
    try {
      const shot = await cam.captureBest(4, 0.95);
      if (mode === 'doc') {
        let quad = await detectSafe(shot.detectData);
        if (!quad && liveQuad) quad = liveQuad;
        batch.push({ blob: shot.blob, width: shot.width, height: shot.height, quad });
        updateBatchThumb();
      } else {
        const file = new File([shot.blob], `IMG_${stamp()}.jpg`, { type: 'image/jpeg' });
        photos.push(file);
        setPhotoThumb(file);
      }
    } catch (e) {
      console.error(e);
      toast('撮影に失敗しました: ' + e.message);
    } finally {
      capturing = false;
      updateControls();
      updateStatus();
    }
  }

  function updateBatchThumb() {
    const last = batch.at(-1);
    if (!last) return;
    processor.render({ blob: last.blob, quad: last.quad, filter: settings.defaultFilter, rotation: 0, maxSide: 200, out: 'jpeg', quality: 0.8, fast: true, learn: true })
      .then((r) => {
        if (batchThumbUrl) URL.revokeObjectURL(batchThumbUrl);
        batchThumbUrl = URL.createObjectURL(r.blob);
        if (mode === 'doc') $('.cam-thumb img').src = batchThumbUrl;
      }).catch(() => {});
  }

  function setPhotoThumb(file) {
    if (photoThumbUrl) URL.revokeObjectURL(photoThumbUrl);
    photoThumbUrl = URL.createObjectURL(file);
    if (mode === 'photo') $('.cam-thumb img').src = photoThumbUrl;
  }

  function updateControls() {
    el.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    el.classList.toggle('photo-mode', mode === 'photo');
    const auto = $('[data-act=auto]');
    auto.hidden = mode !== 'doc';
    auto.textContent = settings.autoCapture ? '自動' : '手動';
    auto.classList.toggle('on', settings.autoCapture);
    const n = mode === 'doc' ? batch.length : photos.length;
    const done = $('[data-act=done]');
    done.hidden = n === 0;
    done.textContent = mode === 'doc' ? `完了 (${n})` : `保存 (${n})`;
    const thumb = $('.cam-thumb');
    thumb.classList.toggle('empty', n === 0);
    $('.cam-count').textContent = n || '';
    const url = mode === 'doc' ? batchThumbUrl : photoThumbUrl;
    if (url && n) $('.cam-thumb img').src = url; else $('.cam-thumb img').removeAttribute('src');
    $('[data-act=torch]').hidden = !cam.hasTorch;
    $('[data-act=torch]').classList.toggle('on', torchOn);
    const z = cam.zoomRange;
    const zoomEl = $('.cam-zoom');
    zoomEl.hidden = !z;
    if (z) zoomEl.textContent = `${(cam.zoom / z.min).toFixed(1)}×`;
    // 書類が溜まっている時は写真モードへの切替を無効化（混乱防止）
    el.querySelector('[data-mode=photo]').disabled = mode === 'doc' && batch.length > 0;
    el.querySelector('[data-mode=doc]').disabled = mode === 'photo' && photos.length > 0;
  }

  async function finishDoc({ navigate = true } = {}) {
    if (!batch.length) return;
    const caps = batch.splice(0);
    const prog = navigate ? progressOverlay('保存中…') : null;
    try {
      let doc = docId ? await db.getDoc(docId) : null;
      if (!doc) doc = await createDoc();
      doc = await db.addPages(doc, caps.map((c) => newPage(doc.id, c)));
      if (!navigate) { toast('撮影したページを保存しました'); return; }
      prog.close();
      if (docId) pop(); else replaceTop(docScreen(doc.id));
    } catch (e) {
      console.error(e);
      prog?.close();
      batch.unshift(...caps);
      toast('保存に失敗しました: ' + e.message);
    }
  }

  function savePhotos() {
    if (!photos.length) return;
    const files = [...photos];
    if (navigator.canShare?.({ files })) {
      navigator.share({ files }).then(() => {
        photos.length = 0;
        toast('共有メニューで保存しました');
        updateControls();
      }).catch((e) => { if (e.name !== 'AbortError') toast('共有できませんでした: ' + e.message); });
    } else {
      files.forEach(downloadFile);
      photos.length = 0;
      updateControls();
    }
  }

  async function review() {
    const items = mode === 'doc' ? batch : photos;
    if (!items.length) return;
    const c = h(`<div class="review"><h2>${mode === 'doc' ? '撮影したページ' : '撮影した写真'}</h2><div class="review-grid"></div>
      ${mode === 'photo' ? '<p class="muted small">「保存」を押して、共有メニューの「画像を保存」を選ぶと写真アプリに保存されます。</p>' : ''}</div>`);
    const grid = c.querySelector('.review-grid');
    const urls = [];
    const s = sheet(c, { onClose: () => urls.forEach((u) => URL.revokeObjectURL(u)) });
    const renderGrid = () => {
      grid.innerHTML = '';
      items.forEach((it, i) => {
        const cell = h(`<div class="review-cell"><img alt=""><button class="del-badge" aria-label="削除">${icon('close')}</button></div>`);
        const img = cell.querySelector('img');
        if (mode === 'doc') {
          processor.render({ blob: it.blob, quad: it.quad, filter: settings.defaultFilter, rotation: 0, maxSide: 300, out: 'jpeg', quality: 0.8, fast: true })
            .then((r) => { const u = URL.createObjectURL(r.blob); urls.push(u); img.src = u; }).catch(() => {});
        } else {
          const u = URL.createObjectURL(it); urls.push(u); img.src = u;
        }
        cell.querySelector('button').onclick = () => {
          items.splice(i, 1);
          if (mode === 'doc') { if (batch.length) updateBatchThumb(); else { batchThumbUrl = null; } }
          else if (photos.length) setPhotoThumb(photos.at(-1)); else photoThumbUrl = null;
          updateControls();
          if (!items.length) s.close(); else renderGrid();
        };
        grid.append(cell);
      });
    };
    renderGrid();
  }

  async function chooseLens() {
    const cams = await Camera.listBackCameras();
    const cur = cam.deviceId;
    const choice = await actionSheet('カメラ（レンズ）', [
      { label: '自動', value: '' },
      ...cams.map((c, i) => ({ label: `${c.label || `カメラ ${i + 1}`}${c.deviceId === cur && settings.deviceId ? '  ✓' : ''}`, value: c.deviceId })),
    ]);
    if (choice === null) return;
    settings.deviceId = choice;
    stop();
    start();
  }

  async function close() {
    if (batch.length) {
      const ch = await actionSheet(`撮影した${batch.length}ページ`, [
        { label: '保存して閉じる', value: 'save' },
        { label: '破棄して閉じる', value: 'discard', danger: true },
      ]);
      if (ch === 'save') return finishDoc();
      if (ch !== 'discard') return;
      batch.length = 0;
    } else if (photos.length) {
      const ok = await confirmDialog(`保存していない写真が${photos.length}枚あります`, { ok: '破棄して閉じる', danger: true, detail: '「保存」から写真アプリに保存できます。' });
      if (!ok) return;
      photos.length = 0;
    }
    pop();
  }

  function useNativeCamera() {
    stop();
    setStatus('純正カメラから戻ったら画面をタップしてください');
    const input = $('[data-role=native]');
    const resume = () => {
      window.removeEventListener('focus', resume);
      setTimeout(() => { if (!running && !closed) start(); }, 400);
    };
    window.addEventListener('focus', resume);
    input.click();
  }

  async function onNativeFiles(files) {
    if (!files.length) { start(); return; }
    const prog = progressOverlay('読み込み中…');
    try {
      if (mode === 'doc') {
        const caps = await filesToCaptures(files, prog);
        batch.push(...caps);
        updateBatchThumb();
      } else {
        // 写真モードは元ファイル（純正カメラの最高画質）をそのまま保持
        files.forEach((f) => photos.push(f));
        setPhotoThumb(files.at(-1));
      }
    } catch (e) {
      toast('読み込みに失敗しました: ' + e.message);
    } finally {
      prog.close();
      updateControls();
      start();
    }
  }

  // ---- イベント ----
  el.addEventListener('click', (e) => {
    const modeBtn = e.target.closest('[data-mode]');
    if (modeBtn && !modeBtn.disabled) {
      mode = modeBtn.dataset.mode;
      settings.lastMode = mode;
      liveQuad = null; lockedQuad = null; stableAnchor = null; autoProgress = 0;
      updateControls();
      updateStatus();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') return close();
    if (act === 'shutter') return capture();
    if (act === 'done') return mode === 'doc' ? finishDoc() : savePhotos();
    if (act === 'review') return review();
    if (act === 'lens') return chooseLens();
    if (act === 'native') return useNativeCamera();
    if (act === 'import') return $('[data-role=import]').click();
    if (act === 'torch') { torchOn = !torchOn; cam.setTorch(torchOn); updateControls(); return; }
    if (act === 'auto') {
      settings.autoCapture = !settings.autoCapture;
      lockedQuad = null; stableAnchor = null; autoProgress = 0;
      updateControls(); updateStatus();
      toast(settings.autoCapture ? '自動撮影オン' : '自動撮影オフ（シャッターで撮影）', 1400);
    }
  });

  $('[data-role=native]').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; onNativeFiles(f); });
  $('[data-role=import]').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; if (f.length) onNativeFiles(f); });

  // タップでピント合わせ / ピンチでズーム
  const pointers = new Map();
  let pinchStart = null, tapStart = null;
  stage.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) tapStart = { x: e.clientX, y: e.clientY, t: performance.now() };
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchStart = { d: Math.hypot(a.x - b.x, a.y - b.y), z: cam.zoom };
      tapStart = null;
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinchStart && pointers.size === 2 && cam.zoomRange) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      cam.setZoom(pinchStart.z * (d / pinchStart.d)).then(updateControls);
    }
  });
  const endPointer = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchStart = null;
    if (tapStart && e.type === 'pointerup' && Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) < 10) {
      if (!running) { start(); tapStart = null; return; }
      const r = stage.getBoundingClientRect();
      const vr = containRect(video.videoWidth, video.videoHeight, r.width, r.height);
      const nx = (e.clientX - r.left - vr.x) / vr.w, ny = (e.clientY - r.top - vr.y) / vr.h;
      if (nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1) {
        cam.focusAt(nx, ny);
        const f = $('.cam-focus');
        f.style.left = `${e.clientX - r.left}px`;
        f.style.top = `${e.clientY - r.top}px`;
        f.classList.remove('go');
        void f.offsetWidth;
        f.classList.add('go');
      }
    }
    tapStart = null;
  };
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  const onVisibility = () => {
    if (document.hidden) stop();
    else if (stack.at(-1)?.el === el) start();
  };

  return {
    el,
    onShow() {
      updateControls();
      document.addEventListener('visibilitychange', onVisibility);
      requestAnimationFrame(draw);
      start();
    },
    onClose() {
      closed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
      // 戻るジェスチャー等で閉じられた場合も撮影済みページは失わない
      if (batch.length) finishDoc({ navigate: false });
      if (batchThumbUrl) URL.revokeObjectURL(batchThumbUrl);
      if (photoThumbUrl) URL.revokeObjectURL(photoThumbUrl);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 設定・バックアップ                                                   */
/* ------------------------------------------------------------------ */

async function openSettings(onChange) {
  const c = h(`<div class="settings">
    <h2>設定</h2>
    <label class="row"><span>標準のフィルター</span>
      <select data-k="defaultFilter">${FILTERS.map((f) => `<option value="${f.id}">${f.label}</option>`).join('')}</select></label>
    <label class="row"><span>書類の自動撮影</span><input type="checkbox" class="switch" data-k="autoCapture"></label>
    <div class="row"><span>使用容量</span><span class="muted storage">計算中…</span></div>
    <div class="row"><span>データの保護</span><span class="muted persist">確認中…</span></div>
    <div class="group-title">バックアップ</div>
    <p class="muted small">Safari の「履歴とWebサイトデータを消去」を行うとスキャンも消えます。機種変更や念のための保存にバックアップをご利用ください。</p>
    <button class="btn ghost wide" data-act="backup">${icon('download')}<span>バックアップを書き出す</span></button>
    <button class="btn ghost wide" data-act="restore">${icon('share')}<span>バックアップから復元</span></button>
    <input type="file" accept=".zip,application/zip" hidden data-role="restore">
    <p class="muted small center">PocketScan v${VERSION} · データはこの端末の中だけに保存されます</p>
  </div>`);
  const sel = c.querySelector('select');
  sel.value = settings.defaultFilter;
  sel.onchange = () => { settings.defaultFilter = sel.value; };
  const sw = c.querySelector('[data-k=autoCapture]');
  sw.checked = settings.autoCapture;
  sw.onchange = () => { settings.autoCapture = sw.checked; };

  navigator.storage?.estimate?.().then(({ usage, quota }) => {
    c.querySelector('.storage').textContent = `${formatBytes(usage || 0)}${quota ? ` / ${formatBytes(quota)}` : ''}`;
  }).catch(() => { c.querySelector('.storage').textContent = '不明'; });
  const persistEl = c.querySelector('.persist');
  const showPersist = (p) => { persistEl.textContent = p ? '保護されています' : (isStandalone() ? '標準' : 'ホーム画面に追加で強化'); };
  navigator.storage?.persisted?.().then(showPersist).catch(() => { persistEl.textContent = '不明'; });

  sheet(c);
  c.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'backup') exportBackup();
    if (act === 'restore') c.querySelector('[data-role=restore]').click();
  });
  c.querySelector('[data-role=restore]').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) { await restoreBackup(f); onChange?.(); }
  });
}

async function exportBackup() {
  const prog = progressOverlay('バックアップを作成中…');
  try {
    const docs = await db.listDocs();
    const pages = await db.allPages();
    const files = {};
    const meta = { app: 'PocketScan', version: 1, exportedAt: Date.now(), docs, pages: [] };
    for (const p of pages) {
      const name = `pages/${p.id}.jpg`;
      files[name] = [new Uint8Array(await p.blob.arrayBuffer()), { level: 0 }];
      const { blob, thumb, ...rest } = p;
      meta.pages.push({ ...rest, file: name });
    }
    files['backup.json'] = window.fflate.strToU8(JSON.stringify(meta));
    const zip = window.fflate.zipSync(files);
    const file = new File([zip], `PocketScan-backup-${stamp()}.zip`, { type: 'application/zip' });
    prog.close();
    fileReadySheet(file, `${docs.length}件の書類`);
  } catch (e) {
    prog.close();
    console.error(e);
    toast('バックアップに失敗しました: ' + e.message);
  }
}

async function restoreBackup(file) {
  const prog = progressOverlay('復元中…');
  try {
    const entries = window.fflate.unzipSync(new Uint8Array(await file.arrayBuffer()));
    if (!entries['backup.json']) throw new Error('PocketScan のバックアップではありません');
    const meta = JSON.parse(window.fflate.strFromU8(entries['backup.json']));
    const existing = new Set((await db.listDocs()).map((d) => d.id));
    let added = 0;
    for (const doc of meta.docs) {
      if (existing.has(doc.id)) continue;
      for (const p of meta.pages.filter((x) => x.docId === doc.id)) {
        const data = entries[p.file];
        if (!data) continue;
        const { file: _f, ...rest } = p;
        await db.putPage({ ...rest, blob: new Blob([data], { type: 'image/jpeg' }), thumb: null, thumbKey: null });
      }
      await db.putDoc(doc);
      added++;
    }
    toast(added ? `${added}件の書類を復元しました` : '新しい書類はありませんでした');
  } catch (e) {
    console.error(e);
    toast('復元に失敗しました: ' + e.message);
  } finally {
    prog.close();
  }
}

/* ------------------------------------------------------------------ */
/* 起動                                                                 */
/* ------------------------------------------------------------------ */

function init() {
  const home = homeScreen();
  mount(home);
  history.replaceState({ depth: 1 }, '');
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW', e));
  }
  // 画像処理エンジンを先読み（初回だけ数秒かかるため）
  setTimeout(() => processor.warmUpRenderer(), 1200);
}

init();
