// 画像処理ワーカーのクライアント。
// 検出用と描画用の2つのワーカーを使い分け、撮影後の重い処理中もリアルタイム検出が止まらないようにする。

class WorkerClient {
  constructor(name) {
    this.name = name;
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
    this.readyPromise = null;
  }

  start() {
    if (this.worker) return this.readyPromise;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { name: this.name });
    this.readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this.worker.onerror = (e) => reject(new Error(e.message || 'worker error'));
    });
    this.worker.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'ready') { this._resolveReady(); return; }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error));
    };
    return this.readyPromise;
  }

  async call(type, payload, transfer = []) {
    this.start();
    await this.readyPromise;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, payload }, transfer);
    });
  }

  get busy() { return this.pending.size > 0; }
}

// 端末カメラの焦点距離（長辺比）を、傾きが十分ある撮影から学習して保存する。
// 片方向だけ傾いた書類の縦横比の推定に使う。
const focal = {
  KEY: 'pocketscan.focal',
  get() {
    try { const v = JSON.parse(localStorage.getItem(this.KEY) || 'null'); return v?.n >= 1 ? v.f : 0.8; } catch { return 0.8; }
  },
  learn(f) {
    if (!(f > 0.35 && f < 4)) return;
    try {
      const v = JSON.parse(localStorage.getItem(this.KEY) || 'null') || { f: 0, n: 0, samples: [] };
      v.samples = [...(v.samples || []), f].slice(-15);
      const s = [...v.samples].sort((a, b) => a - b);
      v.f = s[Math.floor(s.length / 2)]; // 中央値（外れ値に強い）
      v.n = v.samples.length;
      localStorage.setItem(this.KEY, JSON.stringify(v));
    } catch { /* 無視 */ }
  },
};

const detector = new WorkerClient('detector');
const renderer = new WorkerClient('renderer');

// 描画は1件ずつ順番に（メモリ使用量を抑える）
let chain = Promise.resolve();
function queue(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

export const processor = {
  warmUpDetector: () => detector.start(),
  warmUpRenderer: () => renderer.start(),
  get detectorBusy() { return detector.busy; },

  detect(imageData) {
    return detector.call('detect', { imageData }, [imageData.data.buffer]);
  },

  sharpness(imageData) {
    return detector.call('sharpness', { imageData }, [imageData.data.buffer]);
  },

  /** opts: { blob, quad, filter, rotation, maxSide, out, quality, fast } */
  async render(opts) {
    const { learn, ...rest } = opts;
    const r = await queue(() => renderer.call('render', { focalHint: focal.get(), ...rest }));
    if (learn && r && r.fNorm) focal.learn(r.fNorm); // 撮影直後の1回だけ学習に使う
    return r;
  },
};

/** 画像（Blob / ImageBitmap / Canvas）を長辺 maxSide に縮小した ImageData */
export async function toSmallImageData(source, maxSide) {
  const bmp = source instanceof Blob ? await createImageBitmap(source) : source;
  const w = bmp.width || bmp.videoWidth, h = bmp.height || bmp.videoHeight;
  const s = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, cw, ch);
  if (source instanceof Blob) bmp.close();
  return ctx.getImageData(0, 0, cw, ch);
}
