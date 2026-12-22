// "Üzerimde Dene" motoru: bileşen bu modülü yalnız pencere açıldığında
// dinamik olarak yükler (ürün sayfasının ilk JS'ine girmez).
//
// Akış: kullanıcı fotoğrafı ve ürün fotoğrafı ayrı ayrı analiz edilir
// (analyze.ts) -> ürün fotoğrafından yalnız ürünün kendi parçası kesilir
// (garment.ts) -> vücut noktalarına göre kullanıcıya oturtulur (garment.ts)
// -> katmanlar birleştirilir (compose.ts). Her şey tarayıcıda çalışır.
import { analyze, analyzeCutout, type Analysis } from "./analyze";
import { invert, matrixOf, multiply, prepareUser, renderFrame, type RenderOptions, type UserLayers } from "./compose";
import { extractGarment, fitGarment, IDENTITY, warpGarment, type Fit, type Garment, type GarmentKind, type Transform } from "./garment";
import type { Engines } from "./models";
import { ctx2d, makeCanvas } from "./raster";

export { loadEngines, MODEL_TOTAL_BYTES } from "./models";
export type { Engines } from "./models";
export { IDENTITY } from "./garment";
export type { GarmentKind, Transform } from "./garment";
export type { Analysis } from "./analyze";

/** Çıktı tuvalinin uzun kenarı (piksel). */
const OUTPUT_LONG = 1024;

export interface ProductCandidate {
  analysis: Analysis;
  garment: Garment;
  /** Poz hizalamasına uygun mu (önden, omuzlar açık). */
  aligned: boolean;
}

/** Ürün fotoğrafını analiz eder ve kıyafeti çıkarır. Kıyafet yoksa null. */
export function analyzeProduct(engines: Engines, image: CanvasImageSource, width: number, height: number, kind: GarmentKind): ProductCandidate | null {
  // Analiz ve kesim aynı tuval üzerinden yapılır (uzun kenar en çok 1400).
  const s = Math.min(1, 1400 / Math.max(width, height));
  const canvas = makeCanvas(width * s, height * s);
  const ctx = ctx2d(canvas, true);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  ctx.getImageData(0, 0, 1, 1); // çapraz kaynaklıysa burada SecurityError fırlatır
  const analysis = analyzeCutout(canvas) ?? analyze(engines, canvas);
  const garment = extractGarment(analysis, canvas, kind);
  if (!garment) return null;
  return { analysis, garment, aligned: !!analysis.frame && analysis.frame.frontal };
}

/** Ürün fotoğrafı adayının "deneme"ye uygunluğu (büyük = daha iyi). */
export function candidateScore(c: ProductCandidate): number {
  const f = c.analysis.frame;
  return (c.aligned ? 2 : 0) + (f && f.front ? 0.5 : 0) + Math.min(0.5, c.garment.areaFraction * 2);
}

export interface SessionInfo {
  width: number;
  height: number;
  /** "pose": vücuda göre oturtuldu; "box": poz bulunamadı, kutuya göre. */
  mode: "pose" | "box";
  /** Kullanıcı fotoğrafında kişi/kıyafet bulundu mu. */
  personFound: boolean;
}

/** Bir kullanıcı fotoğrafı + bir ürün için çizim oturumu. */
export class TryOnSession {
  readonly info: SessionInfo;
  private readonly layers: UserLayers;
  private readonly fit: Fit;
  private readonly product: ProductCandidate;
  private baked: Transform = IDENTITY;
  private readonly garmentCanvas: HTMLCanvasElement;

  private constructor(layers: UserLayers, fit: Fit, product: ProductCandidate, info: SessionInfo) {
    this.layers = layers;
    this.fit = fit;
    this.product = product;
    this.info = info;
    this.garmentCanvas = makeCanvas(info.width, info.height);
    this.bake(IDENTITY);
  }

  /** Kullanıcı analizi + ürün adayıyla oturum kurar; oturtulamazsa null. */
  static create(user: HTMLCanvasElement, AU: Analysis, product: ProductCandidate): TryOnSession | null {
    const s = Math.min(1, OUTPUT_LONG / Math.max(user.width, user.height));
    const ow = Math.max(1, Math.round(user.width * s));
    const oh = Math.max(1, Math.round(user.height * s));
    const kind = product.garment.kind;
    const layers = prepareUser(AU, user, kind, ow, oh);
    const fit = fitGarment(product.garment, product.analysis, AU, layers.region, ow);
    if (!fit) return null;
    return new TryOnSession(layers, fit, product, { width: ow, height: oh, mode: fit.mode, personFound: AU.personFraction > 0.02 });
  }

  /** Elle ayarın dönme/ölçek merkezi (çıktı pikseli). */
  get centre(): { x: number; y: number } {
    return this.fit.centre;
  }

  /** Elle ayarı kıyafet katmanına işler (tam kalite; ~20-40 ms). */
  bake(t: Transform) {
    const { width, height } = this.info;
    const data = warpGarment(this.product.garment, this.product.analysis, this.fit, width, height, t);
    ctx2d(this.garmentCanvas).putImageData(data, 0, 0);
    this.baked = { ...t };
  }

  /**
   * Kareyi hedef tuvale çizer. Dönüşüm son "pişirilen"den farklıysa kıyafet
   * katmanı tuval dönüşümüyle çizilir (sürükleme sırasında akıcı önizleme).
   */
  draw(target: HTMLCanvasElement, t: Transform, opts: RenderOptions = {}) {
    const ctx = ctx2d(target);
    const b = this.baked;
    const same = b.dx === t.dx && b.dy === t.dy && b.scale === t.scale && b.rotation === t.rotation;
    const rel = same ? null : multiply(matrixOf(t, this.fit.centre), invert(matrixOf(b, this.fit.centre)));
    renderFrame(ctx, this.layers, this.garmentCanvas, rel, opts);
  }
}

/** Kullanıcı fotoğrafını analiz eder. */
export function analyzeUser(engines: Engines, user: HTMLCanvasElement): Analysis {
  return analyze(engines, user);
}
