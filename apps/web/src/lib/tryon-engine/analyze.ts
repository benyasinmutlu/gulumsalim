// Fotoğraf analizi: poz -> kişiye yakınlaşmış sınıf maskeleri -> gövde
// çerçevesi/koordinatları -> kıyafeti üst ve alt parçaya ayırma.
//
// Tüm hesaplar "analiz ızgarası"nda yapılır: fotoğrafın kişi çevresindeki
// kırpılmış bölgesi, uzun kenarı GRID_LONG olacak şekilde küçültülür.
// Izgara -> fotoğraf pikseli: x_foto = crop.x + x_ızgara * k.
import { MaxFlow } from "./maxflow";
import type { Engines, PoseLandmark } from "./models";

export const CLS = { BG: 0, HAIR: 1, BODY: 2, FACE: 3, CLOTHES: 4, OTHERS: 5 } as const;
const GRID_LONG = 448;

export interface Point {
  x: number;
  y: number;
}
/** Eklem: ızgara pikseli + görünürlük. ok = fotoğrafın içinde ve görünür. */
export interface Joint extends Point {
  ok: boolean;
  vis: number;
}
export type Side = "A" | "B";

/**
 * Görüntü-yanı sıralı gövde çerçevesi. A = fotoğrafta soldaki yan, B =
 * sağdaki yan (kişinin sağı/solu değil): ürün ile kullanıcı arasında
 * eşleme hep "soldaki sola" yapılır, kıyafet asla aynalanmaz.
 */
export interface Frame {
  front: boolean; // kişi kameraya dönük mü (false = arkadan çekim)
  frontal: boolean; // omuzlar yeterince açık mı (false = yan duruş)
  sA: Joint; eA: Joint; wA: Joint; hA: Joint; kA: Joint; aA: Joint;
  sB: Joint; eB: Joint; wB: Joint; hB: Joint; kB: Joint; aB: Joint;
  sMid: Point; hMid: Point; kMid: Point; aMid: Point;
  SW: number; // omuz genişliği
  HW: number; // kalça eklemleri arası
  TL: number; // omuz ortası - kalça ortası
  kneesOk: boolean;
  anklesOk: boolean;
}

export interface BodyCoords {
  v: Float32Array; // 0 omuz, 1 kalça, 2 diz, 3 ayak bileği
  u: Float32Array; // gövde eksenine yanal uzaklık (yarım omuz genişliği birimi)
  arm: Uint8Array; // kol bölgesi
}

export interface OutfitSplit {
  mode: "nopose" | "single" | "cut";
  /** true: üst ve alt parça renkle ayırt edilemedi (elbise, tulum, takım). */
  single: boolean;
  upper: Uint8Array;
  lower: Uint8Array;
}

export interface Analysis {
  w: number;
  h: number;
  iw: number;
  ih: number;
  crop: { x: number; y: number; w: number; h: number };
  k: number;
  rgba: Uint8ClampedArray;
  conf: Float32Array[];
  cls: Uint8Array;
  frame: Frame | null;
  coords: BodyCoords | null;
  split: OutfitSplit;
  /** Kıyafet piksellerinin ızgaradaki oranı. */
  clothesFraction: number;
  /** Kişi (arka plan olmayan) piksellerin oranı. */
  personFraction: number;
}

// ---------- geometri ----------
export const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
export const lerp = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
export const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

export function distToSegment(px: number, py: number, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

// ---------- renk ----------
const SRGB_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_LUT[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const labF = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
function rgbaToLab(rgba: Uint8ClampedArray, n: number): Float32Array {
  const lab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = SRGB_LUT[rgba[i * 4]];
    const g = SRGB_LUT[rgba[i * 4 + 1]];
    const b = SRGB_LUT[rgba[i * 4 + 2]];
    const fx = labF((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
    const fy = labF(0.2126 * r + 0.7152 * g + 0.0722 * b);
    const fz = labF((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
    lab[i * 3] = 116 * fy - 16;
    lab[i * 3 + 1] = 500 * (fx - fy);
    lab[i * 3 + 2] = 200 * (fy - fz);
  }
  return lab;
}

// ---------- gövde çerçevesi ----------
interface GridLandmark extends PoseLandmark {
  inImage: boolean;
}

/** Güvenilmez pozda (yanlış tespit, yatay/ters duruş) null döner. */
function buildFrame(lm: GridLandmark[] | null, w: number, h: number, cls: Uint8Array): Frame | null {
  if (!lm) return null;
  // loose: fotoğraf dışına taşan (model tarafından tahmin edilen) eklem de
  // kabul edilir - omuz ve kalça için (kırpılmış ürün fotoğrafları).
  const P = (i: number, loose = false): Joint => {
    const p = lm[i];
    return { x: p.x * w, y: p.y * h, ok: p.visibility > 0.5 && (loose || p.inImage), vis: p.visibility };
  };
  const front = lm[11].x > lm[12].x;
  const ia = front ? [12, 14, 16, 24, 26, 28] : [11, 13, 15, 23, 25, 27];
  const ib = front ? [11, 13, 15, 23, 25, 27] : [12, 14, 16, 24, 26, 28];
  const sA = P(ia[0], true), sB = P(ib[0], true), hA = P(ia[3], true), hB = P(ib[3], true);
  if (!(sA.vis > 0.5 && sB.vis > 0.5 && hA.vis > 0.4 && hB.vis > 0.4)) return null;
  const sMid = mid(sA, sB);
  const hMid = mid(hA, hB);
  const SW = dist(sA, sB);
  const HW = dist(hA, hB);
  const TL = dist(sMid, hMid);
  if (TL < 8 || SW < 6) return null;
  if ((hMid.y - sMid.y) / TL < 0.85) return null; // gövde aşağı doğru değil (> ~30° eğik)
  if (Math.abs(sB.y - sA.y) > 0.6 * SW) return null; // omuzlar çok eğik
  const onPerson = (p: Point, r: number) => {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = Math.round(p.x) + dx;
        const y = Math.round(p.y) + dy;
        if (x >= 0 && y >= 0 && x < w && y < h && cls[y * w + x] !== CLS.BG) return true;
      }
    }
    return false;
  };
  // Omuzlar ve gövde çizgisi kişinin üzerinde olmalı.
  if (!onPerson(sA, 3) || !onPerson(sB, 3)) return null;
  let on = 0;
  let total = 0;
  for (let t = 0.05; t <= 0.95; t += 0.1) {
    const p = lerp(sMid, hMid, t);
    if (p.x < 0 || p.y < 0 || p.x >= w || p.y >= h) continue;
    total++;
    if (onPerson(p, 0)) on++;
  }
  if (total < 3 || on / total < 0.7) return null;
  // Gövde, görünen kişinin makul bir bölümü olmalı ve kıyafetin çoğu omuz
  // çizgisinin altında kalmalı (ufak/yanlış tespitleri eler).
  let y0 = h;
  let y1 = -1;
  let above = 0;
  let cloth = 0;
  const yTop = Math.min(sA.y, sB.y) - 0.4 * TL;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = cls[y * w + x];
      if (c === CLS.BG) continue;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (c === CLS.CLOTHES) {
        cloth++;
        if (y < yTop) above++;
      }
    }
  }
  if (y1 >= 0 && TL < 0.18 * (y1 + 1 - y0)) return null;
  if (cloth > 0 && above / cloth > 0.3) return null;

  const eA = P(ia[1]), wA = P(ia[2]), kA = P(ia[4]), aA = P(ia[5]);
  const eB = P(ib[1]), wB = P(ib[2]), kB = P(ib[4]), aB = P(ib[5]);
  // Dizler/bilekler görünmüyorsa gövde ekseninden tahmin et.
  const ax = { x: (hMid.x - sMid.x) / TL, y: (hMid.y - sMid.y) / TL };
  const kneesOk = kA.ok && kB.ok;
  const anklesOk = kneesOk && aA.ok && aB.ok;
  const kMid = kneesOk ? mid(kA, kB) : { x: hMid.x + ax.x * TL * 0.88, y: hMid.y + ax.y * TL * 0.88 };
  const thigh = dist(hMid, kMid) || 1;
  const kdir = { x: (kMid.x - hMid.x) / thigh, y: (kMid.y - hMid.y) / thigh };
  const aMid = anklesOk ? mid(aA, aB) : { x: kMid.x + kdir.x * thigh * 0.9, y: kMid.y + kdir.y * thigh * 0.9 };
  return {
    front,
    // Yan duruşta omuzlar üst üste biner; poz hizalaması güvenilmez olur.
    frontal: SW / TL > 0.42,
    sA, eA, wA, hA, kA, aA, sB, eB, wB, hB, kB, aB,
    sMid, hMid, kMid, aMid, SW, HW, TL, kneesOk, anklesOk,
  };
}

function bodyCoords(f: Frame, w: number, h: number): BodyCoords {
  const n = w * h;
  const v = new Float32Array(n);
  const u = new Float32Array(n);
  const arm = new Uint8Array(n);
  const axes = [
    [f.sMid, f.hMid],
    [f.hMid, f.kMid],
    [f.kMid, f.aMid],
  ].map(([a, b]) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy || 1;
    return { a, dx, dy, l2, l: Math.sqrt(l2) };
  });
  const half = f.SW / 2;
  const armR = 0.24 * f.SW;
  const arms: [Point, Point][] = [];
  if (f.eA.vis > 0.3) arms.push([f.sA, f.eA], [f.eA, f.wA]);
  if (f.eB.vis > 0.3) arms.push([f.sB, f.eB], [f.eB, f.wB]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let k = 0;
      let t = ((x - axes[0].a.x) * axes[0].dx + (y - axes[0].a.y) * axes[0].dy) / axes[0].l2;
      if (t > 1) {
        const t2 = ((x - axes[1].a.x) * axes[1].dx + (y - axes[1].a.y) * axes[1].dy) / axes[1].l2;
        if (t2 > 1) {
          k = 2;
          t = Math.max(0, ((x - axes[2].a.x) * axes[2].dx + (y - axes[2].a.y) * axes[2].dy) / axes[2].l2);
        } else {
          k = 1;
          t = Math.max(0, t2);
        }
      }
      v[i] = k + t;
      const s = axes[k];
      u[i] = ((x - s.a.x) * s.dy - (y - s.a.y) * s.dx) / s.l / half;
      if (arms.length) {
        let d = Infinity;
        for (const [a, b] of arms) {
          const dd = distToSegment(x, y, a, b);
          if (dd < d) d = dd;
        }
        // Kol: kol eksenine yakın ve gövde koridorunun dışında.
        if (d < armR && Math.abs(u[i]) > 0.8 && v[i] > -0.3 && v[i] < 1.7) arm[i] = 1;
      }
    }
  }
  return { v, u, arm };
}

// ---------- histogram ----------
const HB = [6, 8, 8];
const HN = HB[0] * HB[1] * HB[2];
function binOf(lab: Float32Array, i: number): number {
  let l = (lab[i * 3] / 100) * HB[0];
  l = l < 0 ? 0 : l >= HB[0] ? HB[0] - 1 : l | 0;
  let a = ((lab[i * 3 + 1] + 64) / 128) * HB[1];
  a = a < 0 ? 0 : a >= HB[1] ? HB[1] - 1 : a | 0;
  let b = ((lab[i * 3 + 2] + 64) / 128) * HB[2];
  b = b < 0 ? 0 : b >= HB[2] ? HB[2] - 1 : b | 0;
  return (l * HB[1] + a) * HB[2] + b;
}
function smoothHist(hist: Float32Array): Float32Array {
  let cur = Float32Array.from(hist);
  const strides = [HB[1] * HB[2], HB[2], 1];
  for (let d = 0; d < 3; d++) {
    const out = new Float32Array(HN);
    const st = strides[d];
    const nb = HB[d];
    for (let i = 0; i < HN; i++) {
      const k = Math.floor(i / st) % nb;
      let s = 2 * cur[i];
      if (k > 0) s += cur[i - st];
      if (k < nb - 1) s += cur[i + st];
      out[i] = s / 4;
    }
    cur = out;
  }
  let sum = 0;
  for (let i = 0; i < HN; i++) sum += cur[i];
  if (sum > 0) for (let i = 0; i < HN; i++) cur[i] /= sum;
  return cur;
}
function chi2(a: Float32Array, b: Float32Array): number {
  let d = 0;
  for (let i = 0; i < HN; i++) {
    const s = a[i] + b[i];
    if (s > 0) d += ((a[i] - b[i]) * (a[i] - b[i])) / s;
  }
  return d / 2;
}

/**
 * Kesim sonrası temizlik: bir parçanın küçük adacıkları (toplam alanının
 * minFrac'ından küçük 8-bağlı bileşenler) ya öbür parçaya geçer ya da
 * yerinde kalır. keep(i) true dönen (rengi ve konumu kendi parçasına uyan)
 * adacıklar korunur: ör. elin ayırdığı pantolon kenarı. Diğerleri (ör.
 * kazağın pantolon rengindeki biyesi) öbür parçaya katılır.
 */
function absorbSpecks(own: Uint8Array, other: Uint8Array, w: number, h: number, minFrac: number, keep: (i: number) => boolean) {
  const n = w * h;
  const label = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const comps: { size: number; start: number; votes: number }[] = [];
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (!own[i] || label[i] >= 0) continue;
    const id = comps.length;
    let sp = 0;
    let size = 0;
    let votes = 0;
    stack[sp++] = i;
    label[i] = id;
    while (sp > 0) {
      const p = stack[--sp];
      size++;
      if (keep(p)) votes++;
      const px = p % w;
      const py = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const x = px + dx;
          const y = py + dy;
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const q = y * w + x;
          if (own[q] && label[q] < 0) {
            label[q] = id;
            stack[sp++] = q;
          }
        }
      }
    }
    comps.push({ size, start: i, votes });
    total += size;
  }
  const min = total * minFrac;
  for (let i = 0; i < n; i++) {
    if (!own[i]) continue;
    const c = comps[label[i]];
    if (c.size >= min || c.votes > c.size * 0.6) continue;
    own[i] = 0;
    other[i] = 1;
  }
}

// ---------- kıyafeti üst/alt parçaya ayırma ----------
// Sınıf modeli "kıyafet"i tek sınıf verir; kazak ile pantolonu ayırmaz.
// Gövde ekseni boyunca göğüs bölgesinin renk dağılımından ilk belirgin sapma
// iki parçanın sınırıdır. Sınır varsa renk modelleri + kenar duyarlı
// min-kesim (GrabCut benzeri) uygulanır; yoksa (elbise, tulum, aynı renk
// takım) bel hizasında yalnız kenarlara dayalı bir kesim yapılır ve
// single=true döner.
const NECK = -0.3;
const SPLIT_THRESHOLD = 0.3;
function splitOutfit(w: number, h: number, lab: Float32Array, cls: Uint8Array, frame: Frame | null, coords: BodyCoords | null): OutfitSplit {
  const n = w * h;
  const out: OutfitSplit = { mode: "nopose", single: true, upper: new Uint8Array(n), lower: new Uint8Array(n) };
  if (!frame || !coords) {
    for (let i = 0; i < n; i++) if (cls[i] === CLS.CLOTHES) out.upper[i] = 1;
    return out;
  }
  const { v, u, arm } = coords;
  const STEP = 0.1;
  const V1 = 3.2;
  const NB = Math.round(V1 / STEP);
  const hists = Array.from({ length: NB }, () => new Float32Array(HN));
  const counts = new Float32Array(NB);
  const sums = new Float32Array(NB * 3);
  for (let i = 0; i < n; i++) {
    if (cls[i] !== CLS.CLOTHES || arm[i]) continue;
    const vv = v[i];
    if (vv < 0 || vv >= V1) continue;
    if (Math.abs(u[i]) > (vv < 1 ? 0.8 : 1.4)) continue;
    const b = (vv / STEP) | 0;
    hists[b][binOf(lab, i)]++;
    counts[b]++;
    sums[b * 3] += lab[i * 3];
    sums[b * 3 + 1] += lab[i * 3 + 1];
    sums[b * 3 + 2] += lab[i * 3 + 2];
  }
  const zoneHist = (va: number, vb: number) => {
    const acc = new Float32Array(HN);
    const mean = [0, 0, 0];
    let c = 0;
    for (let b = Math.max(0, Math.round(va / STEP)); b < Math.round(vb / STEP) && b < NB; b++) {
      for (let k = 0; k < HN; k++) acc[k] += hists[b][k];
      c += counts[b];
      mean[0] += sums[b * 3];
      mean[1] += sums[b * 3 + 1];
      mean[2] += sums[b * 3 + 2];
    }
    if (c > 0) for (let k = 0; k < 3; k++) mean[k] /= c;
    return { hist: smoothHist(acc), count: c, mean };
  };
  const minCount = Math.max(24, frame.SW * frame.TL * STEP * 0.3);
  const chest = zoneHist(0.12, 0.5);
  let boundary: number | null = null;
  if (chest.count >= minCount) {
    for (let b = Math.round(0.5 / STEP); b + 2 <= NB; b++) {
      const va = b * STEP;
      const z = zoneHist(va, va + 2 * STEP);
      if (z.count < minCount) continue;
      if (chi2(chest.hist, z.hist) > SPLIT_THRESHOLD) {
        boundary = va;
        break;
      }
    }
  }
  const single = boundary === null;
  const zoneU = [0.12, 0.5];
  const zoneL = boundary === null ? [1.05, 1.5] : [boundary + 0.1, Math.min(V1, boundary + 0.7)];
  const vSplit = boundary === null ? 0.74 : boundary + 0.1;
  const hU = chest.hist;
  const lowerZone = zoneHist(zoneL[0], zoneL[1]);
  const hL = lowerZone.hist;
  // Histogramın görmediği tonlar (gölgede kalan kumaş) için geniş bir
  // "ortalama renge yakınlık" terimi: iki olasılık da sıfıra yakınken
  // kararı yalnız konum önseline bırakmaz.
  const near = (i: number, m: number[]) => {
    const dl = (lab[i * 3] - m[0]) * 0.7;
    const da = lab[i * 3 + 1] - m[1];
    const db = lab[i * 3 + 2] - m[2];
    return 2e-3 * Math.exp(-(dl * dl + da * da + db * db) / (2 * 28 * 28));
  };
  const idx = new Int32Array(n).fill(-1);
  let nodes = 0;
  for (let i = 0; i < n; i++) if (cls[i] === CLS.CLOTHES && v[i] > NECK) idx[i] = nodes++;
  out.mode = single ? "single" : "cut";
  out.single = single;
  if (nodes === 0) return out;
  const dcol = (i: number, j: number) => {
    const dl = (lab[i * 3] - lab[j * 3]) * 0.7;
    const da = lab[i * 3 + 1] - lab[j * 3 + 1];
    const db = lab[i * 3 + 2] - lab[j * 3 + 2];
    return dl * dl + da * da + db * db;
  };
  let sumD = 0;
  let cntD = 0;
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      if (idx[i] < 0) continue;
      if (idx[i + 1] >= 0) {
        sumD += dcol(i, i + 1);
        cntD++;
      }
      if (idx[i + w] >= 0) {
        sumD += dcol(i, i + w);
        cntD++;
      }
    }
  }
  const beta = cntD > 0 && sumD > 0 ? 1 / (2 * (sumD / cntD)) : 0.01;
  const GAMMA = 12;
  const HARD = 1e4;
  const colorWeight = single ? 0 : 1;
  const graph = new MaxFlow(nodes, nodes * 6);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const a = idx[i];
      if (a < 0) continue;
      const bin = binOf(lab, i);
      const pU = hU[bin] + near(i, chest.mean) + 1e-4;
      const pL = hL[bin] + near(i, lowerZone.mean) + 1e-4;
      let prU = 1 / (1 + Math.exp((v[i] - vSplit) / 0.22));
      // Kol bölgesi üst giyime yatkındır; kalça hizasının altında (yanda
      // duran kolun yanındaki pantolon kenarı) bu yatkınlık zayıflar.
      if (arm[i]) prU = Math.max(prU, v[i] < 0.95 ? 0.9 : 0.6);
      prU = Math.min(0.97, Math.max(0.03, prU));
      let costU = -Math.log(pU) * colorWeight - Math.log(prU);
      let costL = -Math.log(pL) * colorWeight - Math.log(1 - prU);
      const vv = v[i];
      const au = Math.abs(u[i]);
      // Sert tohumlar: göğüs çekirdeği üst parça, sınırın altı alt parça.
      if (!arm[i] && vv > zoneU[0] && vv < zoneU[1] - 0.05 && au < 0.45 && (single || pU > pL)) costL += HARD;
      else if (!arm[i] && vv > zoneL[0] + 0.05 && vv < zoneL[1] && au < 0.5 && (single || pL > pU)) costU += HARD;
      // Kaynak tarafı = üst parça. Düğüm alt parçaya düşerse S->a kesilir.
      graph.addEdge(graph.S, a, costL, 0);
      graph.addEdge(a, graph.T, costU, 0);
      if (x + 1 < w && idx[i + 1] >= 0) {
        const wgt = GAMMA * Math.exp(-beta * dcol(i, i + 1));
        graph.addEdge(a, idx[i + 1], wgt, wgt);
      }
      if (y + 1 < h) {
        if (idx[i + w] >= 0) {
          const wgt = GAMMA * Math.exp(-beta * dcol(i, i + w));
          graph.addEdge(a, idx[i + w], wgt, wgt);
        }
        if (x + 1 < w && idx[i + w + 1] >= 0) {
          const wgt = (GAMMA / 1.414) * Math.exp(-beta * dcol(i, i + w + 1));
          graph.addEdge(a, idx[i + w + 1], wgt, wgt);
        }
        if (x > 0 && idx[i + w - 1] >= 0) {
          const wgt = (GAMMA / 1.414) * Math.exp(-beta * dcol(i, i + w - 1));
          graph.addEdge(a, idx[i + w - 1], wgt, wgt);
        }
      }
    }
  }
  const side = graph.solve();
  for (let i = 0; i < n; i++) {
    const a = idx[i];
    if (a < 0) continue;
    if (side[a] === 1) out.upper[i] = 1;
    else out.lower[i] = 1;
  }
  // Küçük adacıklar: rengi kendi parçasını açıkça gösteriyor ve konumu da
  // uygunsa kalır, değilse öbür parçaya katılır.
  const llr = (i: number) => {
    const bin = binOf(lab, i);
    return Math.log((hU[bin] + near(i, chest.mean) + 1e-4) / (hL[bin] + near(i, lowerZone.mean) + 1e-4));
  };
  absorbSpecks(out.upper, out.lower, w, h, 0.03, (i) => !single && llr(i) > 1.5 && (arm[i] === 1 || v[i] < vSplit + 0.25));
  absorbSpecks(out.lower, out.upper, w, h, 0.03, (i) => !single && llr(i) < -1.5 && v[i] > vSplit - 0.25);
  return out;
}

/**
 * Kalça-diz arasında bacaklar ayrı ayrı görünüyor mu (pantolon)? Tek renk
 * kombinlerde "ceket + pantolon takımı" ile "elbise/uzun kaban"ı ayırır.
 */
export function trousersLike(A: Analysis): boolean {
  if (!A.coords) return false;
  const { v, u } = A.coords;
  let centre = 0;
  let centreAll = 0;
  let side = 0;
  let sideAll = 0;
  for (let i = 0; i < A.w * A.h; i++) {
    if (v[i] < 1.5 || v[i] > 1.95) continue;
    const au = Math.abs(u[i]);
    const cloth = A.cls[i] === CLS.CLOTHES ? 1 : 0;
    if (au < 0.1) {
      centreAll++;
      centre += cloth;
    } else if (au > 0.3 && au < 0.6) {
      sideAll++;
      side += cloth;
    }
  }
  if (centreAll < 4 || sideAll < 8) return false;
  return side / sideAll > 0.6 && centre / centreAll < 0.3;
}

function segmentCrop(engines: Engines, source: HTMLCanvasElement, crop: Analysis["crop"]) {
  const k = Math.max(crop.w, crop.h) / GRID_LONG;
  const w = Math.max(8, Math.round(crop.w / k));
  const h = Math.max(8, Math.round(crop.h / k));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("canvas 2d yok");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const conf = engines.segment(canvas);
  const n = w * h;
  if (conf.length < 6 || conf[0].length !== n) throw new Error("beklenmeyen maske boyutu");
  const cls = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0;
    let bv = conf[0][i];
    for (let j = 1; j < 6; j++) {
      if (conf[j][i] > bv) {
        bv = conf[j][i];
        best = j;
      }
    }
    cls[i] = best;
  }
  return { w, h, k, rgba, conf, cls };
}

/** Poz noktalarından kişi kutusu (kenar paylarıyla); güvenilmezse tüm fotoğraf. */
function personCrop(lm: PoseLandmark[] | null, iw: number, ih: number): Analysis["crop"] {
  const full = { x: 0, y: 0, w: iw, h: ih };
  if (!lm) return full;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of lm) {
    if (p.visibility < 0.3) continue;
    const x = Math.min(1, Math.max(0, p.x)) * iw;
    const y = Math.min(1, Math.max(0, p.y)) * ih;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!(x1 > x0 && y1 > y0)) return full;
  const sw = Math.hypot((lm[11].x - lm[12].x) * iw, (lm[11].y - lm[12].y) * ih);
  const tl = Math.hypot(((lm[11].x + lm[12].x) / 2 - (lm[23].x + lm[24].x) / 2) * iw, ((lm[11].y + lm[12].y) / 2 - (lm[23].y + lm[24].y) / 2) * ih);
  // Çok küçük tespit güvenilmez: tüm fotoğrafı kullan.
  if (y1 - y0 < 0.25 * ih && x1 - x0 < 0.25 * iw) return full;
  x0 -= sw * 0.9;
  x1 += sw * 0.9;
  y0 -= tl * 0.5;
  y1 += tl * 0.3;
  // Model girdiyi kareye sıkıştırır; aşırı dar/yayvan kırpma tanımayı bozar.
  const MINR = 0.62;
  if (x1 - x0 < MINR * (y1 - y0)) {
    const add = (MINR * (y1 - y0) - (x1 - x0)) / 2;
    x0 -= add;
    x1 += add;
  }
  if (y1 - y0 < MINR * (x1 - x0)) {
    const add = (MINR * (x1 - x0) - (y1 - y0)) / 2;
    y0 -= add;
    y1 += add;
  }
  if (x0 < 0) {
    x1 = Math.min(iw, x1 - x0);
    x0 = 0;
  }
  if (x1 > iw) {
    x0 = Math.max(0, x0 - (x1 - iw));
    x1 = iw;
  }
  if (y0 < 0) {
    y1 = Math.min(ih, y1 - y0);
    y0 = 0;
  }
  if (y1 > ih) {
    y0 = Math.max(0, y0 - (y1 - ih));
    y1 = ih;
  }
  if ((x1 - x0) * (y1 - y0) > 0.8 * iw * ih) return full;
  return { x: Math.floor(x0), y: Math.floor(y0), w: Math.max(8, Math.ceil(x1 - x0)), h: Math.max(8, Math.ceil(y1 - y0)) };
}

/**
 * Kişi, kırpmanın fotoğraf içinde kalan bir kenarına dayanıyor mu? Öyleyse
 * poz kişinin yalnız bir kısmını görmüştür (yanlış tespit): kırpma da poz
 * da güvenilmez.
 */
function touchesCropEdge(cls: Uint8Array, w: number, h: number, crop: Analysis["crop"], iw: number, ih: number): boolean {
  const count = (x0: number, y0: number, dx: number, dy: number, len: number) => {
    let c = 0;
    for (let i = 0; i < len; i++) if (cls[(y0 + dy * i) * w + x0 + dx * i] !== CLS.BG) c++;
    return c > len * 0.04;
  };
  if (crop.y > 1 && count(0, 0, 1, 0, w)) return true;
  if (crop.y + crop.h < ih - 1 && count(0, h - 1, 1, 0, w)) return true;
  if (crop.x > 1 && count(0, 0, 0, 1, h)) return true;
  if (crop.x + crop.w < iw - 1 && count(w - 1, 0, 0, 1, h)) return true;
  return false;
}

/** Bir fotoğrafı (kullanıcı ya da ürün) analiz eder. source: fotoğrafın tuvali. */
export function analyze(engines: Engines, source: HTMLCanvasElement): Analysis {
  const iw = source.width;
  const ih = source.height;
  const lm = engines.pose(source);
  let crop = personCrop(lm, iw, ih);
  let seg = segmentCrop(engines, source, crop);
  const toGrid = (c: Analysis["crop"]): GridLandmark[] | null =>
    lm
      ? lm.map((p) => ({
          x: (p.x * iw - c.x) / c.w,
          y: (p.y * ih - c.y) / c.h,
          visibility: p.visibility,
          inImage: p.x > 0.02 && p.x < 0.98 && p.y > 0.02 && p.y < 0.98,
        }))
      : null;
  let frame = buildFrame(toGrid(crop), seg.w, seg.h, seg.cls);
  if (frame && touchesCropEdge(seg.cls, seg.w, seg.h, crop, iw, ih)) frame = null;
  if (!frame && (crop.w !== iw || crop.h !== ih)) {
    // Poz güvenilmez çıktı; ona göre yapılan kırpma da öyle: tüm fotoğrafla yinele.
    crop = { x: 0, y: 0, w: iw, h: ih };
    seg = segmentCrop(engines, source, crop);
    frame = buildFrame(toGrid(crop), seg.w, seg.h, seg.cls);
  }
  const { w, h, k, rgba, conf, cls } = seg;
  const n = w * h;
  const coords = frame ? bodyCoords(frame, w, h) : null;
  const lab = rgbaToLab(rgba, n);
  const split = splitOutfit(w, h, lab, cls, frame, coords);
  let clothes = 0;
  let person = 0;
  for (let i = 0; i < n; i++) {
    if (cls[i] === CLS.CLOTHES) clothes++;
    if (cls[i] !== CLS.BG) person++;
  }
  const scale = (crop.w * crop.h) / (iw * ih);
  return { w, h, iw, ih, crop, k, rgba, conf, cls, frame, coords, split, clothesFraction: (clothes / n) * scale, personFraction: (person / n) * scale };
}

/**
 * Zemini saydam (önceden kesilmiş) ürün görseli: kıyafet, görselin kendi
 * alfasıdır; model çalıştırılmaz. Saydamlık azsa null döner.
 */
export function analyzeCutout(source: HTMLCanvasElement): Analysis | null {
  const iw = source.width;
  const ih = source.height;
  const k = Math.max(iw, ih) / GRID_LONG;
  const w = Math.max(8, Math.round(iw / k));
  const h = Math.max(8, Math.round(ih / k));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;
  let clear = 0;
  let solid = 0;
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] < 16) clear++;
    else if (rgba[i * 4 + 3] > 128) solid++;
  }
  if (clear < n * 0.1 || solid < n * 0.03) return null;
  const conf = Array.from({ length: 6 }, () => new Float32Array(n));
  const cls = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const al = rgba[i * 4 + 3] / 255;
    conf[CLS.CLOTHES][i] = al;
    conf[CLS.BG][i] = 1 - al;
    cls[i] = al > 0.5 ? CLS.CLOTHES : CLS.BG;
  }
  const split = splitOutfit(w, h, new Float32Array(0), cls, null, null);
  return { w, h, iw, ih, crop: { x: 0, y: 0, w: iw, h: ih }, k, rgba, conf, cls, frame: null, coords: null, split, clothesFraction: solid / n, personFraction: solid / n };
}
