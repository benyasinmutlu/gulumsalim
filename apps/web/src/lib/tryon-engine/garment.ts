// Ürün fotoğrafından kıyafeti çıkarma ve kullanıcının vücuduna oturtma.
import { CLS, lerp, mid, trousersLike, type Analysis, type Frame, type Point, type Side } from "./analyze";
import { boxBlur, ctx2d, makeCanvas, nearestFill } from "./raster";

export type GarmentKind = "upper" | "lower" | "full";

export interface Garment {
  kind: GarmentKind;
  /** Ürün ızgarasında kıyafet pikselleri (0/1). */
  mask: Uint8Array;
  /** Ürün ızgarasında yumuşak alfa (0..1). */
  alpha: Float32Array;
  /** Ürün fotoğrafının pikselleri (elin/çantanın kapattığı yerler doldurulmuş). */
  source: ImageData;
  /** Kıyafetin ürün fotoğrafındaki alan oranı. */
  areaFraction: number;
}

/** Elle ayar: çıktı pikseli cinsinden kaydırma, ölçek ve dönme (radyan). */
export interface Transform {
  dx: number;
  dy: number;
  scale: number;
  rotation: number;
}
export const IDENTITY: Transform = { dx: 0, dy: 0, scale: 1, rotation: 0 };

interface ControlPair {
  p: Point; // ürün ızgarası
  q: Point; // kullanıcı ızgarası
  w: number;
}

export interface Fit {
  /** "pose": vücut noktalarına göre; "box": kutuya göre (poz bulunamadı). */
  mode: "pose" | "box";
  /** Kullanıcı çıktı pikseli -> ürün kaynak pikseli. */
  map: (x: number, y: number, out: Float64Array) => void;
  /** Kıyafetin çıktıdaki merkezi (elle ayarın dönme/ölçek merkezi). */
  centre: Point;
  /** Renk dengesi kazançları (ürün fotoğrafı -> kullanıcı fotoğrafı). */
  gain: [number, number, number];
}

// ---------- kıyafet maskesi ----------
function garmentMask(A: Analysis, kind: GarmentKind): Uint8Array {
  const n = A.w * A.h;
  const m = new Uint8Array(n);
  const sp = A.split;
  if (!A.frame) {
    for (let i = 0; i < n; i++) if (A.cls[i] === CLS.CLOTHES) m[i] = 1;
    return m;
  }
  if (kind === "lower") {
    m.set(sp.lower);
    return m;
  }
  // Üst giyim: parçalar ayrıldıysa üst parça. Ayrılamadıysa: bacaklar
  // belli oluyorsa (ceket + aynı renk pantolon takımı) yine üst parça;
  // aksi halde (uzun kaban, tunik, elbise) kıyafetin tamamı - ürünü kesip
  // bozmaktansa fazlasını almak daha güvenli.
  if (kind === "upper" && (!sp.single || trousersLike(A))) {
    m.set(sp.upper);
    return m;
  }
  for (let i = 0; i < n; i++) m[i] = sp.upper[i] | sp.lower[i];
  return m;
}

function strokeMask(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void): Uint8Array {
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c, true);
  ctx.strokeStyle = "#000";
  ctx.lineCap = "round";
  draw(ctx);
  const d = ctx.getImageData(0, 0, w, h).data;
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = d[i * 4 + 3] > 127 ? 1 : 0;
  return out;
}

/** El (ve istenirse ön kol) bölgeleri. */
export function handZone(f: Frame, w: number, h: number, withForearm: boolean): Uint8Array {
  return strokeMask(w, h, (ctx) => {
    for (const s of ["A", "B"] as Side[]) {
      const e = f[`e${s}`];
      const wr = f[`w${s}`];
      if (!(e.vis > 0.3 && wr.vis > 0.3)) continue;
      ctx.lineWidth = (withForearm ? 0.42 : 0.34) * f.SW;
      const a = lerp(e, wr, withForearm ? 0.35 : 0.97);
      const b = lerp(e, wr, 1.45);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  });
}

/**
 * Mankenin eli/çantası kıyafetin önündeyse kesimde delik kalır. Dört yönden
 * kıyafetle çevrili el/aksesuar piksellerini bulur. (Yalnız üç yönden
 * çevrili olanlar - kıyafetin kenarına değen kol - alınmaz: silüetin
 * dışına bulanık yama taşırıyordu.)
 */
function occlusionHoles(AP: Analysis, gm: Uint8Array): Uint8Array | null {
  const { w, h, cls, frame } = AP;
  if (!frame) return null;
  const n = w * h;
  const hands = handZone(frame, w, h, true);
  const reach = Math.round(frame.SW * 0.9);
  const side = Math.round(frame.SW * 0.6);
  const L = new Uint16Array(n), R = new Uint16Array(n), T = new Uint16Array(n), B = new Uint16Array(n);
  const BIG = 60000;
  for (let y = 0; y < h; y++) {
    let d = BIG;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      d = gm[i] ? 0 : Math.min(BIG, d + 1);
      L[i] = d;
    }
    d = BIG;
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      d = gm[i] ? 0 : Math.min(BIG, d + 1);
      R[i] = d;
    }
  }
  for (let x = 0; x < w; x++) {
    let d = BIG;
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      d = gm[i] ? 0 : Math.min(BIG, d + 1);
      T[i] = d;
    }
    d = BIG;
    for (let y = h - 1; y >= 0; y--) {
      const i = y * w + x;
      d = gm[i] ? 0 : Math.min(BIG, d + 1);
      B[i] = d;
    }
  }
  const holes = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (gm[i]) continue;
    if (!(cls[i] === CLS.OTHERS || (cls[i] === CLS.BODY && hands[i]))) continue;
    if (T[i] < reach && B[i] < reach && L[i] < side && R[i] < side) {
      holes[i] = 1;
      count++;
    }
  }
  return count > 0 ? holes : null;
}

/**
 * Ürün fotoğrafından kıyafeti çıkarır. product: ürün fotoğrafının tuvali
 * (aynı kaynaktan yüklenmiş olmalı; piksel okunur). Kıyafet bulunamazsa null.
 */
export function extractGarment(AP: Analysis, product: HTMLCanvasElement, kind: GarmentKind): Garment | null {
  const { w, h } = AP;
  const n = w * h;
  const gm = garmentMask(AP, kind);
  let area = 0;
  for (let i = 0; i < n; i++) area += gm[i];
  if (area < n * 0.01) return null;
  // İç bölge kesin opak; kenarda sınıf güveni yumuşak geçiş verir. Kenar
  // pikselleri ürün fotoğrafının zeminiyle karışık olduğundan eşik içeri çekilir.
  const soft = boxBlur(Float32Array.from(gm), w, h, 1, 1);
  const conf = AP.conf[CLS.CLOTHES];
  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const m = Math.min(1, Math.max(0, (soft[i] - 0.45) / 0.4));
    if (!gm[i]) {
      alpha[i] = m * Math.min(1, Math.max(0, (conf[i] - 0.3) / 0.3));
      continue;
    }
    const c = Math.min(1, Math.max(0, (conf[i] - 0.4) / 0.25));
    alpha[i] = soft[i] > 0.99 ? 1 : Math.max(c, 0.5) * m;
  }
  const sctx = ctx2d(product, true);
  const holes = occlusionHoles(AP, gm);
  if (holes) {
    // Deliği çevredeki kıyafet dokusuyla doldur ve alfayı kapat.
    const known = new Uint8Array(n);
    for (let i = 0; i < n; i++) known[i] = gm[i] && soft[i] > 0.99 ? 1 : 0;
    const fill = nearestFill(AP.rgba, known, w, h);
    const hsoft = boxBlur(Float32Array.from(holes), w, h, 2, 1);
    const patch = makeCanvas(w, h);
    const id = new ImageData(w, h);
    for (let i = 0; i < n; i++) {
      const a = Math.min(1, hsoft[i] * 2.2);
      id.data[i * 4] = fill[i * 3];
      id.data[i * 4 + 1] = fill[i * 3 + 1];
      id.data[i * 4 + 2] = fill[i * 3 + 2];
      id.data[i * 4 + 3] = a * 255;
      if (a > alpha[i]) alpha[i] = a;
    }
    ctx2d(patch).putImageData(id, 0, 0);
    const k = product.width / AP.iw;
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(patch, AP.crop.x * k, AP.crop.y * k, AP.crop.w * k, AP.crop.h * k);
  }
  const source = sctx.getImageData(0, 0, product.width, product.height);
  return { kind, mask: gm, alpha, source, areaFraction: (area / n) * ((AP.crop.w * AP.crop.h) / (AP.iw * AP.ih)) };
}

// ---------- hizalama ----------
/** Kıyafetin bir eksen boyunca ne kadar uzandığı (0..1). */
function coverage(mask: Uint8Array, w: number, h: number, a: Point, b: Point): number {
  let on = 0;
  let total = 0;
  for (let t = 0.15; t <= 1.0001; t += 0.085) {
    const p = lerp(a, b, t);
    const x = Math.round(p.x);
    const y = Math.round(p.y);
    total++;
    let hit = false;
    for (let dy = -2; dy <= 2 && !hit; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && mask[yy * w + xx]) {
          hit = true;
          break;
        }
      }
    }
    if (hit) on++;
  }
  return on / total;
}

/** Ürün ve kullanıcı çerçevelerinden kontrol noktası eşleri. */
function posePairs(kind: GarmentKind, AP: Analysis, fp: Frame, fu: Frame, garment: Uint8Array): ControlPair[] {
  const pairs: ControlPair[] = [];
  const add = (p: Point, q: Point, w = 1) => pairs.push({ p, q, w });
  const offset = (a: Point, b: Point, d: number): Point => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l = Math.hypot(dx, dy) || 1;
    return { x: (-dy / l) * d, y: (dx / l) * d };
  };
  if (kind !== "lower") {
    add(fp.sA, fu.sA);
    add(fp.sB, fu.sB);
    add(fp.hA, fu.hA);
    add(fp.hB, fu.hB);
    // Kollar: kıyafetin kolu o ekleme kadar uzanıyorsa kolu takip et.
    for (const s of ["A", "B"] as Side[]) {
      const pe = fp[`e${s}`], pw = fp[`w${s}`], ps = fp[`s${s}`];
      const ue = fu[`e${s}`], uw = fu[`w${s}`];
      if (!(pe.vis > 0.5 && ue.vis > 0.5)) continue;
      const upper = coverage(garment, AP.w, AP.h, ps, pe);
      if (upper < 0.3) continue;
      add(pe, ue, 0.8);
      if (!(pw.vis > 0.5 && uw.vis > 0.5)) continue;
      if (upper > 0.8 && coverage(garment, AP.w, AP.h, pe, pw) > 0.5) add(pw, uw, 0.8);
    }
  }
  if (kind !== "upper") {
    if (kind === "lower") {
      add(fp.hA, fu.hA);
      add(fp.hB, fu.hB);
      // Bel hizası (kalçadan omuza %30) dönmeyi sabitler.
      add(lerp(fp.hA, fp.sA, 0.3), lerp(fu.hA, fu.sA, 0.3), 0.7);
      add(lerp(fp.hB, fp.sB, 0.3), lerp(fu.hB, fu.sB, 0.3), 0.7);
    }
    // İki paça ayrı ayrı takip edilebilir mi? (pantolon; bacaklar çapraz değil)
    const apart = (f: Frame) => f.kneesOk && f.kB.x - f.kA.x > 0.25 * f.HW && (!f.anklesOk || f.aB.x - f.aA.x > 0.1 * f.HW);
    let trousers = false;
    if (kind === "lower" && apart(fp) && apart(fu)) {
      const km = mid(fp.kA, fp.kB);
      const x = Math.round(km.x);
      const y = Math.round(km.y);
      let gap = true;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < AP.w && y >= 0 && y < AP.h && garment[y * AP.w + xx]) gap = false;
      }
      trousers = gap && coverage(garment, AP.w, AP.h, fp.hA, fp.kA) > 0.7 && coverage(garment, AP.w, AP.h, fp.hB, fp.kB) > 0.7;
    }
    if (trousers) {
      add(fp.kA, fu.kA);
      add(fp.kB, fu.kB);
      if (fp.anklesOk && fu.anklesOk && coverage(garment, AP.w, AP.h, fp.kA, fp.aA) > 0.5) {
        add(fp.aA, fu.aA);
        add(fp.aB, fu.aB);
      }
    } else if (fp.kneesOk && fu.kneesOk) {
      // Etek/elbise/bol paça: tek kolon (diz ve bilek ortası ± yarım kalça).
      const column = (f: Frame, m: Point, a: Point, b: Point): [Point, Point] => {
        const d = offset(a, b, f.HW * 0.5);
        return [{ x: m.x + d.x, y: m.y + d.y }, { x: m.x - d.x, y: m.y - d.y }];
      };
      const [p1, p2] = column(fp, fp.kMid, fp.hMid, fp.kMid);
      const [q1, q2] = column(fu, fu.kMid, fu.hMid, fu.kMid);
      add(p1, q1, 0.8);
      add(p2, q2, 0.8);
      if (fp.anklesOk && fu.anklesOk) {
        const [p3, p4] = column(fp, fp.aMid, fp.kMid, fp.aMid);
        const [q3, q4] = column(fu, fu.aMid, fu.kMid, fu.aMid);
        add(p3, q3, 0.8);
        add(p4, q4, 0.8);
      }
    }
  }
  return pairs;
}

function maskBox(mask: Uint8Array, w: number, h: number) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/**
 * Moving Least Squares (benzerlik): her nokta için kontrol noktalarına
 * uzaklıkla ağırlıklı en iyi dönme+ölçek+öteleme. Karmaşık sayı biçiminde:
 * a = Σ w q̂ conj(p̂) / Σ w |p̂|².
 */
function mlsMap(pts: { ux: number; uy: number; px: number; py: number; w: number }[], alpha: number) {
  const n = pts.length;
  const ux = new Float64Array(n), uy = new Float64Array(n), px = new Float64Array(n), py = new Float64Array(n), cw = new Float64Array(n);
  pts.forEach((p, i) => {
    ux[i] = p.ux;
    uy[i] = p.uy;
    px[i] = p.px;
    py[i] = p.py;
    cw[i] = p.w;
  });
  const wt = new Float64Array(n);
  return (x: number, y: number, out: Float64Array) => {
    let sw = 0, cux = 0, cuy = 0, cpx = 0, cpy = 0;
    for (let i = 0; i < n; i++) {
      const dx = ux[i] - x;
      const dy = uy[i] - y;
      const w = cw[i] / Math.pow(dx * dx + dy * dy + 1e-3, alpha);
      wt[i] = w;
      sw += w;
      cux += w * ux[i];
      cuy += w * uy[i];
      cpx += w * px[i];
      cpy += w * py[i];
    }
    cux /= sw;
    cuy /= sw;
    cpx /= sw;
    cpy /= sw;
    let re = 0, im = 0, mu = 0;
    for (let i = 0; i < n; i++) {
      const ax = ux[i] - cux, ay = uy[i] - cuy, bx = px[i] - cpx, by = py[i] - cpy;
      re += wt[i] * (bx * ax + by * ay);
      im += wt[i] * (by * ax - bx * ay);
      mu += wt[i] * (ax * ax + ay * ay);
    }
    if (mu < 1e-9) {
      out[0] = cpx + (x - cux);
      out[1] = cpy + (y - cuy);
      return;
    }
    re /= mu;
    im /= mu;
    const vx = x - cux;
    const vy = y - cuy;
    out[0] = cpx + re * vx - im * vy;
    out[1] = cpy + im * vx + re * vy;
  };
}

/** Fotoğrafın (kişi çevresinin) kanal başına parlak ucu: beyaz noktası tahmini. */
function whitePoint(A: Analysis): [number, number, number] {
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const n = A.w * A.h;
  for (let i = 0; i < n; i++) {
    hist[0][A.rgba[i * 4]]++;
    hist[1][A.rgba[i * 4 + 1]]++;
    hist[2][A.rgba[i * 4 + 2]]++;
  }
  const out: [number, number, number] = [255, 255, 255];
  for (let c = 0; c < 3; c++) {
    let acc = 0;
    const target = n * 0.05;
    for (let v = 255; v >= 0; v--) {
      acc += hist[c][v];
      if (acc >= target) {
        out[c] = Math.max(1, v);
        break;
      }
    }
  }
  return out;
}

/**
 * Kıyafetin kullanıcıya nasıl oturacağını hesaplar. ow/oh: çıktı tuvalinin
 * boyutu (kullanıcı fotoğrafı bu boyuta ölçeklenmiş kabul edilir).
 */
export function fitGarment(garment: Garment, AP: Analysis, AU: Analysis, region: Uint8Array, ow: number): Fit | null {
  const fp = AP.frame;
  const fu = AU.frame;
  let pairs: ControlPair[];
  let mode: Fit["mode"];
  if (fp && fu && fp.frontal && fu.frontal) {
    pairs = posePairs(garment.kind, AP, fp, fu, garment.mask);
    mode = "pose";
  } else {
    // Poz yok/yan duruş: kıyafet kutusunu kullanıcının kıyafet kutusuna
    // oturt (genişliğe göre ölçek; üstten, alt giyimde poz yoksa alttan hizalı).
    const gb = maskBox(garment.mask, AP.w, AP.h);
    let target = region;
    if (!maskBox(target, AU.w, AU.h)) {
      target = new Uint8Array(AU.w * AU.h);
      for (let i = 0; i < target.length; i++) target[i] = AU.cls[i] === CLS.CLOTHES ? 1 : 0;
    }
    const tb = maskBox(target, AU.w, AU.h);
    if (!gb || !tb) return null;
    // Kutular kendi ızgaralarında; ölçek fotoğraf pikseli üzerinden.
    const s = ((tb.x1 - tb.x0) * AU.k) / Math.max(1, (gb.x1 - gb.x0) * AP.k);
    const gh = ((gb.y1 - gb.y0) * AP.k * s) / AU.k;
    const top = garment.kind === "lower" && !fu ? tb.y1 - gh : tb.y0;
    pairs = [
      { p: { x: gb.x0, y: gb.y0 }, q: { x: tb.x0, y: top }, w: 1 },
      { p: { x: gb.x1, y: gb.y0 }, q: { x: tb.x1, y: top }, w: 1 },
      { p: { x: gb.x0, y: gb.y1 }, q: { x: tb.x0, y: top + gh }, w: 1 },
      { p: { x: gb.x1, y: gb.y1 }, q: { x: tb.x1, y: top + gh }, w: 1 },
    ];
    mode = "box";
  }
  if (pairs.length < 2) return null;
  const su = ow / AU.iw;
  const sp = garment.source.width / AP.iw;
  const pts = pairs.map(({ p, q, w }) => ({
    ux: (AU.crop.x + q.x * AU.k) * su,
    uy: (AU.crop.y + q.y * AU.k) * su,
    px: (AP.crop.x + p.x * AP.k) * sp,
    py: (AP.crop.y + p.y * AP.k) * sp,
    w,
  }));
  const map = mlsMap(pts, 1.1);
  // Renk dengesi: iki fotoğrafın beyaz noktası oranı (sınırlı). Loş bir
  // fotoğrafa stüdyo parlaklığındaki kıyafet yapıştırma gibi durmasın.
  const wu = whitePoint(AU);
  const wp = whitePoint(AP);
  const raw = [wu[0] / wp[0], wu[1] / wp[1], wu[2] / wp[2]];
  const mean = Math.min(1.08, Math.max(0.72, (raw[0] + raw[1] + raw[2]) / 3));
  const gain = raw.map((g) => mean * Math.min(1.08, Math.max(0.92, g / ((raw[0] + raw[1] + raw[2]) / 3)))) as [number, number, number];
  // Merkez: kıyafet maskesi ağırlık merkezinin çıktıdaki karşılığı yerine
  // kontrol noktalarının ortalaması (hesabı ucuz ve kararlı).
  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p.ux;
    cy += p.uy;
  }
  return { mode, map, centre: { x: cx / pts.length, y: cy / pts.length }, gain };
}

/**
 * Kıyafeti çıktı uzayına taşır (isteğe bağlı elle ayar dönüşümü dahil).
 * Dönen ImageData ow x oh boyutundadır.
 */
export function warpGarment(garment: Garment, AP: Analysis, fit: Fit, ow: number, oh: number, t: Transform): ImageData {
  const src = garment.source;
  const sw = src.width;
  const sh = src.height;
  const sd = src.data;
  const gw = AP.w;
  const gh = AP.h;
  const alpha = garment.alpha;
  // kaynak pikseli -> alfa ızgarası
  const sp = sw / AP.iw;
  const ga = 1 / (sp * AP.k);
  const gbx = -AP.crop.x / AP.k;
  const gby = -AP.crop.y / AP.k;
  // Elle ayarın tersi: çıktı noktası önce "ayarsız" konuma taşınır.
  const cos = Math.cos(-t.rotation) / t.scale;
  const sin = Math.sin(-t.rotation) / t.scale;
  const cx = fit.centre.x;
  const cy = fit.centre.y;
  const STEP = 8;
  const cols = Math.ceil(ow / STEP) + 1;
  const rows = Math.ceil(oh / STEP) + 1;
  const mx = new Float32Array(cols * rows);
  const my = new Float32Array(cols * rows);
  const tmp = new Float64Array(2);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * STEP - cx - t.dx;
      const y = r * STEP - cy - t.dy;
      fit.map(cx + cos * x - sin * y, cy + sin * x + cos * y, tmp);
      mx[r * cols + c] = tmp[0];
      my[r * cols + c] = tmp[1];
    }
  }
  const out = new ImageData(ow, oh);
  const od = out.data;
  const [gr, gg, gb] = fit.gain;
  const row = sw * 4;
  for (let r = 0; r < rows - 1; r++) {
    const y0 = r * STEP;
    const y1 = Math.min(oh, y0 + STEP);
    for (let c = 0; c < cols - 1; c++) {
      const i00 = r * cols + c, i10 = i00 + 1, i01 = i00 + cols, i11 = i01 + 1;
      // Hücre tümüyle kaynağın dışındaysa atla.
      if (Math.max(mx[i00], mx[i10], mx[i01], mx[i11]) < 0 || Math.max(my[i00], my[i10], my[i01], my[i11]) < 0) continue;
      if (Math.min(mx[i00], mx[i10], mx[i01], mx[i11]) > sw - 1 || Math.min(my[i00], my[i10], my[i01], my[i11]) > sh - 1) continue;
      const x0 = c * STEP;
      const x1 = Math.min(ow, x0 + STEP);
      for (let y = y0; y < y1; y++) {
        const fy = (y - y0) / STEP;
        const lx = mx[i00] + (mx[i01] - mx[i00]) * fy, rx = mx[i10] + (mx[i11] - mx[i10]) * fy;
        const ly = my[i00] + (my[i01] - my[i00]) * fy, ry = my[i10] + (my[i11] - my[i10]) * fy;
        for (let x = x0; x < x1; x++) {
          const fx = (x - x0) / STEP;
          const sx = lx + (rx - lx) * fx;
          const sy = ly + (ry - ly) * fx;
          if (sx < 0 || sy < 0 || sx > sw - 1.001 || sy > sh - 1.001) continue;
          const gx = (sx + 0.5) * ga + gbx - 0.5;
          const gy = (sy + 0.5) * ga + gby - 0.5;
          if (gx < 0 || gy < 0 || gx > gw - 1.001 || gy > gh - 1.001) continue;
          const gx0 = gx | 0, gy0 = gy | 0;
          const gfx = gx - gx0, gfy = gy - gy0;
          const gi = gy0 * gw + gx0;
          const a = (alpha[gi] * (1 - gfx) + alpha[gi + 1] * gfx) * (1 - gfy) + (alpha[gi + gw] * (1 - gfx) + alpha[gi + gw + 1] * gfx) * gfy;
          if (a < 0.004) continue;
          const ix = sx | 0, iy = sy | 0;
          const tx = sx - ix, ty = sy - iy;
          const si = (iy * sw + ix) * 4;
          const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
          const oi = (y * ow + x) * 4;
          od[oi] = (sd[si] * w00 + sd[si + 4] * w10 + sd[si + row] * w01 + sd[si + row + 4] * w11) * gr;
          od[oi + 1] = (sd[si + 1] * w00 + sd[si + 5] * w10 + sd[si + row + 1] * w01 + sd[si + row + 5] * w11) * gg;
          od[oi + 2] = (sd[si + 2] * w00 + sd[si + 6] * w10 + sd[si + row + 2] * w01 + sd[si + row + 6] * w11) * gb;
          od[oi + 3] = a * 255;
        }
      }
    }
  }
  return out;
}
