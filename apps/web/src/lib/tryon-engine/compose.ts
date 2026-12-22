// Kullanıcı fotoğrafı katmanları ve kare birleştirme.
//
// Katman sırası: fotoğraf -> silinen eski kumaşın yerine arka plan dolgusu ->
// temas gölgesi -> yeni kıyafet -> öndekiler (saç, yüz, aksesuar, eller).
//
// "Katmanlama" ilkesi: vücut uydurulmaz. Yeni kıyafetin ulaşmadığı kol,
// bacak ve gövde kısımlarında kullanıcının kendi kıyafeti alttaki katman
// olarak kalır (kısa kollu kazağın altından kendi uzun kolu görünür);
// vücut bölgesinin dışına taşan bol kumaş ile yeni kıyafetin dış kenarında
// kalan şeritler silinir ve arka planla doldurulur.
import { CLS, type Analysis, type Frame, type Point, type Side } from "./analyze";
import { handZone, type GarmentKind } from "./garment";
import { alphaCanvas, boxBlur, ctx2d, dilate, erode, makeCanvas, nearestFill } from "./raster";

/** ctx.setTransform(a, b, c, d, e, f) sırasıyla afin matris. */
export type Matrix = [number, number, number, number, number, number];

export function matrixOf(t: { dx: number; dy: number; scale: number; rotation: number }, c: Point): Matrix {
  const a = t.scale * Math.cos(t.rotation);
  const b = t.scale * Math.sin(t.rotation);
  return [a, b, -b, a, c.x + t.dx - (a * c.x - b * c.y), c.y + t.dy - (b * c.x + a * c.y)];
}
export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}
export function invert(m: Matrix): Matrix {
  const det = m[0] * m[3] - m[1] * m[2] || 1e-9;
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

interface BodyPart {
  a: Point;
  b: Point;
  ra: number;
  rb: number;
  flat?: boolean;
  /** Verilirse "eksen noktası" hep budur (ayak: bilek kapalıysa ayak da kapalı sayılır). */
  anchor?: Point;
}

/**
 * Vücudun (kıyafetin altındaki) yaklaşık bölgeleri: eksen + yarıçap.
 * arms=false: kol/boyun bölgeleri sayılmaz. Eski ALT giyim pikselleri için
 * kullanılır: yanda duran kol, eski pantolonun kenarını "kolun altındaki
 * kumaş" sanıp korumasın.
 */
function bodyParts(f: Frame, arms: boolean): BodyPart[] {
  const SW = f.SW;
  const ax = { x: (f.hMid.x - f.sMid.x) / f.TL, y: (f.hMid.y - f.sMid.y) / f.TL };
  const along = (p: Point, d: number): Point => ({ x: p.x + ax.x * d, y: p.y + ax.y * d });
  const parts: BodyPart[] = [];
  // Gövde: omuzdan kasığa (konik, düz uçlu).
  parts.push({ a: along(f.sMid, -0.1 * f.TL), b: along(f.hMid, 0.14 * f.TL), ra: 0.6 * SW, rb: 0.5 * f.HW + 0.22 * SW, flat: true });
  // Boyun ve omuz eğimi: yaka bölgesi vücudun önündedir, arka planın değil.
  if (arms) parts.push({ a: f.sMid, b: along(f.sMid, -0.34 * f.TL), ra: 0.3 * SW, rb: 0.2 * SW });
  for (const s of ["A", "B"] as Side[]) {
    const sh = f[`s${s}`], el = f[`e${s}`], wr = f[`w${s}`], hip = f[`h${s}`], kn = f[`k${s}`], an = f[`a${s}`];
    if (arms) parts.push({ a: sh, b: along(f.sMid, -0.14 * f.TL), ra: 0.1 * SW, rb: 0.16 * SW });
    if (arms && el.vis > 0.3) {
      parts.push({ a: sh, b: el, ra: 0.16 * SW, rb: 0.13 * SW });
      if (wr.vis > 0.3) parts.push({ a: el, b: wr, ra: 0.13 * SW, rb: 0.1 * SW });
    }
    if (f.kneesOk) {
      parts.push({ a: hip, b: kn, ra: 0.24 * SW, rb: 0.16 * SW });
      if (f.anklesOk) {
        parts.push({ a: kn, b: an, ra: 0.15 * SW, rb: 0.1 * SW });
        // Bilekten ayağa: etek/şort altında kalan paça ile ayakkabı arasında
        // boşluk kalmasın. Yeni kıyafet bileğe iniyorsa burası da silinir.
        parts.push({ a: an, b: { x: an.x + (an.x - kn.x) * 0.22, y: an.y + (an.y - kn.y) * 0.22 }, ra: 0.1 * SW, rb: 0.1 * SW, anchor: { x: an.x + (kn.x - an.x) * 0.12, y: an.y + (kn.y - an.y) * 0.12 } });
      }
    }
  }
  return parts;
}

interface BodyField {
  zone: Uint8Array;
  qx: Float32Array;
  qy: Float32Array;
}

/**
 * Her piksel için: vücut bölgesinde mi ve en yakın eksen noktası. lower:
 * eski alt giyim pikselleri (bunlarda kol bölgeleri sayılmaz).
 */
function bodyField(f: Frame, lower: Uint8Array | null, w: number, h: number): BodyField {
  const all = bodyParts(f, true);
  const legs = bodyParts(f, false);
  const n = w * h;
  const zone = new Uint8Array(n);
  const qx = new Float32Array(n);
  const qy = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let best = Infinity;
      let bx = 0;
      let by = 0;
      for (const p of lower && lower[y * w + x] ? legs : all) {
        const dx = p.b.x - p.a.x;
        const dy = p.b.y - p.a.y;
        const l2 = dx * dx + dy * dy;
        const t = l2 > 0 ? ((x - p.a.x) * dx + (y - p.a.y) * dy) / l2 : 0;
        if (p.flat && (t < 0 || t > 1)) continue;
        const tc = t < 0 ? 0 : t > 1 ? 1 : t;
        const cx = p.a.x + tc * dx;
        const cy = p.a.y + tc * dy;
        const d = Math.hypot(x - cx, y - cy) / (p.ra + (p.rb - p.ra) * tc);
        if (d < best) {
          best = d;
          bx = p.anchor ? p.anchor.x : cx;
          by = p.anchor ? p.anchor.y : cy;
        }
      }
      if (best <= 1) {
        const i = y * w + x;
        zone[i] = 1;
        qx[i] = bx;
        qy[i] = by;
      }
    }
  }
  return { zone, qx, qy };
}

export interface UserLayers {
  AU: Analysis;
  kind: GarmentKind;
  ow: number;
  oh: number;
  /** Analiz ızgarasının çıktı tuvalindeki dikdörtgeni. */
  rect: { x: number; y: number; w: number; h: number };
  /** Değiştirilecek eski kıyafet bölgesi (ızgara, 0/1). */
  region: Uint8Array;
  photo: HTMLCanvasElement;
  occluders: HTMLCanvasElement;
  person: Float32Array;
  fillRgb: Float32Array;
  field: BodyField | null;
  // kare başına yeniden kullanılan ızgara tuvalleri
  alphaProbe: HTMLCanvasElement;
  fillCanvas: HTMLCanvasElement;
  shadowCanvas: HTMLCanvasElement;
  /** Son hesaplanan silme alfası hazır mı (hızlı önizlemede yeniden kullanılır). */
  hasErase: boolean;
}

/** Değiştirilecek eski kıyafet bölgesi. */
export function userRegion(AU: Analysis, kind: GarmentKind): Uint8Array {
  const n = AU.w * AU.h;
  const r = new Uint8Array(n);
  const sp = AU.split;
  if (!AU.frame || kind === "upper") r.set(sp.upper);
  else if (kind === "lower") r.set(sp.lower);
  if (AU.frame && kind === "full") for (let i = 0; i < n; i++) r[i] = sp.upper[i] | sp.lower[i];
  return r;
}

/** Kullanıcı fotoğrafı için ürünün konumundan bağımsız katmanları hazırlar. */
export function prepareUser(AU: Analysis, user: HTMLCanvasElement, kind: GarmentKind, ow: number, oh: number): UserLayers {
  const { w, h, cls, conf, rgba, frame, crop, iw } = AU;
  const n = w * h;
  const s = ow / iw;
  const rect = { x: crop.x * s, y: crop.y * s, w: crop.w * s, h: crop.h * s };
  const region = userRegion(AU, kind);
  // Arka plan dolgusu: kişinin biraz uzağındaki arka plan pikselleri bilinen.
  const person01 = new Uint8Array(n);
  for (let i = 0; i < n; i++) person01[i] = cls[i] !== CLS.BG ? 1 : 0;
  const nearPerson = dilate(person01, w, h, 6);
  const known = new Uint8Array(n);
  let anyKnown = false;
  for (let i = 0; i < n; i++) {
    known[i] = nearPerson[i] ? 0 : 1;
    if (known[i]) anyKnown = true;
  }
  const fillRgb = anyKnown ? nearestFill(rgba, known, w, h) : new Float32Array(n * 3);
  // Öndekiler: saç, yüz, aksesuar, eller. Alt giyim denenirken kullanıcının
  // üst giyimi de önde kalır (etek/pantolon, dışarıda duran gömleğin altında).
  const hands = frame ? handZone(frame, w, h, false) : null;
  const keepUpper = kind === "lower" && frame && !AU.split.single ? AU.split.upper : null;
  const occ = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let a = Math.max(conf[CLS.HAIR][i], conf[CLS.FACE][i], conf[CLS.OTHERS][i]);
    if (hands && hands[i]) a = Math.max(a, conf[CLS.BODY][i]);
    // Düşük güvenli sızıntı kıyafetin üstünde hayalet iz bırakır: dik eşik.
    a = Math.min(1, Math.max(0, (a - 0.4) / 0.25));
    if (keepUpper && keepUpper[i]) a = 1;
    occ[i] = a;
  }
  const photo = makeCanvas(ow, oh);
  const pctx = ctx2d(photo);
  pctx.imageSmoothingQuality = "high";
  pctx.drawImage(user, 0, 0, ow, oh);
  const occluders = makeCanvas(ow, oh);
  const octx = ctx2d(occluders);
  octx.drawImage(photo, 0, 0);
  octx.globalCompositeOperation = "destination-in";
  octx.imageSmoothingQuality = "high";
  if (keepUpper) {
    // Kenarı içe doğru yumuşat: dışa taşan alfa, komşu (silinecek) kumaşın
    // rengini kenar boyunca ince bir hale olarak geri getirir.
    const soft = boxBlur(occ, w, h, 1, 1);
    for (let i = 0; i < n; i++) if (keepUpper[i]) occ[i] = Math.min(1, Math.max(0, soft[i] * 2 - 1));
  }
  octx.drawImage(alphaCanvas(occ, w, h), rect.x, rect.y, rect.w, rect.h);
  const person = new Float32Array(n);
  for (let i = 0; i < n; i++) person[i] = 1 - conf[CLS.BG][i];
  return {
    AU, kind, ow, oh, rect, region, photo, occluders, person, fillRgb,
    field: frame ? bodyField(frame, kind === "upper" || AU.split.single ? null : AU.split.lower, w, h) : null,
    alphaProbe: makeCanvas(w, h),
    fillCanvas: makeCanvas(w, h),
    shadowCanvas: makeCanvas(w, h),
    hasErase: false,
  };
}

const COVERED = 2;
const ERASE = 1;
const KEEP = 0;
const NONE = -1;

/**
 * Silinecek eski kumaşı ve dolgu renklerini fillCanvas'a yazar.
 * ga: yeni kıyafetin ızgara çözünürlüğündeki alfası (0..1).
 */
function updateErase(L: UserLayers, ga: Float32Array) {
  const { AU, region, field, fillRgb } = L;
  const { w, h, cls, rgba, frame } = AU;
  const n = w * h;
  const fctx = ctx2d(L.fillCanvas);
  fctx.clearRect(0, 0, w, h);
  L.hasErase = true;
  if (!field || !frame) return;
  const { zone, qx, qy } = field;
  const st = new Int8Array(n).fill(NONE);
  for (let i = 0; i < n; i++) {
    if (!region[i]) continue;
    if (ga[i] > 0.5) {
      st[i] = COVERED;
      continue;
    }
    if (!zone[i]) {
      st[i] = ERASE; // vücut bölgesinin dışındaki bol kumaş
      continue;
    }
    // Eksen yönünde yeni kıyafet varsa bu piksel yeni kıyafetin dış
    // kenarında kalan eski kumaştır -> sil. Yoksa (yaka açıklığı, kısa
    // kolun altındaki ön kol, etek boyunun altı) alttaki katman olarak kalır.
    const x = i % w;
    const y = (i / w) | 0;
    const dx = qx[i] - x;
    const dy = qy[i] - y;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 1.5));
    let hit = false;
    for (let k = 1; k <= steps; k++) {
      const px = Math.round(x + (dx * k) / steps);
      const py = Math.round(y + (dy * k) / steps);
      if (px < 0 || py < 0 || px >= w || py >= h) break;
      if (ga[py * w + px] > 0.5) {
        hit = true;
        break;
      }
    }
    st[i] = hit ? ERASE : KEEP;
  }
  // Alt giyimde yeni bel eski belden aşağıdaysa arada eski kumaş şeridi
  // kalır. Bu şerit hemen üstündeki (alt giyim olmayan) kişi pikselinin
  // rengiyle doldurulur: üst giyim/ten aşağı doğru uzamış görünür.
  const over = new Map<number, number>();
  if (L.kind === "lower") {
    const maxGap = Math.round(frame.TL * 0.45);
    for (let x = 0; x < w; x++) {
      let srcY = -1;
      let run: number[] = [];
      for (let y = 0; y < h; y++) {
        const i = y * w + x;
        if (st[i] === KEEP) {
          if (srcY >= 0 && y - srcY <= maxGap) run.push(i);
          else {
            run = [];
            srcY = -1;
          }
          continue;
        }
        if (st[i] === COVERED) {
          if (run.length) {
            for (const j of run) over.set(j, srcY * w + x);
            // Eski belin üst kenarındaki karışık pikselleri de kapsa.
            for (let up = 0; up < 3 && srcY - up >= 0; up++) {
              const j = (srcY - up) * w + x;
              if (cls[j] === CLS.BG || region[j]) break;
              over.set(j, srcY * w + x);
            }
          }
          run = [];
          srcY = -1;
          continue;
        }
        run = [];
        srcY = st[i] === NONE && cls[i] !== CLS.BG ? y : -1;
      }
    }
    for (const j of over.keys()) st[j] = ERASE;
  }
  // İnce artıkları temizle: korunacak alan (komşu kişi pikselleriyle
  // birlikte) açma işleminden geçer; kaybolan parçalar silinir.
  const r = Math.max(2, Math.round(frame.SW * 0.045));
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i++) solid[i] = st[i] === KEEP || st[i] === COVERED || (st[i] === NONE && cls[i] !== CLS.BG) ? 1 : 0;
  const opened = dilate(erode(solid, w, h, r), w, h, r);
  for (let i = 0; i < n; i++) if (st[i] === KEEP && !opened[i]) st[i] = ERASE;
  // Yeni kıyafetin altındaki kenar pikselleri en yakın açık komşunun
  // durumunu alır: kenar yumuşaklığı doğru zemine karışsın.
  let er = new Uint8Array(n);
  for (let i = 0; i < n; i++) er[i] = st[i] === ERASE ? 1 : 0;
  for (let pass = 0; pass < 3; pass++) {
    const next = Uint8Array.from(er);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (st[i] !== COVERED || er[i]) continue;
        if ((x > 0 && er[i - 1]) || (x < w - 1 && er[i + 1]) || (y > 0 && er[i - w]) || (y < h - 1 && er[i + w])) next[i] = 1;
        else if ((x > 0 && cls[i - 1] === CLS.BG) || (x < w - 1 && cls[i + 1] === CLS.BG) || (y > 0 && cls[i - w] === CLS.BG) || (y < h - 1 && cls[i + w] === CLS.BG)) next[i] = 1;
      }
    }
    er = next;
  }
  // Maske kenarındaki eski kıyafet izini de kapsa (yalnız arka plana doğru).
  const grown = dilate(er, w, h, 4);
  for (let i = 0; i < n; i++) if (grown[i] && !er[i] && cls[i] === CLS.BG) er[i] = 1;
  // Izgara basamakları büyütülünce dalgalı kenar yapar: önce geniş
  // bulanıklaştır, sonra eşiği dikleştir (düzgün ama keskin kenar).
  const soft = boxBlur(Float32Array.from(er), w, h, 2, 2);
  const id = new ImageData(w, h);
  for (let i = 0; i < n; i++) {
    const s = Math.min(1, Math.max(0, (soft[i] - 0.3) / 0.4));
    id.data[i * 4] = fillRgb[i * 3];
    id.data[i * 4 + 1] = fillRgb[i * 3 + 1];
    id.data[i * 4 + 2] = fillRgb[i * 3 + 2];
    id.data[i * 4 + 3] = s * s * (3 - 2 * s) * 255;
  }
  if (over.size) {
    // Bel boşluğu: sınırın epey üstünden örnekle (sınıra yakın pikseller
    // eski kumaşın rengine bulanmıştır), sonra şerit içinde yumuşat ki
    // sütun sütun çizgi oluşmasın.
    const margin = Math.max(6, Math.round(frame.TL * 0.07));
    const inGap = new Float32Array(n);
    const planes = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    for (const [j, raw] of over) {
      let s0 = raw;
      for (let up = 0; up < margin; up++) {
        const t = s0 - w;
        if (t >= 0 && cls[t] !== CLS.BG && !region[t]) s0 = t;
        else break;
      }
      let cr = 0, cg = 0, cb = 0, cnt = 0;
      for (let dy = -2; dy <= 0; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const s1 = s0 + dy * w + dx;
          if (s1 < 0 || s1 >= n || cls[s1] === CLS.BG || region[s1]) continue;
          cr += rgba[s1 * 4];
          cg += rgba[s1 * 4 + 1];
          cb += rgba[s1 * 4 + 2];
          cnt++;
        }
      }
      if (!cnt) continue;
      inGap[j] = 1;
      planes[0][j] = cr / cnt;
      planes[1][j] = cg / cnt;
      planes[2][j] = cb / cnt;
    }
    const r2 = Math.max(2, Math.round(frame.SW * 0.06));
    const norm = boxBlur(inGap, w, h, r2, 1);
    const blurred = planes.map((p) => boxBlur(p, w, h, r2, 1));
    for (const j of over.keys()) {
      if (!inGap[j] || norm[j] <= 0) continue;
      id.data[j * 4] = blurred[0][j] / norm[j];
      id.data[j * 4 + 1] = blurred[1][j] / norm[j];
      id.data[j * 4 + 2] = blurred[2][j] / norm[j];
    }
  }
  fctx.putImageData(id, 0, 0);
}

function updateShadow(L: UserLayers, ga: Float32Array) {
  const { AU, person } = L;
  const { w, h, frame } = AU;
  const n = w * h;
  const sctx = ctx2d(L.shadowCanvas);
  sctx.clearRect(0, 0, w, h);
  if (!frame) return;
  // Temas gölgesi: kıyafet alfasının aşağı kaymış, bulanık kopyası; yalnız
  // kişinin üzerine düşer (arka plana düşen gölge çıkartma gibi durur).
  const r = Math.max(1, Math.round(frame.SW * 0.035));
  const dy = Math.max(1, Math.round(r * 0.8));
  const shifted = new Float32Array(n);
  for (let y = dy; y < h; y++) for (let x = 0; x < w; x++) shifted[y * w + x] = ga[(y - dy) * w + x];
  const bl = boxBlur(shifted, w, h, r, 2);
  const id = new ImageData(w, h);
  for (let i = 0; i < n; i++) {
    id.data[i * 4] = 20;
    id.data[i * 4 + 1] = 16;
    id.data[i * 4 + 2] = 12;
    id.data[i * 4 + 3] = bl[i] * person[i] * 0.34 * 255;
  }
  sctx.putImageData(id, 0, 0);
}

export interface RenderOptions {
  /** Sürükleme sırasında: silme/gölge katmanları yeniden hesaplanmaz. */
  fast?: boolean;
  /** Yalnız kullanıcının fotoğrafı (önce/sonra karşılaştırması). */
  original?: boolean;
}

/**
 * Kareyi çizer. garment: çıktı boyutunda kıyafet katmanı; rel: kıyafet
 * katmanına uygulanacak ek dönüşüm (katman zaten "pişirilmişse" birim).
 */
export function renderFrame(target: CanvasRenderingContext2D, L: UserLayers, garment: HTMLCanvasElement | null, rel: Matrix | null, opts: RenderOptions = {}) {
  const { rect, AU } = L;
  target.setTransform(1, 0, 0, 1, 0, 0);
  target.globalAlpha = 1;
  target.globalCompositeOperation = "source-over";
  target.drawImage(L.photo, 0, 0);
  if (opts.original || !garment) return;
  if (!(opts.fast && L.hasErase)) {
    const { w, h } = AU;
    const k = w / rect.w;
    const toGrid: Matrix = [k, 0, 0, k, -rect.x * k, -rect.y * k];
    const m = rel ? multiply(toGrid, rel) : toGrid;
    const pctx = ctx2d(L.alphaProbe, true);
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.clearRect(0, 0, w, h);
    pctx.imageSmoothingQuality = "high";
    pctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    pctx.drawImage(garment, 0, 0);
    const data = pctx.getImageData(0, 0, w, h).data;
    const ga = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) ga[i] = data[i * 4 + 3] / 255;
    updateErase(L, ga);
    updateShadow(L, ga);
  }
  target.imageSmoothingQuality = "high";
  target.drawImage(L.fillCanvas, rect.x, rect.y, rect.w, rect.h);
  target.drawImage(L.shadowCanvas, rect.x, rect.y, rect.w, rect.h);
  if (rel) target.setTransform(rel[0], rel[1], rel[2], rel[3], rel[4], rel[5]);
  target.drawImage(garment, 0, 0);
  target.setTransform(1, 0, 0, 1, 0, 0);
  target.drawImage(L.occluders, 0, 0);
}
