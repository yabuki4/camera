// 軽量 PDF ライター
// - カラー/グレー: JPEG をそのまま埋め込み（DCTDecode、再圧縮なし）
// - 白黒: 1bit + Flate（可逆・文字がくっきり・ファイルが小さい）

const A4 = { w: 595.28, h: 841.89 };

const enc = new TextEncoder();

function pdfTextString(s) {
  // UTF-16BE + BOM の16進文字列（日本語タイトル対応）
  let hex = 'FEFF';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp > 0xffff) {
      const v = cp - 0x10000;
      hex += (0xd800 + (v >> 10)).toString(16).padStart(4, '0');
      hex += (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0');
    } else {
      hex += cp.toString(16).padStart(4, '0');
    }
  }
  return `<${hex.toUpperCase()}>`;
}

function pdfDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `(D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())})`;
}

/**
 * images: [{ kind: 'jpeg' | 'bw1', width, height, data: Uint8Array }]
 * options: { title, pageSize: 'a4' | 'fit' }
 */
export function buildPdf(images, { title = 'Scan', pageSize = 'a4' } = {}) {
  const chunks = [];
  let offset = 0;
  const offsets = [];
  const push = (x) => {
    const b = typeof x === 'string' ? enc.encode(x) : x;
    chunks.push(b);
    offset += b.length;
  };
  const startObj = (n) => { offsets[n] = offset; push(`${n} 0 obj\n`); };

  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // バイナリを含むことを示すコメント

  const n = images.length;
  // オブジェクト番号: 1 Catalog, 2 Pages, 3 Info, 以降 1ページにつき 3 つ（Page, Contents, Image）
  const pageObj = (i) => 4 + i * 3;
  const kids = images.map((_, i) => `${pageObj(i)} 0 R`).join(' ');

  startObj(1); push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  startObj(2); push(`<< /Type /Pages /Count ${n} /Kids [${kids}] >>\nendobj\n`);
  startObj(3);
  push(`<< /Title ${pdfTextString(title)} /Producer (PocketScan) /CreationDate ${pdfDate(new Date())} >>\nendobj\n`);

  images.forEach((img, i) => {
    const landscape = img.width > img.height;
    let pw, ph;
    if (pageSize === 'fit') {
      pw = landscape ? A4.h : A4.w;
      ph = pw * img.height / img.width;
    } else {
      pw = landscape ? A4.h : A4.w;
      ph = landscape ? A4.w : A4.h;
    }
    const s = Math.min(pw / img.width, ph / img.height);
    const dw = img.width * s, dh = img.height * s;
    const dx = (pw - dw) / 2, dy = (ph - dh) / 2;
    const f = (v) => v.toFixed(3);

    const po = pageObj(i), co = po + 1, io = po + 2;
    startObj(po);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(pw)} ${f(ph)}] ` +
         `/Resources << /XObject << /Im0 ${io} 0 R >> >> /Contents ${co} 0 R >>\nendobj\n`);

    const content = `q ${f(dw)} 0 0 ${f(dh)} ${f(dx)} ${f(dy)} cm /Im0 Do Q`;
    startObj(co);
    push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`);

    startObj(io);
    if (img.kind === 'bw1') {
      push(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
           `/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode /Length ${img.data.length} >>\nstream\n`);
    } else {
      push(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
           `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.data.length} >>\nstream\n`);
    }
    push(img.data);
    push('\nendstream\nendobj\n');
  });

  const total = 4 + n * 3;
  const xref = offset;
  let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let i = 1; i < total; i++) x += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  push(x);
  push(`trailer\n<< /Size ${total} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  return new Blob(chunks, { type: 'application/pdf' });
}
