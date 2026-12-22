"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { TryOnKind } from "@/lib/tryon";
import { clearStoredPhoto, fileToPhoto, loadStoredPhoto, TryOnController, type Notice, type Stage, type ViewState } from "@/lib/tryon-engine/controller";
import { MODEL_TOTAL_BYTES } from "@/lib/tryon-engine/models";

// "Üzerimde Dene" penceresi. Yalnız butona basılınca yüklenir
// (virtual-tryon.tsx -> next/dynamic). Görüntü işleme lib/tryon-engine'dedir;
// burada yalnız arayüz ve erişilebilirlik vardır.

interface Props {
  productImages: string[];
  productName: string;
  kind: TryOnKind;
  onClose: () => void;
}

const MODEL_MB = Math.round(MODEL_TOTAL_BYTES / 1e6);

const STAGE_TEXT: Record<Stage, string> = {
  models: "Model indiriliyor",
  photo: "Fotoğrafın inceleniyor",
  product: "Ürün hazırlanıyor",
  fit: "Üzerine giydiriliyor",
};
const STAGE_ORDER: Stage[] = ["models", "photo", "product", "fit"];

const NOTICE_TEXT: Record<Notice, string> = {
  "no-person": "Fotoğrafta kişi bulamadık. Boydan ve önden çekilmiş bir fotoğraf daha iyi sonuç verir; ürünü elle de yerleştirebilirsin.",
  "box-fit": "Duruş tam algılanamadı. Ürünü sürükleyip boyutunu ayarlayarak yerine oturtabilirsin.",
  "no-garment": "Bu ürün fotoğrafında kıyafeti ayıramadık. Görseli elle yerleştirebilir ya da başka bir ürün fotoğrafı seçebilirsin.",
  basic: "Akıllı giydirme başlatılamadı. Ürün görselini elle yerleştirebilirsin.",
};

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type="file"]), select, textarea, [tabindex]:not([tabindex="-1"])';
const MAX_THUMBS = 6;

export default function TryOnDialog({ productImages, productName, kind, onClose }: Props) {
  const titleId = useId();
  const hintId = useId();
  const [view, setView] = useState<ViewState | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [touch, setTouch] = useState(false);
  const [loupe, setLoupe] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [canShare, setCanShare] = useState(false);
  const [saved, setSaved] = useState(false);

  const controllerRef = useRef<TryOnController | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const loupeRef = useRef<HTMLCanvasElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  const images = productImages.slice(0, MAX_THUMBS);
  const hasPhoto = photo !== null;

  // Denetleyici: pencere açıkken yaşar.
  useEffect(() => {
    const controller = new TryOnController({ images: productImages.slice(0, MAX_THUMBS), kind, onChange: setView });
    controllerRef.current = controller;
    const coarse = window.matchMedia("(pointer: coarse)").matches;
    setTouch(coarse);
    setLoupe(!coarse);
    controller.loupeEnabled = !coarse;
    setCanShare(typeof navigator.share === "function" && typeof navigator.canShare === "function");
    // Ölçülü bağlantıda (mobil veri / veri tasarrufu) modeller ancak fotoğraf
    // seçilince iner; aksi halde pencere açılır açılmaz arka planda başlar.
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string; effectiveType?: string } }).connection;
    const metered = !!conn && (conn.saveData === true || conn.type === "cellular" || /(^|-)(2g|3g)$/.test(conn.effectiveType ?? ""));
    const stored = loadStoredPhoto();
    if (stored) {
      setPhoto(stored);
      controller.setPhoto(stored);
    } else if (!metered) {
      controller.preload();
    }
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
    // Ürün değişirse bileşen yeniden bağlanır (key); liste içeriği sabittir.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Tuval DOM'a girince denetleyiciye bağla; tekerlek olayı edilgen olmamalı.
  useEffect(() => {
    const controller = controllerRef.current;
    const canvas = canvasRef.current;
    if (!controller || !canvas) return;
    controller.attach(canvas, loupeRef.current);
    const onWheel = (e: WheelEvent) => controller.wheel(e);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      controller.attach(null, null);
    };
  }, [hasPhoto]);

  // Kaydırma kilidi + odak: pencere açılınca içine, kapanınca butona döner.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    modalRef.current?.focus();
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const root = modalRef.current;
      if (!root) return;
      const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === root)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    },
    [onClose],
  );

  async function handleFile(file: File | undefined | null) {
    if (!file) return;
    setFileError(null);
    if (file.type && !file.type.startsWith("image/")) {
      setFileError("Lütfen bir fotoğraf dosyası seç.");
      return;
    }
    setReading(true);
    try {
      const dataUrl = await fileToPhoto(file);
      setPhoto(dataUrl);
      controllerRef.current?.setPhoto(dataUrl);
    } catch {
      setFileError("Bu fotoğraf açılamadı. JPEG, PNG ya da WebP biçiminde bir fotoğraf dene.");
    } finally {
      setReading(false);
    }
  }

  function removePhoto() {
    clearStoredPhoto();
    setPhoto(null);
    setSaved(false);
    controllerRef.current?.setPhoto(null);
  }

  async function save(share: boolean) {
    const blob = await controllerRef.current?.snapshot();
    if (!blob) return;
    const name = "gulum-salim-uzerimde-dene.jpg";
    if (share) {
      const file = new File([blob], name, { type: "image/jpeg" });
      try {
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: productName });
          return;
        }
      } catch {
        return; // kullanıcı paylaşımı kapattı
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  }

  const phase = view?.phase ?? "idle";
  const ready = phase === "ready";
  const working = hasPhoto && !ready;
  const stage = view?.stage ?? (working ? "photo" : null);
  const t = view?.transform ?? { dx: 0, dy: 0, scale: 1, rotation: 0 };
  const percent = stage === "models" && view?.progress != null ? Math.round(view.progress * 100) : null;
  const statusText = stage ? `${STAGE_TEXT[stage]}…${percent != null ? ` %${percent}` : ""}` : "";
  const degrees = Math.round((t.rotation * 180) / Math.PI);
  const aspect = view && view.height > 0 ? view.width / view.height : 0.75;
  const controller = () => controllerRef.current;

  return (
    <div className="tryon-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className={`tryon-modal${hasPhoto ? " has-photo" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="tryon-head">
          <strong id={titleId}>
            <i className="fas fa-wand-magic-sparkles" aria-hidden="true" /> Üzerimde Dene <span className="tryon-head-name">— {productName}</span>
          </strong>
          <button type="button" className="tryon-close" onClick={onClose} aria-label="Kapat">
            <i className="fas fa-times" aria-hidden="true" />
          </button>
        </div>

        <input ref={galleryInputRef} type="file" accept="image/*" hidden onChange={(e) => { void handleFile(e.target.files?.[0]); e.target.value = ""; }} />
        <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { void handleFile(e.target.files?.[0]); e.target.value = ""; }} />

        {!hasPhoto ? (
          <div className="tryon-intro">
            <div
              className={`tryon-drop${dragOver ? " is-over" : ""}`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); void handleFile(e.dataTransfer.files?.[0]); }}
            >
              <i className="fas fa-person tryon-drop-icon" aria-hidden="true" />
              <p className="tryon-drop-title">Boy fotoğrafını ekle, ürünü üzerinde gör</p>
              <p className="tryon-drop-sub">Ürün, fotoğrafındaki duruşuna göre otomatik oturtulur; istersen elle ince ayar yaparsın.</p>
              <div className="tryon-drop-actions">
                {touch && (
                  <button type="button" className="tryon-btn is-primary" disabled={reading} onClick={() => cameraInputRef.current?.click()}>
                    <i className="fas fa-camera" aria-hidden="true" /> Fotoğraf çek
                  </button>
                )}
                <button type="button" className={`tryon-btn${touch ? "" : " is-primary"}`} disabled={reading} onClick={() => galleryInputRef.current?.click()}>
                  <i className="fas fa-images" aria-hidden="true" /> {touch ? "Galeriden seç" : "Fotoğraf yükle"}
                </button>
              </div>
              {!touch && <p className="tryon-drop-hint">ya da fotoğrafı buraya sürükle</p>}
              {reading && <p className="tryon-status" role="status">Fotoğraf hazırlanıyor…</p>}
              {fileError && <p className="tryon-error" role="alert">{fileError}</p>}
            </div>
            <ul className="tryon-tips">
              <li><i className="fas fa-lock" aria-hidden="true" /> Fotoğrafın yalnızca bu cihazda işlenir; sunucumuza ya da başka bir yere gönderilmez. İstediğin an silebilirsin.</li>
              <li><i className="fas fa-lightbulb" aria-hidden="true" /> En iyi sonuç: boydan ve önden, kolların yanda, aydınlık bir ortamda çekilmiş fotoğraf.</li>
              <li><i className="fas fa-download" aria-hidden="true" /> İlk kullanımda yaklaşık {MODEL_MB} MB&apos;lık model iner ve cihazında saklanır; sonraki denemeler hızlı açılır.</li>
            </ul>
          </div>
        ) : (
          <div className="tryon-body">
            <div className="tryon-stage-wrap">
              {/* Tuvalin piksel boyutunu denetleyici ayarlar (React ayarlasaydı her
                  yeniden çizimde tuval temizlenirdi); en-boy oranı CSS'ten gelir. */}
              <div className={`tryon-stage${working ? " is-working" : ""}`} style={{ "--tryon-ar": aspect } as React.CSSProperties}>
                <canvas
                  ref={canvasRef}
                  className="tryon-canvas"
                  role="img"
                  aria-label={ready ? `${productName} üzerinde önizleme` : "Fotoğrafın hazırlanıyor"}
                  aria-describedby={hintId}
                  tabIndex={ready ? 0 : -1}
                  onPointerDown={(e) => controller()?.pointerDown(e.nativeEvent)}
                  onPointerMove={(e) => controller()?.pointerMove(e.nativeEvent)}
                  onPointerUp={(e) => controller()?.pointerUp(e.nativeEvent)}
                  onPointerCancel={(e) => controller()?.pointerUp(e.nativeEvent)}
                  onPointerLeave={() => controller()?.pointerLeave()}
                  onKeyDown={(e) => { if (controller()?.key(e.nativeEvent)) e.preventDefault(); }}
                />
                <canvas ref={loupeRef} className="tryon-mag" width={320} height={320} aria-hidden="true" />
                {working && (
                  <div className="tryon-progress" role="status" aria-live="polite">
                    <div className="tryon-spinner" aria-hidden="true" />
                    <p>{statusText}</p>
                    {stage === "models" && (
                      <>
                        <div className="tryon-bar" aria-hidden="true"><span style={{ width: `${percent ?? 4}%` }} /></div>
                        <small>Yaklaşık {MODEL_MB} MB, yalnız ilk seferde iner.</small>
                      </>
                    )}
                    <ol className="tryon-steps" aria-hidden="true">
                      {STAGE_ORDER.map((s) => (
                        <li key={s} className={s === stage ? "is-current" : stage && STAGE_ORDER.indexOf(s) < STAGE_ORDER.indexOf(stage) ? "is-done" : ""} />
                      ))}
                    </ol>
                  </div>
                )}
                {ready && (
                  <div className="tryon-compare" role="group" aria-label="Karşılaştır">
                    <button type="button" aria-pressed={view?.compare === true} onClick={() => controller()?.setCompare(true)}>Önce</button>
                    <button type="button" aria-pressed={view?.compare !== true} onClick={() => controller()?.setCompare(false)}>Sonra</button>
                  </div>
                )}
              </div>
              <p id={hintId} className="tryon-hint">
                {ready
                  ? touch
                    ? "Tek parmakla taşı, iki parmakla büyüt ve döndür."
                    : "Sürükleyerek taşı, fare tekerleğiyle büyüt; ok tuşlarıyla ince ayar yap."
                  : "Fotoğrafın cihazında işleniyor."}
              </p>
            </div>

            <div className="tryon-panel">
              {ready && view?.notice && (
                <div className="tryon-notice" role="status">
                  <i className="fas fa-circle-info" aria-hidden="true" />
                  <span>{NOTICE_TEXT[view.notice]}</span>
                  {view.error === "models" && (
                    <button type="button" className="tryon-link" onClick={() => controller()?.retry()}>Tekrar dene</button>
                  )}
                </div>
              )}

              {images.length > 1 && (
                <div className="tryon-field">
                  <span className="tryon-label">Ürün fotoğrafı</span>
                  <div className="tryon-thumbs">
                    {images.map((url, i) => (
                      <button
                        key={url}
                        type="button"
                        className="tryon-thumb"
                        aria-pressed={(view?.productIndex ?? 0) === i}
                        aria-label={`Ürün fotoğrafı ${i + 1}`}
                        disabled={working}
                        onClick={() => controller()?.selectProduct(i)}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={url} alt="" loading="lazy" decoding="async" />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <label className="tryon-field">
                <span className="tryon-label">Boyut <output>%{Math.round(t.scale * 100)}</output></span>
                <input type="range" min={50} max={200} step={1} value={Math.round(t.scale * 100)} disabled={!ready} onChange={(e) => controller()?.setTransform({ scale: Number(e.target.value) / 100 }, true)} />
              </label>
              <label className="tryon-field">
                <span className="tryon-label">Döndür <output>{degrees}°</output></span>
                <input type="range" min={-45} max={45} step={1} value={Math.max(-45, Math.min(45, degrees))} disabled={!ready} onChange={(e) => controller()?.setTransform({ rotation: (Number(e.target.value) * Math.PI) / 180 }, true)} />
              </label>

              <div className="tryon-actions">
                <button type="button" className="tryon-btn" disabled={!ready} onClick={() => controller()?.reset()}>
                  <i className="fas fa-rotate-left" aria-hidden="true" /> Sıfırla
                </button>
                <button
                  type="button"
                  className="tryon-btn"
                  aria-pressed={loupe}
                  disabled={!ready}
                  onClick={() => {
                    const next = !loupe;
                    setLoupe(next);
                    const c = controller();
                    if (c) {
                      c.loupeEnabled = next;
                      if (!next) c.hideLoupe();
                    }
                  }}
                >
                  <i className="fas fa-magnifying-glass-plus" aria-hidden="true" /> Büyüteç
                </button>
                {view?.canSave && (
                  <button type="button" className="tryon-btn is-primary" disabled={!ready} onClick={() => void save(false)}>
                    <i className={`fas ${saved ? "fa-check" : "fa-download"}`} aria-hidden="true" /> {saved ? "Kaydedildi" : "Kaydet"}
                  </button>
                )}
                {view?.canSave && canShare && touch && (
                  <button type="button" className="tryon-btn" disabled={!ready} onClick={() => void save(true)}>
                    <i className="fas fa-share-nodes" aria-hidden="true" /> Paylaş
                  </button>
                )}
              </div>
              {touch && loupe && ready && <p className="tryon-note">Büyüteç açıkken parmağını gezdirerek detaya bak; ürünü taşımak için büyüteci kapat.</p>}

              <div className="tryon-actions is-secondary">
                <button type="button" className="tryon-link" disabled={reading} onClick={() => (touch ? cameraInputRef : galleryInputRef).current?.click()}>
                  <i className={`fas ${touch ? "fa-camera" : "fa-images"}`} aria-hidden="true" /> Fotoğrafı değiştir
                </button>
                {touch && (
                  <button type="button" className="tryon-link" disabled={reading} onClick={() => galleryInputRef.current?.click()}>
                    <i className="fas fa-images" aria-hidden="true" /> Galeriden seç
                  </button>
                )}
                <button type="button" className="tryon-link" onClick={removePhoto}>
                  <i className="fas fa-trash" aria-hidden="true" /> Fotoğrafı sil
                </button>
              </div>
              {fileError && <p className="tryon-error" role="alert">{fileError}</p>}

              <p className="tryon-note">
                <i className="fas fa-lock" aria-hidden="true" /> Fotoğrafın cihazında kalır, hiçbir yere gönderilmez. Önizleme fikir vermek içindir; beden ve kalıp gerçek üründe farklı durabilir.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
