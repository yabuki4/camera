/* PocketScan 画像処理ワーカー（OpenCV.js）
 * - detect : 書類の四隅を検出
 * - render : 台形補正 → 回転 → フィルター → 画像 / PDF用データ
 */
/* global cv, fflate */
importScripts('../vendor/opencv.js', '../vendor/fflate.js');

const ready = new Promise((resolve) => {
  const check = () => (self.cv && self.cv.Mat ? resolve() : setTimeout(check, 25));
  check();
});

ready.then(() => self.postMessage({ type: 'ready' }));

self.onmessage = async (e) => {
  const { id, type, payload } = e.data;
  try {
    await ready;
    let result;
    let transfer = [];
    if (type === 'detect') {
      result = detectImageData(payload.imageData);
    } else if (type === 'render') {
      result = await render(payload);
      if (result.data) transfer = [result.data.buffer];
    } else if (type === 'sharpness') {
      result = sharpness(payload.imageData);
    } else {
      throw new Error('unknown message ' + type);
    }
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};

/* ------------------------------------------------------------------ */
/* 幾何ユーティリティ（座標は左上原点、四隅は TL, TR, BR, BL の順）      */
/* ------------------------------------------------------------------ */

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const odd = (v) => { const n = Math.max(3, Math.round(v)); return n % 2 ? n : n + 1; };

function orderQuad(pts) {
  const bySum = [...pts].sort((a, b) => (a.x + a.y) - (b.x + b.y));
  const byDiff = [...pts].sort((a, b) => (a.x - a.y) - (b.x - b.y));
  const tl = bySum[0], br = bySum[3], bl = byDiff[0], tr = byDiff[3];
  const set = new Set([tl, tr, br, bl]);
  if (set.size === 4) return [tl, tr, br, bl];
  // 退化ケース：重心まわりの角度で並べる
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4, cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  // atan2 は -π..π。左上（-3π/4 付近）から時計回りに
  let start = 0, best = Infinity;
  sorted.forEach((p, i) => { const s = p.x + p.y; if (s < best) { best = s; start = i; } });
  return [0, 1, 2, 3].map((i) => sorted[(start + i) % 4]);
}

function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const p = q[i], n = q[(i + 1) % q.length];
    a += p.x * n.y - n.x * p.y;
  }
  return Math.abs(a) / 2;
}

function validQuad(q, W, H) {
  const minSide = 0.12 * Math.min(W, H);
  for (let i = 0; i < 4; i++) {
    const p = q[(i + 3) % 4], c = q[i], n = q[(i + 1) % 4];
    if (dist(c, n) < minSide) return false;
    const v1 = { x: p.x - c.x, y: p.y - c.y }, v2 = { x: n.x - c.x, y: n.y - c.y };
    const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y));
    const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
    if (ang < 35 || ang > 145) return false;
  }
  return true;
}

/**
 * 透視変形された長方形の本来の縦横比を推定（Zhang & He, "Whiteboard scanning and image enhancement"）
 * q: 画像ピクセル座標の四隅。戻り値：出力サイズ（解像度を落とさない大きさ）
 */
function estimateOutputSize(q, imgW, imgH, focalHint) {
  const measuredW = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  const measuredH = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  const measuredRatio = measuredW / measuredH;
  let ratio = measuredRatio;
  let fNorm = null;

  const u0 = imgW / 2, v0 = imgH / 2;
  const P = (p) => [p.x - u0, p.y - v0, 1];
  const m1 = P(q[0]), m2 = P(q[1]), m3 = P(q[3]), m4 = P(q[2]); // TL, TR, BL, BR
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3);
  const k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
  const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]];
  const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]];
  const maxDim = Math.max(imgW, imgH);
  const ratioWithF = (f2) => Math.sqrt((n2[0] ** 2 + n2[1] ** 2) / f2 + n2[2] ** 2) /
                             Math.sqrt((n3[0] ** 2 + n3[1] ** 2) / f2 + n3[2] ** 2);

  // 1. 2つの消失点から焦点距離を推定（十分に傾いている場合のみ安定）
  let f2 = null;
  const zMag = Math.min(Math.abs(n2[2]) / Math.hypot(n2[0], n2[1]), Math.abs(n3[2]) / Math.hypot(n3[0], n3[1])) * maxDim;
  if (zMag > 0.08) {
    const est = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    if (est > 0) {
      const f = Math.sqrt(est);
      if (f > 0.35 * maxDim && f < 4 * maxDim) { f2 = est; fNorm = f / maxDim; }
    }
  }
  // 2. 推定できない場合（片方向だけの傾きなど）は端末の焦点距離の学習値を使う
  if (f2 === null) f2 = ((focalHint || 0.8) * maxDim) ** 2;
  const r = ratioWithF(f2);
  if (isFinite(r) && r > 0 && r / measuredRatio < 2.2 && measuredRatio / r < 2.2) ratio = r;

  // よくある用紙比率に吸着（A判/B判・レター・名刺・正方形）
  for (const c of [Math.SQRT2, 11 / 8.5, 91 / 55, 1]) {
    if (Math.abs(ratio / c - 1) < 0.025) { ratio = c; break; }
    if (Math.abs(ratio * c - 1) < 0.025) { ratio = 1 / c; break; }
  }
  let w = measuredW, h = w / ratio;
  if (h < measuredH) { h = measuredH; w = h * ratio; }
  return { w: Math.max(8, Math.round(w)), h: Math.max(8, Math.round(h)), ratio, fNorm };
}

/* ------------------------------------------------------------------ */
/* 書類検出                                                            */
/* ------------------------------------------------------------------ */

function medianOf(gray) {
  const hist = new Uint32Array(256);
  const d = gray.data;
  for (let i = 0; i < d.length; i++) hist[d[i]]++;
  let acc = 0;
  const half = d.length / 2;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= half) return v; }
  return 128;
}

function collectQuads(bin, mode, cands, W, H, weight) {
  const contours = new cv.MatVector();
  const hier = new cv.Mat();
  cv.findContours(bin, contours, hier, mode, cv.CHAIN_APPROX_SIMPLE);
  const frameArea = W * H;
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    if (cv.contourArea(c) < 0.06 * frameArea) { c.delete(); continue; }
    const hull = new cv.Mat();
    cv.convexHull(c, hull, false, true);
    const peri = cv.arcLength(hull, true);
    for (const eps of [0.012, 0.02, 0.03, 0.045, 0.06]) {
      const approx = new cv.Mat();
      cv.approxPolyDP(hull, approx, eps * peri, true);
      if (approx.rows === 4) {
        const pts = [];
        for (let j = 0; j < 4; j++) pts.push({ x: approx.data32S[j * 2], y: approx.data32S[j * 2 + 1] });
        approx.delete();
        const q = orderQuad(pts);
        const area = polyArea(q);
        if (area < 0.985 * frameArea && validQuad(q, W, H)) {
          cands.push({ q, area, score: area * weight });
        }
        break;
      }
      const rows = approx.rows;
      approx.delete();
      if (rows < 4) break;
    }
    hull.delete();
    c.delete();
  }
  contours.delete();
  hier.delete();
}

function detectMat(rgba) {
  const W = rgba.cols, H = rgba.rows;
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  const blur = new cv.Mat();
  cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
  const cands = [];

  // A. エッジ（Canny）→ 輪郭
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
  const edges = new cv.Mat();
  const med = medianOf(blur);
  const pairs = [[Math.max(8, 0.5 * med), Math.min(255, 1.2 * med)], [20, 60], [50, 150]];
  for (const [lo, hi] of pairs) {
    cv.Canny(blur, edges, lo, hi);
    cv.dilate(edges, edges, kernel, new cv.Point(-1, -1), 2);
    collectQuads(edges, cv.RETR_LIST, cands, W, H, 1.0);
  }

  // B. 明るさで二値化（白い紙 vs 背景）
  const bin = new cv.Mat();
  cv.threshold(blur, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  const k7 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
  cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, k7);
  cv.morphologyEx(bin, bin, cv.MORPH_OPEN, k7);
  collectQuads(bin, cv.RETR_EXTERNAL, cands, W, H, 0.9);

  // C. 彩度が低い領域（紙）を検出（カラフルな机の上などで有効）
  const hsv = new cv.Mat();
  const rgb = new cv.Mat();
  cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
  cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
  const ch = new cv.MatVector();
  cv.split(hsv, ch);
  const sat = ch.get(1);
  const satBin = new cv.Mat();
  cv.GaussianBlur(sat, sat, new cv.Size(5, 5), 0);
  cv.threshold(sat, satBin, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
  cv.morphologyEx(satBin, satBin, cv.MORPH_CLOSE, k7);
  cv.morphologyEx(satBin, satBin, cv.MORPH_OPEN, k7);
  collectQuads(satBin, cv.RETR_EXTERNAL, cands, W, H, 0.7);

  [kernel, edges, bin, k7, hsv, rgb, sat, satBin].forEach((m) => m.delete());
  ch.delete();

  if (!cands.length) { gray.delete(); blur.delete(); return null; }
  // 面積が大きい候補を優先。ほぼ同じ形の候補が多いほど信頼度が高い
  for (const c of cands) {
    const votes = cands.filter((o) => o !== c && maxCornerDist(o.q, c.q) < 0.03 * Math.max(W, H)).length;
    c.score *= 1 + 0.15 * Math.min(votes, 4);
  }
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  // 撮影時（高解像度）は辺を直線フィットしてサブピクセル精度に補正
  const q = Math.max(W, H) >= 700 ? refineQuad(gray, best.q) : best.q;
  gray.delete();
  blur.delete();
  return {
    quad: q.map((p) => ({ x: p.x / W, y: p.y / H })),
    confidence: Math.min(1, best.area / (W * H) + 0.2),
  };
}

/** 各辺に沿って法線方向の輝度勾配が最大の点を集め、直線フィット → 交点で四隅を再計算 */
function refineQuad(gray, q) {
  const W = gray.cols, H = gray.rows, d = gray.data;
  const sample = (x, y) => {
    if (x < 0 || y < 0 || x > W - 2 || y > H - 2) return null;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, i = y0 * W + x0;
    return (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + W] * (1 - fx) + d[i + W + 1] * fx) * fy;
  };
  const R = Math.max(5, Math.round(Math.max(W, H) * 0.012));
  const lines = [];
  for (let e = 0; e < 4; e++) {
    const a = q[e], b = q[(e + 1) % 4];
    const len = dist(a, b);
    const tx = (b.x - a.x) / len, ty = (b.y - a.y) / len;
    const nx = -ty, ny = tx;
    const pts = [];
    const N = 48;
    for (let k = 0; k < N; k++) {
      const t = 0.08 + 0.84 * (k / (N - 1));
      const cx = a.x + (b.x - a.x) * t, cy = a.y + (b.y - a.y) * t;
      let bestG = 0, bestS = null;
      for (let s = -R; s <= R; s += 0.5) {
        const p1 = sample(cx + nx * (s - 1), cy + ny * (s - 1));
        const p2 = sample(cx + nx * (s + 1), cy + ny * (s + 1));
        if (p1 === null || p2 === null) continue;
        const g = Math.abs(p2 - p1);
        if (g > bestG) { bestG = g; bestS = s; }
      }
      if (bestS !== null && bestG > 12) pts.push(cx + nx * bestS, cy + ny * bestS);
    }
    if (pts.length < 20) return q;   // 点が少ない辺がある場合は補正しない
    const m = cv.matFromArray(pts.length / 2, 1, cv.CV_32FC2, pts);
    const line = new cv.Mat();
    cv.fitLine(m, line, cv.DIST_HUBER, 0, 0.01, 0.01);
    lines.push({ vx: line.data32F[0], vy: line.data32F[1], x: line.data32F[2], y: line.data32F[3] });
    m.delete();
    line.delete();
  }
  const out = [];
  for (let i = 0; i < 4; i++) {
    const l1 = lines[(i + 3) % 4], l2 = lines[i]; // 角 i は 辺(i-1) と 辺(i) の交点
    const den = l1.vx * l2.vy - l1.vy * l2.vx;
    if (Math.abs(den) < 1e-6) return q;
    const t = ((l2.x - l1.x) * l2.vy - (l2.y - l1.y) * l2.vx) / den;
    const p = { x: l1.x + l1.vx * t, y: l1.y + l1.vy * t };
    if (dist(p, q[i]) > R * 1.5) return q;
    out.push({ x: Math.min(W, Math.max(0, p.x)), y: Math.min(H, Math.max(0, p.y)) });
  }
  return out;
}

function maxCornerDist(a, b) {
  return Math.max(...a.map((p, i) => dist(p, b[i])));
}

function detectImageData(imageData) {
  const src = cv.matFromImageData(imageData);
  try {
    return detectMat(src);
  } finally {
    src.delete();
  }
}

/** ピントの合い具合（ラプラシアンの分散）。大きいほどシャープ */
function sharpness(imageData) {
  const src = cv.matFromImageData(imageData);
  const gray = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  const lap = new cv.Mat();
  cv.Laplacian(gray, lap, cv.CV_64F);
  const mean = new cv.Mat(), std = new cv.Mat();
  cv.meanStdDev(lap, mean, std);
  const v = std.data64F[0] ** 2;
  [src, gray, lap, mean, std].forEach((m) => m.delete());
  return v;
}

/* ------------------------------------------------------------------ */
/* フィルター                                                          */
/* ------------------------------------------------------------------ */

/** 紙の明るさ（背景）を推定して割り算 → 影・照明ムラを除去し背景を白に */
function normalizeBackground(m) {
  const long = Math.max(m.cols, m.rows);
  const s = Math.min(1, 900 / long);
  const small = new cv.Mat();
  cv.resize(m, small, new cv.Size(Math.round(m.cols * s), Math.round(m.rows * s)), 0, 0, cv.INTER_AREA);
  const k = odd(Math.max(small.cols, small.rows) / 70);
  const ker = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k));
  cv.dilate(small, small, ker);                 // 文字（暗い細線）を消す
  cv.medianBlur(small, small, odd(k * 1.6));
  cv.GaussianBlur(small, small, new cv.Size(0, 0), k * 0.7);
  const bg = new cv.Mat();
  cv.resize(small, bg, new cv.Size(m.cols, m.rows), 0, 0, cv.INTER_LINEAR);
  const out = new cv.Mat();
  cv.divide(m, bg, out, 255);
  [small, ker, bg].forEach((x) => x.delete());
  return out;
}

function makeLevelsLUT(black, white, gamma) {
  const lut = new cv.Mat(1, 256, cv.CV_8UC1);
  for (let v = 0; v < 256; v++) {
    const x = Math.min(1, Math.max(0, (v - black) / (white - black)));
    lut.data[v] = Math.round(Math.pow(x, gamma) * 255);
  }
  return lut;
}

function applyLUT(m, black, white, gamma) {
  const lut = makeLevelsLUT(black, white, gamma);
  const out = new cv.Mat();
  cv.LUT(m, lut, out);
  lut.delete();
  return out;
}

function unsharp(m, sigma, amount) {
  const blur = new cv.Mat();
  cv.GaussianBlur(m, blur, new cv.Size(0, 0), sigma);
  const out = new cv.Mat();
  cv.addWeighted(m, 1 + amount, blur, -amount, 0, out);
  blur.delete();
  return out;
}

function boostSaturation(rgb, factor) {
  const hsv = new cv.Mat();
  cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
  const ch = new cv.MatVector();
  cv.split(hsv, ch);
  const s = ch.get(1);
  const s2 = new cv.Mat();
  s.convertTo(s2, -1, factor, 0);
  ch.set(1, s2);
  cv.merge(ch, hsv);
  const out = new cv.Mat();
  cv.cvtColor(hsv, out, cv.COLOR_HSV2RGB);
  [hsv, s, s2].forEach((x) => x.delete());
  ch.delete();
  return out;
}

/** 引数 img（RGB）は呼び出し側で解放。戻り値は新しい Mat（RGB または 1ch） */
function applyFilter(img, filter) {
  const long = Math.max(img.cols, img.rows);
  const f = Math.max(0.35, long / 2400);
  const chain = (m, fn) => { const r = fn(m); m.delete(); return r; };

  if (filter === 'color') {
    let m = normalizeBackground(img);
    m = chain(m, (x) => applyLUT(x, 28, 238, 1.25));
    m = chain(m, (x) => boostSaturation(x, 1.2));
    m = chain(m, (x) => unsharp(x, 1.0 * f, 0.6));
    return m;
  }
  const gray = new cv.Mat();
  cv.cvtColor(img, gray, cv.COLOR_RGB2GRAY);
  if (filter === 'gray') {
    let m = chain(gray, normalizeBackground);
    m = chain(m, (x) => applyLUT(x, 22, 238, 1.3));
    m = chain(m, (x) => unsharp(x, 1.0 * f, 0.7));
    return m;
  }
  if (filter === 'bw') {
    let norm = chain(gray, normalizeBackground);
    // 解像度が低い場合は拡大してから二値化（文字の輪郭がギザギザにならない）
    const up = Math.min(2, 2400 / long);
    if (up > 1.15) {
      norm = chain(norm, (x) => {
        const r = new cv.Mat();
        cv.resize(x, r, new cv.Size(Math.round(x.cols * up), Math.round(x.rows * up)), 0, 0, cv.INTER_CUBIC);
        return r;
      });
    }
    const blong = Math.max(norm.cols, norm.rows);
    const ad = new cv.Mat();
    cv.adaptiveThreshold(norm, ad, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, odd(Math.max(15, blong / 45)), 14);
    const bright = new cv.Mat();
    cv.threshold(norm, bright, 222, 255, cv.THRESH_BINARY);
    cv.bitwise_or(ad, bright, ad);
    cv.medianBlur(ad, ad, 3);
    norm.delete();
    bright.delete();
    return ad;
  }
  return img.clone();
}

/* ------------------------------------------------------------------ */
/* レンダリング                                                         */
/* ------------------------------------------------------------------ */

/**
 * payload: { blob, quad|null, filter, rotation(0-3), maxSide|null, out: 'jpeg'|'png'|'bw1'|'pdfjpeg', quality }
 */
async function render(p) {
  const bmp = await createImageBitmap(p.blob);
  const srcW = bmp.width, srcH = bmp.height;
  const quadPx = p.quad ? p.quad.map((c) => ({ x: c.x * srcW, y: c.y * srcH })) : null;
  const size = quadPx ? estimateOutputSize(quadPx, srcW, srcH, p.focalHint) : { w: srcW, h: srcH };
  const scale = p.maxSide ? Math.min(1, p.maxSide / Math.max(size.w, size.h)) : 1;
  const outW = Math.max(1, Math.round(size.w * scale));
  const outH = Math.max(1, Math.round(size.h * scale));

  // 大きく縮小する場合は先にデコード段階で縮小（高速化＋エイリアシング防止）
  const pre = scale < 0.5 ? Math.min(1, scale * 2) : 1;
  const dw = Math.max(1, Math.round(srcW * pre)), dh = Math.max(1, Math.round(srcH * pre));
  const canvas = new OffscreenCanvas(dw, dh);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, dw, dh);
  bmp.close();
  const rgba = cv.matFromImageData(ctx.getImageData(0, 0, dw, dh));
  canvas.width = canvas.height = 1;
  const rgb = new cv.Mat();
  cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
  rgba.delete();

  let img;
  if (quadPx) {
    const s = [];
    quadPx.forEach((c) => s.push(c.x * pre, c.y * pre));
    const srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, s);
    // 紙の端の背景が写り込まないよう、わずかに内側を切り出す
    const m = Math.max(1, Math.round(Math.max(outW, outH) * 0.004));
    const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [-m, -m, outW + m, -m, outW + m, outH + m, -m, outH + m]);
    const M = cv.getPerspectiveTransform(srcPts, dstPts);
    img = new cv.Mat();
    const interp = p.fast ? cv.INTER_LINEAR : cv.INTER_CUBIC;
    cv.warpPerspective(rgb, img, M, new cv.Size(outW, outH), interp, cv.BORDER_REPLICATE, new cv.Scalar());
    [srcPts, dstPts, M, rgb].forEach((m) => m.delete());
  } else if (outW !== dw || outH !== dh) {
    img = new cv.Mat();
    cv.resize(rgb, img, new cv.Size(outW, outH), 0, 0, outW < dw ? cv.INTER_AREA : cv.INTER_CUBIC);
    rgb.delete();
  } else {
    img = rgb;
  }

  const rot = ((p.rotation || 0) % 4 + 4) % 4;
  if (rot) {
    const r = new cv.Mat();
    cv.rotate(img, r, [0, cv.ROTATE_90_CLOCKWISE, cv.ROTATE_180, cv.ROTATE_90_COUNTERCLOCKWISE][rot]);
    img.delete();
    img = r;
  }

  const filtered = applyFilter(img, p.filter || 'original');
  img.delete();
  const width = filtered.cols, height = filtered.rows;

  if (p.out === 'bw1') {
    // 1bit 白黒（PDF用・FlateDecode）
    let bin = filtered;
    if (filtered.channels() !== 1) {
      bin = new cv.Mat();
      cv.cvtColor(filtered, bin, cv.COLOR_RGB2GRAY);
      filtered.delete();
    }
    const rowBytes = (width + 7) >> 3;
    const packed = new Uint8Array(rowBytes * height);
    const d = bin.data;
    for (let y = 0; y < height; y++) {
      const row = y * width, prow = y * rowBytes;
      for (let x = 0; x < width; x++) {
        if (d[row + x] >= 128) packed[prow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    bin.delete();
    const data = fflate.zlibSync(packed, { level: 6 });
    return { kind: 'bw1', width, height, data, fNorm: size.fNorm ?? null };
  }

  const rgbaOut = new cv.Mat();
  cv.cvtColor(filtered, rgbaOut, filtered.channels() === 1 ? cv.COLOR_GRAY2RGBA : cv.COLOR_RGB2RGBA);
  filtered.delete();
  const imageData = new ImageData(new Uint8ClampedArray(rgbaOut.data), width, height);
  rgbaOut.delete();
  const oc = new OffscreenCanvas(width, height);
  oc.getContext('2d').putImageData(imageData, 0, 0);
  const type = p.out === 'png' ? 'image/png' : 'image/jpeg';
  const blob = await oc.convertToBlob({ type, quality: p.quality ?? 0.9 });
  if (p.out === 'pdfjpeg') {
    return { kind: 'jpeg', width, height, data: new Uint8Array(await blob.arrayBuffer()), fNorm: size.fNorm ?? null };
  }
  return { blob, width, height, fNorm: size.fNorm ?? null };
}
