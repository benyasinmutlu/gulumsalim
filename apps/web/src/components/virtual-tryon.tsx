"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { tryOnImageSrc, type TryOnPlacement } from "@/lib/tryon";

// Sanal Deneme (büyüteç): kullanıcı kendi fotoğrafını yükler; tarayıcıda
// (MediaPipe selfie_multiclass, ÜCRETSİZ + client-side + GPU'suz, Apache-2.0)
// "kıyafet" bölgesi segment edilir ve ürün görseli bu bölgeye giydirilir.
// Fotoğraf localStorage'da kalır - SUNUCUYA GİTMEZ (gizlilik + sıfır maliyet).
// Büyüteç: fareyle gezerken bölgeyi yakınlaştıran mercek. Çizim-only compositing
// (getImageData/toDataURL yok) → S3 cross-origin görselleri canvas'ı "taint"
// etse bile sorun olmaz.
//
// WASM dosyaları kendi sitemizden gelir: scripts/copy-mediapipe-wasm.mjs her
// dev/build'de yüklü @mediapipe/tasks-vision paketinden public/mediapipe/wasm'a
// kopyalar (JS ve WASM sürümü hep aynı). Eskiden jsdelivr'dan 0.10.14 WASM'ı
// çekiliyordu: hem paket 1.0.1 ile uyuşmuyordu hem de canlıdaki CSP script'i
// engellediği için kıyafet ayırma hiç çalışmıyordu (2026-12-22 canlı testi).
// Model Google'ın deposundan gelir; proxy.ts CSP'si yalnız o yolu açar.

const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite";
const WASM_URL = "/mediapipe/wasm";
const CLOTHES_CATEGORY = 4; // 0 arka plan,1 saç,2 gövde-cilt,3 yüz-cilt,4 KIYAFET,5 diğer
const STORAGE_KEY = "gs-tryon-photo";
const CW = 440;
const CH = 580;

// placement "top": üst giyim/elbise - ürün omuz hizasından başlar. "bottom":
// alt giyim - ürün kıyafet bölgesinin bel hizasından başlar (bkz. lib/tryon.ts).
interface Props {
  productImage: string | null;
  productName: string;
  placement?: TryOnPlacement;
}

// segmenter tekil (singleton) - model bir kez indirilir.
let segmenterPromise: Promise<{ segment: (img: HTMLImageElement) => { categoryMask?: { width: number; height: number; getAsUint8Array: () => Uint8Array; close?: () => void } } }> | null = null;
async function getSegmenter() {
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const mod = await import("@mediapipe/tasks-vision");
      const vision = await mod.FilesetResolver.forVisionTasks(WASM_URL);
      return mod.ImageSegmenter.createFromOptions(vision, {
        baseOptions: { modelAssetPath: MODEL_URL },
        runningMode: "IMAGE",
        outputCategoryMask: true,
        outputConfidenceMasks: false,
      });
    })();
    // Ağ kesintisi gibi geçici bir hata oturum boyunca kalıcı olmasın: bir
    // sonraki fotoğrafta yeniden denenir.
    segmenterPromise.catch(() => {
      segmenterPromise = null;
    });
  }
  return segmenterPromise;
}

type Segmenter = Awaited<ReturnType<typeof getSegmenter>>;
type Box = { x0: number; y0: number; x1: number; y1: number };
interface ClothesMask {
  canvas: HTMLCanvasElement; // kıyafet pikselleri alfa=255, gerisi şeffaf
  bbox: Box; // normalize kıyafet kutusu
}

// Görseldeki kıyafet (kategori 4) maskesi. Kıyafet görselin %2'sinden azsa
// (kötü poz, kıyafetsiz görsel) null döner.
function clothesMask(seg: Segmenter, img: HTMLImageElement): ClothesMask | null {
  const mask = seg.segment(img).categoryMask;
  if (!mask) return null;
  try {
    const w = mask.width;
    const h = mask.height;
    const data = mask.getAsUint8Array();
    const m = document.createElement("canvas");
    m.width = w;
    m.height = h;
    const mctx = m.getContext("2d");
    if (!mctx) return null;
    const id = mctx.createImageData(w, h);
    let minX = w, minY = h, maxX = 0, maxY = 0, cnt = 0;
    for (let i = 0; i < w * h; i++) {
      if (data[i] === CLOTHES_CATEGORY) {
        id.data[i * 4 + 3] = 255;
        const x = i % w;
        const y = (i / w) | 0;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        cnt++;
      }
    }
    if (cnt <= w * h * 0.02) return null;
    mctx.putImageData(id, 0, 0);
    return { canvas: m, bbox: { x0: minX / w, y0: minY / h, x1: (maxX + 1) / w, y1: (maxY + 1) / h } };
  } finally {
    mask.close?.();
  }
}

// Ürün fotoğrafından yalnız kıyafeti kesen tuval (kenarlar hafif yumuşatılır).
function garmentCutout(img: HTMLImageElement, found: ClothesMask): ClothesMask | null {
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext("2d");
  if (!ctx || !c.width || !c.height) return null;
  ctx.drawImage(img, 0, 0);
  ctx.globalCompositeOperation = "destination-in";
  ctx.filter = "blur(1.5px)";
  ctx.drawImage(found.canvas, 0, 0, c.width, c.height);
  ctx.filter = "none";
  ctx.globalCompositeOperation = "source-over";
  return { canvas: c, bbox: found.bbox };
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

export default function VirtualTryOn({ productImage, productName, placement = "top" }: Props) {
  const [open, setOpen] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [opacity, setOpacity] = useState(0.95);
  const [ready, setReady] = useState(false);

  const displayRef = useRef<HTMLCanvasElement>(null);
  const magRef = useRef<HTMLCanvasElement>(null);
  const personImgRef = useRef<HTMLImageElement | null>(null);
  const productImgRef = useRef<HTMLImageElement | null>(null);
  const garmentRef = useRef<ClothesMask | null>(null); // ürün fotoğrafından kesilen kıyafet
  const maskRef = useRef<HTMLCanvasElement | null>(null);
  const bboxRef = useRef<Box>({ x0: 0.2, y0: 0.15, x1: 0.8, y1: 0.6 }); // kıyafet kutusu (normalize)
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const redrawRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (open && !photo) {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) setPhoto(saved);
    }
  }, [open, photo]);

  // Ürün görselini yükle (yalnız pencere açıkken; sayfa açılışında ek istek
  // ve model indirmesi olmasın) ve ürün fotoğrafından yalnız kıyafeti kes:
  // fon, mankenin yüzü/teni bindirmeye girmesin (2026-12-22 denetimi: tüm
  // fotoğraf dikdörtgen olarak yapıştırılıyordu).
  useEffect(() => {
    if (!productImage || !open) return;
    let cancelled = false;
    garmentRef.current = null;
    const sameOrigin = tryOnImageSrc(productImage);
    // Çapraz kaynaklı görsel (izinli host dışı ya da görsel sunucusu yedeği)
    // yalnız çizilir; model onu okuyamaz.
    let crossOrigin = sameOrigin === productImage && /^https?:/i.test(productImage);
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      productImgRef.current = img;
      redrawRef.current();
      if (crossOrigin) return;
      getSegmenter()
        .then((seg) => {
          if (cancelled) return;
          const found = clothesMask(seg, img);
          garmentRef.current = found ? garmentCutout(img, found) : null;
          redrawRef.current();
        })
        .catch(() => {
          /* kesilemezse ürün görselinin tamamı kullanılır */
        });
    };
    img.onerror = () => {
      // Görsel sunucusuna ulaşılamazsa orijinal adresle yalnız çizim yapılır.
      if (cancelled || crossOrigin || sameOrigin === productImage) return;
      crossOrigin = true;
      img.src = productImage;
    };
    img.src = sameOrigin; // crossOrigin YOK: aynı kaynak ya da yalnızca çizim
    return () => {
      cancelled = true;
    };
  }, [productImage, open]);

  // fotoğraf değişince: yükle + segment et
  useEffect(() => {
    if (!open || !photo) return;
    let cancelled = false;
    setReady(false);
    (async () => {
      try {
        setStatus("Fotoğraf yükleniyor…");
        const img = await loadImage(photo);
        if (cancelled) return;
        personImgRef.current = img;
        redrawRef.current();
        setStatus("Kıyafet bölgesi ayrılıyor… (ilk seferde model iniyor)");
        const seg = await getSegmenter();
        if (cancelled) return;
        // Kıyafet bölgesi bulunduysa ürünü o maskeye kırp; bulunamadıysa
        // (kötü poz/foto) maskeyi kullanma - ürün kırpılmadan görünür ve elle
        // konumlandırılabilir, kaybolmaz.
        const found = clothesMask(seg, img);
        maskRef.current = found?.canvas ?? null;
        if (found) bboxRef.current = found.bbox;
        if (cancelled) return;
        setStatus("");
        setReady(true);
        redrawRef.current();
      } catch {
        // Segmentasyon başarısızsa: yine de manuel overlay ile çalışsın.
        setStatus("Otomatik kıyafet ayırma bu tarayıcıda çalışmadı — ürünü elle sürükleyip ölçekleyebilirsin.");
        setReady(true);
        redrawRef.current();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, photo]);

  const redraw = useCallback(() => {
    const canvas = displayRef.current;
    const person = personImgRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, CW, CH);
    ctx.fillStyle = "#f2efe9";
    ctx.fillRect(0, 0, CW, CH);
    if (!person) return;

    const s = Math.min(CW / person.width, CH / person.height);
    const pw = person.width * s;
    const ph = person.height * s;
    const px = (CW - pw) / 2;
    const py = (CH - ph) / 2;
    ctx.drawImage(person, px, py, pw, ph);

    const garment = garmentRef.current;
    const product = productImgRef.current;
    if (!garment && !product) return;
    const bb = bboxRef.current;
    const bx = px + bb.x0 * pw;
    const by = py + bb.y0 * ph;
    const bw = (bb.x1 - bb.x0) * pw;
    const bh = (bb.y1 - bb.y0) * ph;

    let source: CanvasImageSource;
    let dx: number, dy: number, dw: number, dh: number;
    if (garment) {
      // Kesilmiş kıyafetin kutusu kullanıcının kıyafet kutusuna oturtulur:
      // genişliğe göre ölçek; üst giyimde üst kenarlar, alt giyimde alt
      // kenarlar hizalanır.
      const g = garment.canvas;
      const gx0 = garment.bbox.x0 * g.width;
      const gy0 = garment.bbox.y0 * g.height;
      const gy1 = garment.bbox.y1 * g.height;
      const gw = Math.max(1, (garment.bbox.x1 - garment.bbox.x0) * g.width);
      const ps = (bw / gw) * scale * 1.04;
      source = g;
      dw = g.width * ps;
      dh = g.height * ps;
      dx = bx + (bw - gw * ps) / 2 - gx0 * ps + offset.x;
      dy = (placement === "bottom" ? by + bh - gy1 * ps : by - gy0 * ps) + offset.y;
    } else {
      // Kıyafet kesilemediyse (çapraz kaynaklı görsel, kıyafetsiz ürün
      // fotoğrafı) eski davranış: ürün görselinin tamamı. Bir tişört gövde
      // GENİŞLİĞİNİ kaplar; genişliğe göre ölçekle ve üstten (omuz/yaka)
      // hizala. Alt giyim bel hizasından (maskenin ~%42'si) başlatılır.
      const p = product!;
      const ps = (bw / p.width) * scale * 1.08;
      source = p;
      dw = p.width * ps;
      dh = p.height * ps;
      dx = bx + (bw - dw) / 2 + offset.x;
      dy = (placement === "bottom" ? by + bh * 0.42 - dh * 0.02 : by - dh * 0.05) + offset.y;
    }

    const off = document.createElement("canvas");
    off.width = CW;
    off.height = CH;
    const octx = off.getContext("2d");
    if (!octx) return;
    octx.drawImage(source, dx, dy, dw, dh);
    if (maskRef.current) {
      // kıyafet maskesine kırp; kenarı hafif bulanıklaştır (feather) ki keskin
      // ve yapay durmasın.
      octx.globalCompositeOperation = "destination-in";
      octx.filter = "blur(2.2px)";
      octx.drawImage(maskRef.current, px, py, pw, ph);
      octx.filter = "none";
      octx.globalCompositeOperation = "source-over";
    }
    ctx.globalAlpha = opacity;
    ctx.drawImage(off, 0, 0);
    ctx.globalAlpha = 1;
  }, [scale, offset, opacity, placement]);

  useEffect(() => {
    redrawRef.current = redraw;
    redraw();
  }, [redraw]);

  function handleFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      try {
        localStorage.setItem(STORAGE_KEY, url);
      } catch {
        /* fotoğraf büyükse localStorage dolabilir - sorun değil, oturumluk kullanılır */
      }
      setScale(1);
      setOffset({ x: 0, y: 0 });
      maskRef.current = null;
      setPhoto(url);
    };
    reader.readAsDataURL(file);
  }

  // Sürükleme + büyüteç. Pointer Events fare, dokunmatik ve kalemi tek yoldan
  // işler (eskiden yalnız fare olayları vardı; telefonda ürün sürüklenemiyordu).
  // Büyüteç yalnız farede: dokunmatikte parmak merceği zaten kapatır.
  function onMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = displayRef.current;
    const mag = magRef.current;
    if (!canvas || !mag) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * CW;
    const y = ((e.clientY - rect.top) / rect.height) * CH;
    if (dragRef.current) {
      setOffset({ x: dragRef.current.ox + (x - dragRef.current.sx), y: dragRef.current.oy + (y - dragRef.current.sy) });
      return;
    }
    if (e.pointerType !== "mouse") return;
    const mctx = mag.getContext("2d");
    if (!mctx) return;
    const R = 90;
    const Z = 2.2;
    mctx.clearRect(0, 0, R * 2, R * 2);
    mctx.save();
    mctx.beginPath();
    mctx.arc(R, R, R, 0, Math.PI * 2);
    mctx.clip();
    mctx.drawImage(canvas, x - R / Z, y - R / Z, (R * 2) / Z, (R * 2) / Z, 0, 0, R * 2, R * 2);
    mctx.restore();
    mctx.strokeStyle = "#806a4f";
    mctx.lineWidth = 3;
    mctx.beginPath();
    mctx.arc(R, R, R - 2, 0, Math.PI * 2);
    mctx.stroke();
    mag.style.left = `${e.clientX - rect.left - R}px`;
    mag.style.top = `${e.clientY - rect.top - R - 200}px`;
    mag.style.display = "block";
  }

  return (
    <>
      <button type="button" className="btn-tryon" onClick={() => setOpen(true)}>
        <i className="fas fa-wand-magic-sparkles" /> Üzerimde Dene
      </button>

      {open && (
        <div className="tryon-backdrop" onClick={() => setOpen(false)}>
          <div className="tryon-modal" onClick={(e) => e.stopPropagation()}>
            <div className="tryon-head">
              <strong>
                <i className="fas fa-wand-magic-sparkles" /> Üzerimde Dene — {productName}
              </strong>
              <button type="button" className="tryon-close" onClick={() => setOpen(false)} aria-label="Kapat">
                <i className="fas fa-times" />
              </button>
            </div>

            {!photo ? (
              <>
                {/* bkz. denetim raporu madde 13: "kısa onboarding ve gizlilik
                    açıklaması eklensin" - önceden sadece yükleme kutusunun
                    altında tek satırlık bir gizlilik notu vardı, özelliğin
                    nasıl çalıştığını anlatan bir adım yoktu. */}
                <div className="tryon-onboarding">
                  <p>
                    <i className="fas fa-camera-retro" /> Boy fotoğrafını yükle, ürünü üzerine sürükleyip boyutunu ayarla.
                  </p>
                  <p>
                    <i className="fas fa-lock" /> Fotoğrafın yalnızca bu cihazda (tarayıcında) işlenir; sunucumuza veya
                    başka bir yere gönderilmez, istediğinde &quot;Fotoğrafı değiştir&quot; ile silebilirsin.
                  </p>
                </div>
                <label className="tryon-upload">
                  <input type="file" accept="image/*" onChange={(e) => handleFile(e.target.files?.[0])} hidden />
                  <i className="fas fa-camera" />
                  <p>Kendi fotoğrafını yükle</p>
                  <small>Fotoğrafın cihazında kalır, sunucuya gönderilmez.</small>
                </label>
              </>
            ) : (
              <div className="tryon-body">
                <div className="tryon-stage">
                  <canvas
                    ref={displayRef}
                    width={CW}
                    height={CH}
                    className="tryon-canvas"
                    // Dokunmatikte sürükleme sayfayı kaydırmasın.
                    style={{ touchAction: "none" }}
                    onPointerMove={onMove}
                    onPointerLeave={() => {
                      if (magRef.current) magRef.current.style.display = "none";
                    }}
                    onPointerDown={(e) => {
                      try {
                        // Parmak tuvalden taşsa da sürükleme sürsün.
                        e.currentTarget.setPointerCapture(e.pointerId);
                      } catch {
                        /* yakalama desteklenmiyorsa sürükleme yine çalışır */
                      }
                      if (magRef.current) magRef.current.style.display = "none";
                      const rect = e.currentTarget.getBoundingClientRect();
                      const x = ((e.clientX - rect.left) / rect.width) * CW;
                      const y = ((e.clientY - rect.top) / rect.height) * CH;
                      dragRef.current = { sx: x, sy: y, ox: offset.x, oy: offset.y };
                    }}
                    onPointerUp={() => (dragRef.current = null)}
                    onPointerCancel={() => (dragRef.current = null)}
                  />
                  <canvas ref={magRef} width={180} height={180} className="tryon-mag" style={{ display: "none" }} />
                </div>
                {status && <p className="tryon-status">{status}</p>}
                <div className="tryon-controls">
                  <label>
                    Boyut
                    <input type="range" min={0.5} max={2} step={0.02} value={scale} onChange={(e) => setScale(Number(e.target.value))} />
                  </label>
                  <label>
                    Opaklık
                    <input type="range" min={0.4} max={1} step={0.02} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} />
                  </label>
                  <button type="button" className="btn btn-sec btn-sm" onClick={() => { setScale(1); setOffset({ x: 0, y: 0 }); setOpacity(0.95); }}>
                    Sıfırla
                  </button>
                  <button
                    type="button"
                    className="btn btn-sec btn-sm"
                    onClick={() => {
                      localStorage.removeItem(STORAGE_KEY);
                      maskRef.current = null;
                      setPhoto(null);
                      setReady(false);
                    }}
                  >
                    Fotoğrafı değiştir
                  </button>
                </div>
                <p className="tryon-hint">
                  Ürünü sürükleyerek konumlandır, büyüteçle detayına bak. {ready ? "" : "İşleniyor…"}
                </p>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
