// カメラ制御（getUserMedia）
// - 可能な限り高い解像度をリクエストし、実際の能力（getCapabilities）があれば最大まで引き上げる
// - 撮影は映像フレームから行うためシャッター音が鳴らない
// - 連写した数フレームからいちばんシャープな1枚を選ぶ（手ブレ・ピンボケ対策）

const nextFrame = (video) =>
  new Promise((resolve) => {
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => resolve());
    else setTimeout(resolve, 34);
  });

export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.track = null;
    this.caps = {};
    this._full = null;
  }

  static async listBackCameras() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const back = cams.filter((d) => !/front|前面|user|facetime/i.test(d.label));
    return back.length ? back : cams;
  }

  async open(deviceId) {
    this.close();
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('このブラウザはカメラに対応していません');
    const base = { width: { ideal: 4032 }, height: { ideal: 3024 }, frameRate: { ideal: 30 } };
    const videoC = deviceId ? { ...base, deviceId: { exact: deviceId } } : { ...base, facingMode: { ideal: 'environment' } };
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ video: videoC, audio: false });
    } catch (e) {
      if (deviceId && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
        this.stream = await navigator.mediaDevices.getUserMedia({ video: { ...base, facingMode: { ideal: 'environment' } }, audio: false });
      } else {
        throw e;
      }
    }
    this.track = this.stream.getVideoTracks()[0];
    this.caps = this.track.getCapabilities ? this.track.getCapabilities() : {};

    // 能力が分かる場合は最大解像度まで引き上げる
    const c = this.caps;
    if (c.width?.max && c.height?.max) {
      const s = this.track.getSettings();
      if ((s.width || 0) * (s.height || 0) < c.width.max * c.height.max * 0.95) {
        try {
          await this.track.applyConstraints({ width: { ideal: c.width.max }, height: { ideal: c.height.max }, frameRate: { ideal: 30 } });
        } catch { /* 無視 */ }
      }
    }
    if (Array.isArray(c.focusMode) && c.focusMode.includes('continuous')) {
      try { await this.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch { /* 無視 */ }
    }

    const v = this.video;
    v.setAttribute('playsinline', '');
    v.muted = true;
    v.srcObject = this.stream;
    await new Promise((resolve) => {
      if (v.readyState >= 1 && v.videoWidth) resolve();
      else v.onloadedmetadata = () => resolve();
    });
    await v.play().catch(() => {});
    return this.resolution;
  }

  close() {
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.track = null;
    if (this.video) this.video.srcObject = null;
    if (this._full) { this._full.width = this._full.height = 0; this._full = null; }
  }

  get isOpen() { return !!this.track && this.track.readyState === 'live'; }
  get resolution() { return { width: this.video.videoWidth, height: this.video.videoHeight }; }
  get deviceId() { return this.track?.getSettings().deviceId || ''; }
  get hasTorch() { return !!this.caps.torch; }
  get zoomRange() {
    const z = this.caps.zoom;
    return z && z.max > z.min ? z : null;
  }

  async setTorch(on) {
    if (!this.track) return;
    try { await this.track.applyConstraints({ advanced: [{ torch: on }] }); } catch { /* 非対応 */ }
  }

  async setZoom(value) {
    const z = this.zoomRange;
    if (!z || !this.track) return;
    const v = Math.min(z.max, Math.max(z.min, value));
    try { await this.track.applyConstraints({ advanced: [{ zoom: v }] }); } catch { /* 非対応 */ }
  }

  get zoom() { return this.track?.getSettings().zoom ?? 1; }

  /** タップした位置にピント合わせ（対応ブラウザのみ） */
  async focusAt(nx, ny) {
    if (!this.track) return;
    const supported = navigator.mediaDevices.getSupportedConstraints?.() || {};
    if (!supported.pointsOfInterest) return;
    try {
      await this.track.applyConstraints({ advanced: [{ pointsOfInterest: [{ x: nx, y: ny }], focusMode: 'single-shot' }] });
      setTimeout(() => {
        this.track?.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      }, 2500);
    } catch { /* 非対応 */ }
  }

  /** 縮小フレーム（検出用） */
  grabSmall(maxSide, canvas) {
    const v = this.video;
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) return null;
    const s = Math.min(1, maxSide / Math.max(w, h));
    const cw = Math.round(w * s), ch = Math.round(h * s);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, 0, 0, cw, ch);
    return ctx.getImageData(0, 0, cw, ch);
  }

  /**
   * 連写して最もシャープな1枚を高画質JPEGで返す
   * 戻り値: { blob, width, height, detectData(ImageData, 長辺1024) }
   */
  async captureBest(frames = 4, quality = 0.95) {
    const v = this.video;
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) throw new Error('カメラの準備ができていません');
    if (!this._full) this._full = document.createElement('canvas');
    const full = this._full;
    full.width = w; full.height = h;
    const fctx = full.getContext('2d');
    const probe = document.createElement('canvas');
    let best = -1;

    for (let i = 0; i < frames; i++) {
      if (i > 0) await nextFrame(v);
      const score = sharpnessOfVideo(v, probe);
      if (score > best) {
        best = score;
        fctx.drawImage(v, 0, 0, w, h);
      }
    }
    const blob = await new Promise((resolve, reject) =>
      full.toBlob((b) => (b ? resolve(b) : reject(new Error('画像の作成に失敗しました'))), 'image/jpeg', quality));

    // 検出用に縮小
    const s = Math.min(1, 1024 / Math.max(w, h));
    const dc = document.createElement('canvas');
    dc.width = Math.round(w * s); dc.height = Math.round(h * s);
    const dctx = dc.getContext('2d', { willReadFrequently: true });
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(full, 0, 0, dc.width, dc.height);
    const detectData = dctx.getImageData(0, 0, dc.width, dc.height);
    full.width = full.height = 1; // メモリ解放
    return { blob, width: w, height: h, detectData };
  }
}

/** 中央部分のラプラシアン分散（ピントの指標） */
function sharpnessOfVideo(video, canvas) {
  const w = video.videoWidth, h = video.videoHeight;
  const sw = w * 0.6, sh = h * 0.6;
  const scale = 360 / Math.max(sw, sh);
  const cw = Math.round(sw * scale), ch = Math.round(sh * scale);
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, cw, ch);
  const d = ctx.getImageData(0, 0, cw, ch).data;
  const g = new Float32Array(cw * ch);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      const i = y * cw + x;
      const l = g[i - 1] + g[i + 1] + g[i - cw] + g[i + cw] - 4 * g[i];
      sum += l; sum2 += l * l; n++;
    }
  }
  const mean = sum / n;
  return sum2 / n - mean * mean;
}

/**
 * 写真ファイル（純正カメラ・ライブラリ）を正規化
 * - EXIFの向きを反映（<img> 経由でデコード）
 * - 長辺 maxSide に制限（メモリ対策）
 */
export async function normalizeImageFile(file, maxSide = 4096, quality = 0.95) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w0 = img.naturalWidth, h0 = img.naturalHeight;
    const s = Math.min(1, maxSide / Math.max(w0, h0));
    const w = Math.round(w0 * s), h = Math.round(h0 * s);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((resolve, reject) =>
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('画像の変換に失敗しました'))), 'image/jpeg', quality));
    const ds = Math.min(1, 1024 / Math.max(w, h));
    const dc = document.createElement('canvas');
    dc.width = Math.round(w * ds); dc.height = Math.round(h * ds);
    const dctx = dc.getContext('2d', { willReadFrequently: true });
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(c, 0, 0, dc.width, dc.height);
    const detectData = dctx.getImageData(0, 0, dc.width, dc.height);
    c.width = c.height = 1;
    return { blob, width: w, height: h, detectData };
  } finally {
    URL.revokeObjectURL(url);
  }
}
