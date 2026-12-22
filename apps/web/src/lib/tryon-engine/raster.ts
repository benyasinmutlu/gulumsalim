// Izgara çözünürlüğünde küçük görüntü işleme yardımcıları. Bilinçli olarak
// CanvasRenderingContext2D.filter kullanılmaz (Safari'de yok); bulanıklık
// ve morfoloji burada, küçük ızgaralar üzerinde hesaplanır.

export function boxBlur(src: Float32Array, w: number, h: number, r: number, passes = 1): Float32Array {
  const a = Float32Array.from(src);
  const b = new Float32Array(w * h);
  const norm = 1 / (2 * r + 1);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += a[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        b[row + x] = acc * norm;
        acc += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += b[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = acc * norm;
        acc += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x];
      }
    }
  }
  return a;
}

export function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  let cur = mask;
  for (let k = 0; k < r; k++) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (cur[i] || (x > 0 && cur[i - 1]) || (x < w - 1 && cur[i + 1]) || (y > 0 && cur[i - w]) || (y < h - 1 && cur[i + w])) out[i] = 1;
      }
    }
    cur = out;
  }
  return cur;
}

export function erode(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  let cur = mask;
  for (let k = 0; k < r; k++) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (cur[i] && (x === 0 || cur[i - 1]) && (x === w - 1 || cur[i + 1]) && (y === 0 || cur[i - w]) && (y === h - 1 || cur[i + w])) out[i] = 1;
      }
    }
    cur = out;
  }
  return cur;
}

/**
 * Bilinmeyen pikselleri en yakın bilinen pikselin rengiyle doldurur (iki
 * geçişli uzaklık dönüşümü), sonra dikişleri bulanıklaştırır. Dönen dizi
 * n*3 (RGB, 0..255).
 */
export function nearestFill(rgba: Uint8ClampedArray, known: Uint8Array, w: number, h: number): Float32Array {
  const n = w * h;
  const src = new Int32Array(n).fill(-1);
  const d2 = new Float32Array(n).fill(1e9);
  for (let i = 0; i < n; i++) {
    if (known[i]) {
      src[i] = i;
      d2[i] = 0;
    }
  }
  const relax = (i: number, j: number, x: number, y: number) => {
    const s = src[j];
    if (s < 0) return;
    const sx = s % w;
    const sy = (s / w) | 0;
    const d = (sx - x) * (sx - x) + (sy - y) * (sy - y);
    if (d < d2[i]) {
      d2[i] = d;
      src[i] = s;
    }
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (x > 0) relax(i, i - 1, x, y);
      if (y > 0) {
        relax(i, i - w, x, y);
        if (x > 0) relax(i, i - w - 1, x, y);
        if (x < w - 1) relax(i, i - w + 1, x, y);
      }
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (x < w - 1) relax(i, i + 1, x, y);
      if (y < h - 1) {
        relax(i, i + w, x, y);
        if (x < w - 1) relax(i, i + w + 1, x, y);
        if (x > 0) relax(i, i + w - 1, x, y);
      }
    }
  }
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const s = src[i] < 0 ? i : src[i];
    out[i * 3] = rgba[s * 4];
    out[i * 3 + 1] = rgba[s * 4 + 1];
    out[i * 3 + 2] = rgba[s * 4 + 2];
  }
  const r = Math.max(2, Math.round(Math.max(w, h) * 0.012));
  const plane = new Float32Array(n);
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < n; i++) plane[i] = out[i * 3 + ch];
    const bl = boxBlur(plane, w, h, r, 2);
    for (let i = 0; i < n; i++) if (!known[i]) out[i * 3 + ch] = bl[i];
  }
  return out;
}

export function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function ctx2d(canvas: HTMLCanvasElement, readback = false): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d", readback ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error("canvas 2d yok");
  return ctx;
}

/** Alfa dizisinden (0..1) tek renkli tuval. */
export function alphaCanvas(alpha: Float32Array, w: number, h: number, rgb: [number, number, number] = [0, 0, 0]): HTMLCanvasElement {
  const c = makeCanvas(w, h);
  const id = new ImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    id.data[i * 4] = rgb[0];
    id.data[i * 4 + 1] = rgb[1];
    id.data[i * 4 + 2] = rgb[2];
    id.data[i * 4 + 3] = alpha[i] <= 0 ? 0 : alpha[i] >= 1 ? 255 : alpha[i] * 255;
  }
  ctx2d(c).putImageData(id, 0, 0);
  return c;
}
