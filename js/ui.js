// UI ヘルパー：DOM生成・アイコン・トースト・シート・確認ダイアログ

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const P = {
  camera: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  more: '<circle cx="5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="19" cy="12" r="1.3" fill="currentColor"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>',
  rotl: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  rotr: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
  share: '<path d="M12 3v13M7 8l5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/>',
  pdf: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 15h8M8 18h5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  torch: '<path d="M8 2h8l-1 6H9z"/><path d="M9 8h6v4l-1.5 2v8h-3v-8L9 12z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  download: '<path d="M12 3v13M7 11l5 5 5-5"/><path d="M5 21h14"/>',
  lens: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>',
  scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/>',
  hd: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9v6M10 9v6M6 12h4M14 9v6h2a3 3 0 0 0 0-6z"/>',
  reorder: '<path d="M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4"/>',
};

export function icon(name, cls = '') {
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ''}</svg>`;
}

let toastTimer;
export function toast(msg, ms = 2200) {
  let el = document.querySelector('.toast');
  if (!el) { el = h('<div class="toast" role="status"></div>'); document.body.append(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

/** 下から出るシート。content は要素。戻り値 { el, close } */
export function sheet(content, { onClose, dark = false } = {}) {
  const back = h(`<div class="sheet-backdrop ${dark ? 'dark' : ''}"><div class="sheet" role="dialog" aria-modal="true"><div class="sheet-grip"></div></div></div>`);
  const box = back.querySelector('.sheet');
  box.append(content);
  document.body.append(back);
  requestAnimationFrame(() => back.classList.add('in'));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    back.classList.remove('in');
    setTimeout(() => back.remove(), 250);
    onClose?.();
  };
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  return { el: box, close };
}

export function actionSheet(title, actions) {
  return new Promise((resolve) => {
    const c = h(`<div class="action-sheet">${title ? `<div class="as-title">${esc(title)}</div>` : ''}</div>`);
    let chosen = null;
    actions.forEach((a, i) => {
      const b = h(`<button class="as-btn ${a.danger ? 'danger' : ''}">${a.icon ? icon(a.icon) : ''}<span>${esc(a.label)}</span></button>`);
      b.onclick = () => { chosen = i; s.close(); };
      c.append(b);
    });
    const cancel = h('<button class="as-btn cancel">キャンセル</button>');
    cancel.onclick = () => s.close();
    c.append(cancel);
    const s = sheet(c, { onClose: () => resolve(chosen === null ? null : actions[chosen].value ?? chosen) });
  });
}

export function confirmDialog(message, { ok = 'OK', danger = false, detail = '' } = {}) {
  return new Promise((resolve) => {
    const back = h(`<div class="dialog-backdrop"><div class="dialog" role="alertdialog">
      <div class="dlg-msg">${esc(message)}</div>${detail ? `<div class="dlg-detail">${esc(detail)}</div>` : ''}
      <div class="dlg-btns"><button class="dlg-btn" data-v="0">キャンセル</button><button class="dlg-btn strong ${danger ? 'danger' : ''}" data-v="1">${esc(ok)}</button></div>
    </div></div>`);
    document.body.append(back);
    requestAnimationFrame(() => back.classList.add('in'));
    back.addEventListener('click', (e) => {
      const b = e.target.closest('[data-v]');
      if (!b) return;
      back.remove();
      resolve(b.dataset.v === '1');
    });
  });
}

export function promptDialog(message, value = '') {
  return new Promise((resolve) => {
    const back = h(`<div class="dialog-backdrop"><form class="dialog">
      <div class="dlg-msg">${esc(message)}</div>
      <input class="dlg-input" type="text" enterkeyhint="done" />
      <div class="dlg-btns"><button type="button" class="dlg-btn" data-v="0">キャンセル</button><button type="submit" class="dlg-btn strong">保存</button></div>
    </form></div>`);
    const input = back.querySelector('input');
    input.value = value;
    document.body.append(back);
    requestAnimationFrame(() => { back.classList.add('in'); input.focus(); input.select(); });
    back.querySelector('[data-v="0"]').onclick = () => { back.remove(); resolve(null); };
    back.querySelector('form').onsubmit = (e) => { e.preventDefault(); back.remove(); resolve(input.value.trim() || null); };
  });
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
