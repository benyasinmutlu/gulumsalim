// "Üzerimde Dene" penceresinin denetleyicisi: model yükleme, analiz, oturum,
// hareketler (sürükle / iki parmakla ölçekle-döndür / tekerlek / klavye) ve
// çizim. React bileşeni yalnız durumu gösterir ve olayları buraya iletir.
import { tryOnImageSrc, type TryOnKind } from "@/lib/tryon";
import { analyzeProduct, analyzeUser, candidateScore, IDENTITY, loadEngines, TryOnSession, type Analysis, type Engines, type ProductCandidate, type Transform } from "./index";
import { ctx2d, makeCanvas } from "./raster";

const STORAGE_KEY = "gs-tryon-photo";
/** Saklanan/işlenen kullanıcı fotoğrafının uzun kenarı. */
const PHOTO_LONG = 1280;
const MIN_SCALE = 0.4;
const MAX_SCALE = 2.5;
/** İlk açılışta en uygun ürün fotoğrafını bulmak için bakılan görsel sayısı. */
const AUTO_PICK_LIMIT = 4;

export type Stage = "models" | "photo" | "product" | "fit";
export type Notice = "no-person" | "box-fit" | "no-garment" | "basic";

export interface ViewState {
  /** idle: fotoğraf bekleniyor; working: hazırlanıyor; ready: çizildi. */
  phase: "idle" | "working" | "ready";
  stage: Stage | null;
  /** Model indirme ilerlemesi (0..1) ya da null. */
  progress: number | null;
  /** smart: kıyafet ayrıştırılıp vücuda oturtuldu; basic: ürün görseli elle yerleştirilir. */
  mode: "smart" | "basic" | null;
  notice: Notice | null;
  /** models: modeller yüklenemedi (yeniden denenebilir). */
  error: "models" | null;
  transform: Transform;
  compare: boolean;
  productIndex: number;
  canSave: boolean;
  width: number;
  height: number;
}

const INITIAL: ViewState = {
  phase: "idle",
  stage: null,
  progress: null,
  mode: null,
  notice: null,
  error: null,
  transform: IDENTITY,
  compare: false,
  productIndex: 0,
  canSave: false,
  width: 3,
  height: 4,
};

// ---------- fotoğraf saklama (yalnız bu cihazda) ----------
export function loadStoredPhoto(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}
export function clearStoredPhoto() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* depolama kapalı */
  }
}
function storePhoto(dataUrl: string) {
  try {
    localStorage.setItem(STORAGE_KEY, dataUrl);
  } catch {
    /* kota dolu: fotoğraf yalnız bu oturumda kullanılır */
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("görsel yüklenemedi"));
    img.src = src;
  });
}

function toPhotoCanvas(img: HTMLImageElement): HTMLCanvasElement {
  // <img> EXIF yönünü uygular; küçültme EXIF verisini (konum dahil) de atar.
  const s = Math.min(1, PHOTO_LONG / Math.max(img.naturalWidth, img.naturalHeight));
  const c = makeCanvas(img.naturalWidth * s, img.naturalHeight * s);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = "high";
  // Saydam PNG'ler siyah zemine düşmesin.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

/** Seçilen dosyayı küçültülmüş JPEG veri adresine çevirir ve cihazda saklar. */
export async function fileToPhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    if (!img.naturalWidth || !img.naturalHeight) throw new Error("boş görsel");
    const dataUrl = toPhotoCanvas(img).toDataURL("image/jpeg", 0.9);
    storePhoto(dataUrl);
    return dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------- oturumlar arası önbellek (sayfa geçişlerinde korunur) ----------
let userCache: { photo: string; canvas: HTMLCanvasElement; analysis: Analysis | null } | null = null;
const productCache = new Map<string, ProductCandidate | "none" | "tainted">();
const PRODUCT_CACHE_LIMIT = 8;

interface Pointer {
  x: number;
  y: number;
}

export class TryOnController {
  private state: ViewState = INITIAL;
  private readonly images: string[];
  private readonly kind: TryOnKind;
  private readonly onChange: (s: ViewState) => void;
  private canvas: HTMLCanvasElement | null = null;
  private loupe: HTMLCanvasElement | null = null;
  private engines: Engines | null = null;
  private photo: string | null = null;
  private user: { canvas: HTMLCanvasElement; analysis: Analysis | null } | null = null;
  private session: TryOnSession | null = null;
  private basicImage: HTMLImageElement | null = null;
  private transform: Transform = IDENTITY;
  private run = 0; // geçerli iş kimliği: eskiyen eşzamansız işler sonuç yazmaz
  private disposed = false;
  private autoPicked = false;
  private frame = 0;
  private bakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFast = false;
  private readonly pointers = new Map<number, Pointer>();
  private gesture: { t0: Transform; m0: Pointer; d0: number; a0: number; c0: Pointer } | null = null;
  loupeEnabled = false;

  constructor(opts: { images: string[]; kind: TryOnKind; onChange: (s: ViewState) => void }) {
    this.images = opts.images;
    this.kind = opts.kind;
    this.onChange = opts.onChange;
  }

  private set(patch: Partial<ViewState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  attach(canvas: HTMLCanvasElement | null, loupe: HTMLCanvasElement | null) {
    this.canvas = canvas;
    this.loupe = loupe;
    if (!canvas) return;
    if (this.state.phase === "ready") this.draw(false);
    else if (this.user) this.drawPlain(this.user.canvas); // hazırlanırken fotoğraf görünsün
  }

  dispose() {
    this.disposed = true;
    this.run++;
    if (this.frame) cancelAnimationFrame(this.frame);
    if (this.bakeTimer) clearTimeout(this.bakeTimer);
  }

  /** Modelleri arka planda indirmeye başlar (fotoğraf seçilmeden önce de çağrılabilir). */
  preload() {
    void this.ensureEngines().catch(() => {
      /* hata, fotoğraf seçildiğinde gösterilir */
    });
  }

  private async ensureEngines(): Promise<Engines> {
    if (this.engines) return this.engines;
    const engines = await loadEngines((loaded, total) => {
      if (this.state.stage === "models") this.set({ progress: total > 0 ? loaded / total : null });
    });
    this.engines = engines;
    return engines;
  }

  /** Kullanıcı fotoğrafını (veri adresi) ayarlar; null fotoğrafı kaldırır. */
  setPhoto(photo: string | null) {
    this.photo = photo;
    this.user = null;
    this.session = null;
    this.transform = IDENTITY;
    if (!photo) {
      this.run++;
      this.set({ ...INITIAL, productIndex: this.state.productIndex });
      return;
    }
    void this.process();
  }

  selectProduct(index: number) {
    if (index === this.state.productIndex || index < 0 || index >= this.images.length) return;
    this.autoPicked = true;
    this.transform = IDENTITY;
    this.set({ productIndex: index, transform: IDENTITY });
    if (this.photo) void this.process();
  }

  retry() {
    if (this.photo) void this.process();
  }

  private async nextFrame() {
    await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  }

  private async loadProduct(engines: Engines, index: number): Promise<ProductCandidate | "none" | "tainted"> {
    const url = this.images[index];
    const key = `${this.kind}|${url}`;
    const cached = productCache.get(key);
    if (cached) return cached;
    let result: ProductCandidate | "none" | "tainted";
    try {
      const img = await loadImage(tryOnImageSrc(url));
      try {
        result = analyzeProduct(engines, img, img.naturalWidth, img.naturalHeight, this.kind) ?? "none";
      } catch (err) {
        // Çapraz kaynaklı görsel piksel okutmaz (SecurityError).
        result = err instanceof DOMException && err.name === "SecurityError" ? "tainted" : "none";
      }
    } catch {
      result = "tainted"; // görsel sunucusu yanıt vermedi: özgün adresle yalnız çizim
    }
    if (productCache.size >= PRODUCT_CACHE_LIMIT) productCache.delete(productCache.keys().next().value as string);
    productCache.set(key, result);
    return result;
  }

  private async process() {
    const run = ++this.run;
    const photo = this.photo;
    if (!photo) return;
    const alive = () => run === this.run && !this.disposed;
    this.session = null;
    this.set({ phase: "working", stage: "photo", progress: null, error: null, notice: null, mode: null, canSave: false, compare: false, transform: this.transform });
    try {
      // 1) fotoğraf
      if (!this.user) {
        if (userCache && userCache.photo === photo) this.user = { canvas: userCache.canvas, analysis: userCache.analysis };
        else {
          const img = await loadImage(photo);
          if (!alive()) return;
          this.user = { canvas: toPhotoCanvas(img), analysis: null };
          // Eski sürümden kalan büyük kayıt varsa küçültülmüş haliyle değiştir.
          if (Math.max(img.naturalWidth, img.naturalHeight) > PHOTO_LONG) storePhoto(this.user.canvas.toDataURL("image/jpeg", 0.9));
        }
      }
      const user = this.user;
      this.set({ width: user.canvas.width, height: user.canvas.height });
      this.drawPlain(user.canvas);
      // 2) modeller
      let engines: Engines;
      try {
        if (!this.engines) this.set({ stage: "models", progress: 0 });
        engines = await this.ensureEngines();
      } catch {
        if (!alive()) return;
        await this.fallbackBasic(run, "models");
        return;
      }
      if (!alive()) return;
      // 3) kullanıcı analizi
      if (!user.analysis) {
        this.set({ stage: "photo", progress: null });
        await this.nextFrame();
        if (!alive()) return;
        user.analysis = analyzeUser(engines, user.canvas);
        userCache = { photo, canvas: user.canvas, analysis: user.analysis };
      }
      // 4) ürün
      this.set({ stage: "product" });
      await this.nextFrame();
      if (!alive()) return;
      let index = this.state.productIndex;
      let candidate = await this.loadProduct(engines, index);
      if (!alive()) return;
      if (!this.autoPicked) {
        // İlk açılış: önden çekilmiş, kıyafeti net gösteren fotoğrafı seç.
        this.autoPicked = true;
        let best = typeof candidate === "string" ? -1 : candidateScore(candidate);
        for (let i = 0; i < Math.min(this.images.length, AUTO_PICK_LIMIT) && best < 2.5; i++) {
          if (i === index) continue;
          await this.nextFrame();
          if (!alive()) return;
          const other = await this.loadProduct(engines, i);
          if (!alive()) return;
          if (typeof other === "string") continue;
          const score = candidateScore(other);
          if (score > best + 0.4) {
            best = score;
            index = i;
            candidate = other;
          }
        }
        if (index !== this.state.productIndex) this.set({ productIndex: index });
      }
      if (typeof candidate === "string") {
        await this.fallbackBasic(run, candidate === "tainted" ? "basic" : "no-garment");
        return;
      }
      // 5) oturt + çiz
      this.set({ stage: "fit" });
      await this.nextFrame();
      if (!alive()) return;
      const session = TryOnSession.create(user.canvas, user.analysis, candidate);
      if (!session) {
        await this.fallbackBasic(run, "no-garment");
        return;
      }
      this.session = session;
      this.basicImage = null;
      if (this.transform !== IDENTITY) session.bake(this.transform);
      const notice: Notice | null = !session.info.personFound ? "no-person" : session.info.mode === "box" ? "box-fit" : null;
      this.set({ phase: "ready", stage: null, mode: "smart", notice, canSave: true, width: session.info.width, height: session.info.height });
      this.draw(false);
    } catch {
      if (!alive()) return;
      await this.fallbackBasic(run, "basic");
    }
  }

  /** Akıllı yol çalışmadı: ürün görselinin tamamı elle yerleştirilir (eski davranış). */
  private async fallbackBasic(run: number, reason: "models" | Notice) {
    const user = this.user;
    if (!user) return;
    const url = this.images[this.state.productIndex];
    let img: HTMLImageElement | null = null;
    let canSave = true;
    try {
      img = await loadImage(tryOnImageSrc(url));
    } catch {
      try {
        img = await loadImage(url); // çapraz kaynak: yalnız çizilir, kaydedilemez
        canSave = false;
      } catch {
        img = null;
      }
    }
    if (run !== this.run || this.disposed) return;
    if (img && !/^(\/|data:)/.test(img.src) && new URL(img.src, location.href).origin !== location.origin) canSave = false;
    this.basicImage = img;
    this.session = null;
    this.set({
      phase: "ready",
      stage: null,
      mode: "basic",
      error: reason === "models" ? "models" : null,
      notice: reason === "models" ? "basic" : reason,
      canSave: canSave && !!img,
      width: user.canvas.width,
      height: user.canvas.height,
    });
    this.draw(false);
  }

  // ---------- çizim ----------
  private drawPlain(source: HTMLCanvasElement) {
    const canvas = this.canvas;
    if (!canvas) return;
    if (canvas.width !== source.width || canvas.height !== source.height) {
      canvas.width = source.width;
      canvas.height = source.height;
    }
    ctx2d(canvas).drawImage(source, 0, 0);
  }

  private draw(fast: boolean) {
    const canvas = this.canvas;
    const user = this.user;
    if (!canvas || !user || this.state.phase !== "ready") return;
    const t = this.transform;
    if (this.session) {
      const { width, height } = this.session.info;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      this.session.draw(canvas, t, { fast, original: this.state.compare });
      return;
    }
    this.drawPlain(user.canvas);
    const img = this.basicImage;
    if (!img || this.state.compare) return;
    const ctx = ctx2d(canvas);
    const { w, h, cx, cy } = this.basicBox();
    ctx.save();
    ctx.translate(cx + t.dx, cy + t.dy);
    ctx.rotate(t.rotation);
    ctx.scale(t.scale, t.scale);
    ctx.globalAlpha = 0.96;
    try {
      ctx.drawImage(img, -w / 2, -h / 2, w, h);
    } finally {
      ctx.restore();
    }
  }

  private schedule(fast: boolean) {
    this.pendingFast = this.pendingFast || fast;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const f = this.pendingFast;
      this.pendingFast = false;
      this.draw(f && !!this.session);
    });
  }

  /** Hareket bitince: kıyafeti tam kalitede yeniden işle ve silme katmanını güncelle. */
  private commitSoon(delay: number) {
    if (this.bakeTimer) clearTimeout(this.bakeTimer);
    this.bakeTimer = setTimeout(() => {
      this.bakeTimer = null;
      if (this.disposed || this.state.phase !== "ready") return;
      this.session?.bake(this.transform);
      this.pendingFast = false;
      this.draw(false);
    }, delay);
  }

  private clamp(t: Transform): Transform {
    const lim = Math.max(this.state.width, this.state.height) * 2;
    return {
      dx: Math.min(lim, Math.max(-lim, t.dx)),
      dy: Math.min(lim, Math.max(-lim, t.dy)),
      scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, t.scale)),
      rotation: Math.min(Math.PI, Math.max(-Math.PI, t.rotation)),
    };
  }

  /** Elle ayarı günceller. live: hareket sürüyor (hızlı önizleme). */
  setTransform(patch: Partial<Transform>, live = false) {
    if (this.state.phase !== "ready") return;
    this.transform = this.clamp({ ...this.transform, ...patch });
    this.set({ transform: this.transform, compare: false });
    this.schedule(true);
    this.commitSoon(live ? 220 : 60);
  }

  reset() {
    this.setTransform({ ...IDENTITY });
  }

  setCompare(on: boolean) {
    if (this.state.phase !== "ready" || on === this.state.compare) return;
    this.set({ compare: on });
    this.schedule(false);
  }

  // ---------- hareketler ----------
  private toCanvas(e: { clientX: number; clientY: number }): Pointer {
    const canvas = this.canvas;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return { x: ((e.clientX - rect.left) / rect.width) * canvas.width, y: ((e.clientY - rect.top) / rect.height) * canvas.height };
  }

  private startGesture() {
    const pts = [...this.pointers.values()];
    if (pts.length === 0) {
      this.gesture = null;
      return;
    }
    const m0 = pts.length > 1 ? { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 } : pts[0];
    const d0 = pts.length > 1 ? Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) : 0;
    const a0 = pts.length > 1 ? Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) : 0;
    this.gesture = { t0: this.transform, m0, d0, a0, c0: { x: this.transform.dx, y: this.transform.dy } };
  }

  pointerDown(e: PointerEvent) {
    if (this.state.phase !== "ready") return;
    const touchLoupe = this.loupeEnabled && e.pointerType !== "mouse";
    this.hideLoupe();
    if (touchLoupe) {
      this.showLoupe(e);
      return;
    }
    try {
      // Parmak tuvalden taşsa da hareket sürsün.
      this.canvas?.setPointerCapture(e.pointerId);
    } catch {
      /* yakalama desteklenmiyorsa sürükleme yine çalışır */
    }
    this.pointers.set(e.pointerId, this.toCanvas(e));
    this.startGesture();
  }

  pointerMove(e: PointerEvent) {
    if (this.state.phase !== "ready") return;
    if (!this.pointers.has(e.pointerId)) {
      // Fare gezinirken (ya da dokunmatikte büyüteç kipinde) mercek.
      if (this.loupeEnabled && (e.pointerType === "mouse" ? this.pointers.size === 0 : e.buttons !== 0 || e.pressure > 0)) this.showLoupe(e);
      return;
    }
    this.pointers.set(e.pointerId, this.toCanvas(e));
    const g = this.gesture;
    if (!g) return;
    const pts = [...this.pointers.values()];
    if (pts.length === 1) {
      this.setTransform({ dx: g.c0.x + (pts[0].x - g.m0.x), dy: g.c0.y + (pts[0].y - g.m0.y) }, true);
      return;
    }
    // İki parmak: orta nokta etrafında ölçek + dönme + kaydırma.
    const m = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    const d = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    const a = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
    const s = g.d0 > 4 ? d / g.d0 : 1;
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, g.t0.scale * s));
    const k = scale / g.t0.scale;
    const rot = a - g.a0;
    // Kıyafet merkezinin (C + kaydırma) orta noktaya göre konumu döner/ölçeklenir.
    const centre = this.centre();
    const px = centre.x + g.c0.x - g.m0.x;
    const py = centre.y + g.c0.y - g.m0.y;
    const cos = Math.cos(rot) * k;
    const sin = Math.sin(rot) * k;
    this.setTransform({ dx: m.x + cos * px - sin * py - centre.x, dy: m.y + sin * px + cos * py - centre.y, scale, rotation: g.t0.rotation + rot }, true);
  }

  pointerUp(e: PointerEvent) {
    if (!this.pointers.delete(e.pointerId)) {
      if (e.pointerType !== "mouse") this.hideLoupe();
      return;
    }
    this.startGesture(); // kalan parmakla sürüklemeye devam
    if (this.pointers.size === 0) this.commitSoon(0);
  }

  pointerLeave() {
    this.hideLoupe();
  }

  /** Kıyafetin dönme/ölçek merkezi (çıktı pikseli). */
  private centre(): Pointer {
    if (this.session) return this.session.centre;
    const box = this.basicBox();
    return { x: box.cx, y: box.cy };
  }

  /** Temel yerleşim: ürün görseli genişliğin ~%46'sı; türe göre üstten. */
  private basicBox() {
    const img = this.basicImage;
    const cw = this.canvas?.width ?? this.state.width;
    const ch = this.canvas?.height ?? this.state.height;
    const w = cw * 0.46;
    const h = img && img.naturalWidth ? (img.naturalHeight / img.naturalWidth) * w : w;
    return { w, h, cx: cw / 2, cy: ch * (this.kind === "lower" ? 0.5 : 0.24) + h / 2 };
  }

  wheel(e: WheelEvent) {
    if (this.state.phase !== "ready") return;
    e.preventDefault();
    const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.setTransform({ scale: this.transform.scale * Math.exp(-step * 0.0015) }, true);
  }

  /** Klavye: oklar kaydırır, +/- ölçekler, [ ] döndürür, 0 sıfırlar. İşlediyse true. */
  key(e: KeyboardEvent): boolean {
    if (this.state.phase !== "ready") return false;
    const step = e.shiftKey ? 20 : 5;
    const t = this.transform;
    switch (e.key) {
      case "ArrowLeft": this.setTransform({ dx: t.dx - step }); return true;
      case "ArrowRight": this.setTransform({ dx: t.dx + step }); return true;
      case "ArrowUp": this.setTransform({ dy: t.dy - step }); return true;
      case "ArrowDown": this.setTransform({ dy: t.dy + step }); return true;
      case "+": case "=": this.setTransform({ scale: t.scale * 1.03 }); return true;
      case "-": case "_": this.setTransform({ scale: t.scale / 1.03 }); return true;
      case "[": this.setTransform({ rotation: t.rotation - Math.PI / 90 }); return true;
      case "]": this.setTransform({ rotation: t.rotation + Math.PI / 90 }); return true;
      case "0": this.reset(); return true;
      default: return false;
    }
  }

  // ---------- büyüteç ----------
  private showLoupe(e: { clientX: number; clientY: number; pointerType?: string }) {
    const canvas = this.canvas;
    const loupe = this.loupe;
    if (!canvas || !loupe) return;
    const ctx = loupe.getContext("2d");
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const R = loupe.width / 2;
    const ZOOM = 2.4;
    const p = this.toCanvas(e);
    // Kaynak: tuvalde, ekrandaki R/ZOOM yarıçapına karşılık gelen bölge.
    const sr = (R / ZOOM) * (canvas.width / rect.width) * (loupe.clientWidth ? loupe.width / loupe.clientWidth : 1);
    ctx.clearRect(0, 0, R * 2, R * 2);
    ctx.save();
    ctx.beginPath();
    ctx.arc(R, R, R - 3, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = "#f2efe9";
    ctx.fillRect(0, 0, R * 2, R * 2);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, p.x - sr, p.y - sr, sr * 2, sr * 2, 0, 0, R * 2, R * 2);
    ctx.restore();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(R, R, R - 3, 0, Math.PI * 2);
    ctx.stroke();
    const size = loupe.clientWidth || R;
    const x = e.clientX - rect.left - size / 2;
    // Dokunmatikte parmağın üstünde, farede imlecin yukarısında dursun.
    let y = e.clientY - rect.top - size - (e.pointerType === "mouse" ? 18 : 46);
    if (y < -size * 0.4) y = e.clientY - rect.top + 28;
    loupe.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    loupe.style.opacity = "1";
  }

  hideLoupe() {
    if (this.loupe) this.loupe.style.opacity = "0";
  }

  // ---------- kaydet ----------
  /** Sonuç görselini JPEG olarak verir (çapraz kaynaklı görselde null). */
  async snapshot(): Promise<Blob | null> {
    const canvas = this.canvas;
    if (!canvas || !this.state.canSave) return null;
    if (this.state.compare) {
      this.state = { ...this.state, compare: false };
      this.draw(false);
      this.onChange(this.state);
    }
    try {
      return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    } catch {
      return null;
    }
  }
}
