"use client";

import CategoryFeatureFields from "../../category-feature-fields";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ClientApiError, fetchJson, mutateJson, uploadFile } from "@/lib/client-api";
import type { Category, ProductCondition, ProductReReviewFields, VendorProduct, VendorProductImage, VendorProductVariant } from "@/lib/types";
import { PRODUCT_CONDITIONS } from "@/lib/product-condition";
import { useIsIndividualVendor } from "../../vendor-type-context";
import AiVideoPanel from "./ai-video-panel";
import { AI_GENERATED_LABEL } from "@/lib/ai-types";

const STATUS_LABEL: Record<VendorProduct["status"], string> = {
  draft: "Taslak",
  pending: "Onay Bekliyor",
  active: "Aktif",
  inactive: "Pasif",
  rejected: "Reddedildi",
};

const STATUS_CLASS: Record<VendorProduct["status"], string> = {
  draft: "muted",
  pending: "warn",
  active: "success",
  inactive: "warn",
  rejected: "danger",
};

export default function EditProduct({
  productId,
  setupIncomplete = false,
  setupMissing,
}: {
  productId: number;
  setupIncomplete?: boolean;
  setupMissing?: string;
}) {
  // bkz. kullanıcı isteği: "bireysel satıcıları ... yerleri daha basit ve
  // kullanımı kolay olsun" - beden/renk/stok varyant yönetimi tek parça
  // satan bir bireysel satıcı için gereksiz karmaşıklık (bkz. sidebar-nav.tsx
  // aynı gerekçe). Varyant eklenmese de ürün zaten tek seçenek olarak
  // satılabiliyor, bu yüzden kartı tamamen kaldırmak veri kaybı yaratmıyor.
  const isIndividual = useIsIndividualVendor();
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [product, setProduct] = useState<VendorProduct | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [images, setImages] = useState<VendorProductImage[]>([]);
  const [variants, setVariants] = useState<VendorProductVariant[]>([]);
  const [name, setName] = useState("");
  const [categoryId, setCategoryId] = useState<number | "">("");
  const [packageUnits, setPackageUnits] = useState(1);
  const [packageLocked, setPackageLocked] = useState(true);
  const [basePrice, setBasePrice] = useState("");
  const [compareAtPrice, setCompareAtPrice] = useState("");
  const [brand, setBrand] = useState("");
  // bkz. denetim raporu: "Marka yönetimi" - admin onaylı markalar datalist
  // önerisi olarak sunulur (bkz. new-product-form.tsx aynı desen).
  const [brandSuggestions, setBrandSuggestions] = useState<string[]>([]);
  const [description, setDescription] = useState("");
  const [attributes, setAttributes] = useState<Record<string, string>>({});
  const [newAttributeKey, setNewAttributeKey] = useState("");
  const [newAttributeValue, setNewAttributeValue] = useState("");
  const [status, setStatus] = useState<VendorProduct["status"]>("draft");
  // bkz. listeleme denetimi PL-6: sunucudaki son durum - Kaydet yalnız satıcı
  // durumu GERÇEKTEN değiştirdiyse status gönderir (reddedilmiş üründe
  // "rejected" şemada olmadığı için her kayıt "Geçersiz istek" veriyordu).
  const [savedStatus, setSavedStatus] = useState<VendorProduct["status"]>("draft");
  const [freeShipping, setFreeShipping] = useState(false);
  const [isSecondHand, setIsSecondHand] = useState(false);
  // bkz. denetim raporu madde 1/2: önceden bu alan sadece ürün oluşturma
  // formunda vardı, düzenleme formunda hiç yoktu.
  const [condition, setCondition] = useState<ProductCondition | "">("");
  const [hasDefect, setHasDefect] = useState(false);
  const [defectDescription, setDefectDescription] = useState("");
  const [defectPhotoUrl, setDefectPhotoUrl] = useState<string | null>(null);
  const [defectPhotoUploading, setDefectPhotoUploading] = useState(false);
  const defectPhotoInputRef = useRef<HTMLInputElement>(null);
  // bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
  // zorunlu olarak girilmeli" - sadece varyantsız (renk/beden eklenmemiş)
  // kurumsal ürünlerde gösterilir, load() içinde totalStock'tan doldurulur
  // (varyantsız üründe totalStock === products.stock, bkz. backend
  // listVendorProducts).
  const [stock, setStock] = useState("0");
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): ürünün fiziksel kargo
  // verisi - opsiyonel. Müşteriden alınan platform kargo bedelini değiştirmez;
  // PTT barkodu oluşturulurken varsayılan paket verisi olarak kullanılır.
  const [weightGrams, setWeightGrams] = useState("");
  const [widthCm, setWidthCm] = useState("");
  const [heightCm, setHeightCm] = useState("");
  const [lengthCm, setLengthCm] = useState("");
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [photoAction, setPhotoAction] = useState<number | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [photoNotice, setPhotoNotice] = useState<string | null>(null);
  const [retryPhoto, setRetryPhoto] = useState<File | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const [videoUploading, setVideoUploading] = useState(false);

  const [variantSize, setVariantSize] = useState("");
  const [variantColor, setVariantColor] = useState("");
  const [variantStock, setVariantStock] = useState("0");
  const [variantPriceOverride, setVariantPriceOverride] = useState("");
  const [variantSaving, setVariantSaving] = useState(false);
  const [variantNotice, setVariantNotice] = useState("");
  const [variantError, setVariantError] = useState<string | null>(null);
  // Görsel/video kartındaki işlemlerin hata mesajı (bkz. PL-9).
  const [mediaMessage, setMediaMessage] = useState<string | null>(null);
  // bkz. API vendor-products.review.ts: değişiklik nedeniyle ürün yeniden
  // onaya (ya da pasif üründe taslağa) düştüyse sayfanın üstünde gösterilir.
  const [reReviewNotice, setReReviewNotice] = useState<string | null>(null);

  // Yanıt yeniden incelemeyi bildiriyorsa durumu ve uyarıyı günceller.
  function applyReReview(result: ProductReReviewFields | null | undefined): string | null {
    if (!result?.reReviewRequired) return null;
    const nextStatus = result.productStatus ?? result.reReviewStatus;
    if (nextStatus) {
      setStatus(nextStatus);
      setSavedStatus(nextStatus);
      setProduct((p) => (p ? { ...p, status: nextStatus } : p));
    }
    const notice = result.reReviewMessage ?? "Ürününüz yapılan değişiklik nedeniyle yeniden onaya gönderildi.";
    setReReviewNotice(notice);
    return notice;
  }

  async function load(isCurrent = () => true) {
    const [productList, imageList, variantList, categoryList] = await Promise.all([
      fetchJson<VendorProduct[]>("/vendor/products"),
      fetchJson<VendorProductImage[]>(`/vendor/products/${productId}/images`),
      fetchJson<VendorProductVariant[]>(`/vendor/products/${productId}/variants`),
      fetchJson<Category[]>("/categories"),
    ]);
    if (!isCurrent()) return;
    const found = productList.find((p) => p.id === productId) ?? null;
    setProduct(found);
    if (found) {
      setName(found.name);
      setCategoryId(found.categoryId);
      setBasePrice(found.basePrice);
      setPackageUnits(found.packageUnits ?? 1);
      setPackageLocked(found.status !== "draft" || found.firstPublishedAt !== null);
      setCompareAtPrice(found.compareAtPrice ?? "");
      setBrand(found.brand ?? "");
      setDescription(found.description ?? "");
      setAttributes(found.attributes ?? {});
      setStatus(found.status);
      setSavedStatus(found.status);
      setFreeShipping(found.freeShipping);
      setIsSecondHand(found.isSecondHand ?? false);
      setCondition(found.condition ?? "");
      setHasDefect(found.hasDefect ?? false);
      setDefectDescription(found.defectDescription ?? "");
      setDefectPhotoUrl(found.defectPhotoUrl ?? null);
      setStock(String(found.totalStock));
      setWeightGrams(found.weightGrams != null ? String(found.weightGrams) : "");
      setWidthCm(found.widthCm ?? "");
      setHeightCm(found.heightCm ?? "");
      setLengthCm(found.lengthCm ?? "");
    }
    setImages(imageList.filter((image) => !image.isDefectPhoto));
    setVariants(variantList);
    setCategories(categoryList);
    setLoadState("ready");
  }

  useEffect(() => {
    fetchJson<string[]>("/brands").then(setBrandSuggestions).catch(() => {});
  }, []);

  useEffect(() => {
    let current = true;
    void load(() => current).catch(() => { if (current) setLoadState("error"); });
    return () => { current = false; };
    // load yalnızca productId değiştiğinde yeniden çalışmalıdır.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productId]);

  async function handleSave(sendForApproval = false) {
    if (!condition) {
      setMessage("Lütfen ürün durumunu seçin");
      return;
    }
    if (hasDefect && defectDescription.trim().length < 5) {
      setMessage("Kusuru en az birkaç kelimeyle açıklayın");
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      const saved = await mutateJson<VendorProduct & ProductReReviewFields>(`/vendor/products/${productId}`, "PATCH", {
        name,
        categoryId: categoryId || undefined,
        basePrice: Number(basePrice),
        ...(!isIndividual && !packageLocked ? { packageUnits } : {}),
        // bkz. listeleme denetimi PL-5: boş alan = indirimi kaldır (null).
        // Önceden undefined gönderildiği için eski fiyat hiç silinemiyordu.
        compareAtPrice: compareAtPrice.trim() ? Number(compareAtPrice) : null,
        brand: brand || undefined,
        description: description || undefined,
        attributes,
        condition,
        hasDefect,
        defectDescription: hasDefect ? defectDescription : undefined,
        // bkz. olay: 2026-08-02 - bireysel satıcı durumu bu formdan
        // değiştiremez (bkz. handleSubmitForApproval), göndermeden atlanır.
        ...(sendForApproval ? { status: "pending" } : !isIndividual && status !== savedStatus ? { status } : {}),
        freeShipping,
        isSecondHand: isIndividual ? isSecondHand : false,
        ...(!isIndividual && variants.length === 0 ? { stock: Number(stock) } : {}),
        weightGrams: weightGrams !== "" ? Number(weightGrams) : undefined,
        widthCm: widthCm !== "" ? Number(widthCm) : undefined,
        heightCm: heightCm !== "" ? Number(heightCm) : undefined,
        lengthCm: lengthCm !== "" ? Number(lengthCm) : undefined,
      });
      setStatus(saved.status);
      setSavedStatus(saved.status);
      const reReview = applyReReview(saved);
      setMessage(reReview ?? (sendForApproval ? "Onaya gönderildi." : "Kaydedildi."));
      if (sendForApproval) setReReviewNotice(null);
    } catch (err) {
      setMessage(err instanceof ClientApiError ? err.message : "Kaydedilemedi");
    } finally {
      setSaving(false);
    }
  }

  // bkz. denetim raporu madde 2: kusur fotoğrafı - genel görsel yükleme
  // ucuna isDefectPhoto=true sorgu parametresiyle gönderilir (bkz.
  // vendor-products.routes.ts), aynı desende new-product-form.tsx.
  async function handleDefectPhotoSelected() {
    const file = defectPhotoInputRef.current?.files?.[0];
    if (!file) return;
    setDefectPhotoUploading(true);
    setMessage(null);
    try {
      const result = await uploadFile<ProductReReviewFields>(`/vendor/products/${productId}/images?isDefectPhoto=true`, file);
      await load();
      const reReview = applyReReview(result);
      if (reReview) setMessage(reReview);
    } catch (err) {
      setMessage(err instanceof ClientApiError ? err.message : "Kusur fotoğrafı yüklenemedi");
    } finally {
      setDefectPhotoUploading(false);
      if (defectPhotoInputRef.current) defectPhotoInputRef.current.value = "";
    }
  }

  // bkz. kullanıcı isteği: "bireysel satıcıların ürünleri yayınlanması için
  // onaylanması gerekiyor adminden" - taslak/pasif/reddedilmiş bir ürünü
  // "onay bekliyor"a taşır; admin onaylayana kadar sitede görünmez (bkz.
  // vendor-products.routes.ts PATCH).
  async function refreshGallery() {
    const rows = await fetchJson<VendorProductImage[]>(`/vendor/products/${productId}/images`);
    setImages(rows.filter((image) => !image.isDefectPhoto));
  }

  async function handleFileSelected(file: File | undefined) {
    if (!file || uploading || photoAction !== null) return;
    setUploading(true);
    setPhotoError(null);
    setPhotoNotice(null);
    setRetryPhoto(null);
    let uploaded = false;
    try {
      const result = await uploadFile<ProductReReviewFields>(`/vendor/products/${productId}/images`, file);
      uploaded = true;
      setPhotoNotice(applyReReview(result) ?? "Fotoğraf eklendi.");
      await refreshGallery();
    } catch (err) {
      setPhotoError(err instanceof ClientApiError ? err.message : "Fotoğraflar güncellenemedi.");
      // A failed refresh must not offer to upload the same file again.
      if (!uploaded && err instanceof ClientApiError && err.status < 500) setRetryPhoto(file);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function updatePhoto(imageId: number, action: "remove" | "cover") {
    if (uploading || photoAction !== null) return;
    setPhotoAction(imageId);
    setPhotoError(null);
    setPhotoNotice(null);
    try {
      const path = `/vendor/products/${productId}/images/${imageId}`;
      // Kapak seçimi yalnız sıralamadır, yeniden onay gerektirmez; silme gerektirebilir.
      const result = action === "cover" ? null : await mutateJson<ProductReReviewFields>(path, "DELETE");
      if (action === "cover") await mutateJson(`${path}/primary`, "POST");
      await refreshGallery();
      setPhotoNotice(applyReReview(result) ?? (action === "cover" ? "Kapak fotoğrafı değişti." : "Fotoğraf kaldırıldı."));
    } catch (err) {
      setPhotoError(err instanceof ClientApiError ? err.message : "Fotoğraflar güncellenemedi.");
    } finally {
      setPhotoAction(null);
    }
  }

  async function movePhoto(index: number, offset: -1 | 1) {
    const target = index + offset;
    if (target < 0 || target >= images.length || uploading || photoAction !== null) return;
    const reordered = [...images];
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    setPhotoAction(images[index].id);
    setPhotoError(null);
    setPhotoNotice(null);
    try {
      await mutateJson(`/vendor/products/${productId}/images/order`, "PATCH", { imageIds: reordered.map((image) => image.id) });
      setImages(reordered);
      setPhotoNotice("Fotoğraf sırası kaydedildi.");
    } catch (err) {
      setPhotoError(err instanceof ClientApiError ? err.message : "Fotoğraf sırası kaydedilemedi.");
    } finally {
      setPhotoAction(null);
    }
  }

  async function handleVideoSelected() {
    const file = videoInputRef.current?.files?.[0];
    if (!file) return;
    setVideoUploading(true);
    setMessage(null);
    try {
      const updated = await uploadFile<VendorProduct & ProductReReviewFields>(`/vendor/products/${productId}/video`, file);
      setProduct(updated);
      // Yeniden onay uyarısı sayfanın üstünde gösterilir (bkz. reReviewNotice).
      applyReReview(updated);
    } catch (err) {
      setMessage(err instanceof ClientApiError ? err.message : "Video yüklenemedi");
    } finally {
      setVideoUploading(false);
      if (videoInputRef.current) videoInputRef.current.value = "";
    }
  }

  async function handleDeleteVideo() {
    if (!confirm("Video silinsin mi?")) return;
    setMediaMessage(null);
    try {
      await mutateJson(`/vendor/products/${productId}/video`, "DELETE");
      setProduct((p) => (p ? { ...p, videoUrl: null, videoAiGenerated: false } : p));
    } catch (err) {
      setMediaMessage(err instanceof ClientApiError ? err.message : "Video silinemedi");
    }
  }

  async function handleAddVariant(e: FormEvent) {
    e.preventDefault();
    // bkz. listeleme denetimi PL-11: beden VEYA renk yeterli; ikisi de boşsa
    // ya da aynı seçenek zaten varsa API'ye gitmeden uyar (API de reddeder).
    const sizeKey = variantSize.trim().toLocaleLowerCase("tr-TR");
    const colorKey = variantColor.trim().toLocaleLowerCase("tr-TR");
    if (!sizeKey && !colorKey) {
      setVariantError("Seçenek için beden veya renkten en az birini girin.");
      return;
    }
    if (
      variants.some(
        (v) => (v.size ?? "").trim().toLocaleLowerCase("tr-TR") === sizeKey && (v.color ?? "").trim().toLocaleLowerCase("tr-TR") === colorKey,
      )
    ) {
      setVariantError("Bu beden/renk seçeneği zaten var; stoğunu tablodan güncelleyin.");
      return;
    }
    setVariantSaving(true);
    setVariantError(null);
    try {
      await mutateJson(`/vendor/products/${productId}/variants`, "POST", {
        size: variantSize || undefined,
        color: variantColor || undefined,
        stock: Number(variantStock),
        priceOverride: variantPriceOverride ? Number(variantPriceOverride) : undefined,
      });
      setVariantSize("");
      setVariantColor("");
      setVariantStock("0");
      setVariantPriceOverride("");
      await load();
    } catch (err) {
      setVariantError(err instanceof ClientApiError ? err.message : "Varyant eklenemedi");
    } finally {
      setVariantSaving(false);
    }
  }

  async function handleDeleteVariant(variantId: number) {
    setVariantError(null);
    try {
      await mutateJson(`/vendor/products/${productId}/variants/${variantId}`, "DELETE");
      await load();
    } catch (err) {
      setVariantError(err instanceof ClientApiError ? err.message : "Seçenek silinemedi");
    }
  }

  async function handleVariantSave(event: FormEvent<HTMLFormElement>, variantId: number) {
    event.preventDefault();
    if (variantSaving) return;
    const form = new FormData(event.currentTarget);
    const price = String(form.get("price"));
    setVariantSaving(true);
    setVariantError(null);
    try {
      const saved = await mutateJson<VendorProductVariant>(`/vendor/products/${productId}/variants/${variantId}`, "PATCH", {
        stock: Number(form.get("stock")),
        priceOverride: price === "" ? null : Number(price),
      });
      setVariants((rows) => rows.map((row) => row.id === saved.id ? saved : row));
      setVariantNotice("Varyant kaydedildi.");
    } catch (err) {
      setVariantError(err instanceof ClientApiError ? err.message : "Varyant kaydedilemedi.");
    } finally {
      setVariantSaving(false);
    }
  }

  if (loadState === "loading") return <div className="card"><div className="card-body" role="status">Ürün yükleniyor…</div></div>;
  if (loadState === "error") return (
    <div className="card"><div className="card-body">
      <p className="alert alert-er" role="alert">Ürün bilgileri yüklenemedi.</p>
      <button type="button" className="btn btn-sec" onClick={() => {
        setLoadState("loading");
        void load().catch(() => setLoadState("error"));
      }}>Tekrar dene</button>
    </div></div>
  );
  if (product === null) return <div className="card"><div className="card-body">Ürün bulunamadı.</div></div>;

  // bkz. listeleme denetimi PL-6: kurumsal üründe admin kararı (red / pasife
  // alma) varsa doğrudan "Aktif" seçilemez; tek yol "Onaya Gönder".
  const businessNeedsReview = savedStatus === "rejected" || (savedStatus === "inactive" && product.underAdminTakedown === true);

  return (
    <div>
      {isIndividual && (
        <details className="card vendor-listing-preview">
          <summary>İlan önizlemesi</summary>
          <div className="card-body wizard-preview">
            {(images.find((image) => image.isPrimary) ?? images[0]) && (
              // eslint-disable-next-line @next/next/no-img-element
              <img className="wizard-preview-img" src={(images.find((image) => image.isPrimary) ?? images[0]).url} alt="İlan kapak fotoğrafı" />
            )}
            <div>
              <h3>{name}</h3>
              <p className="wizard-preview-price">{Number(basePrice).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</p>
              <p>{PRODUCT_CONDITIONS.find((entry) => entry.value === condition)?.label}</p>
              {description && <p>{description}</p>}
            </div>
          </div>
        </details>
      )}
      {reReviewNotice && (
        <div className="alert alert-wa" role="status">
          <i className="fas fa-hourglass-half" />
          <span>{reReviewNotice}</span>
        </div>
      )}
      {setupIncomplete && (
        <div className="alert alert-wa" role="alert">
          <i className="fas fa-triangle-exclamation" />
          <span>
            Ürün güvenli biçimde taslakta tutuldu. Yüklenemeyen bölüm: {setupMissing || "ürün kurulumu"}.
            Eksikleri tamamladıktan sonra yeniden onaya gönderin.
          </span>
        </div>
      )}
      <div className="card">
        <div className="ch">
          <h3>Ürün Bilgileri</h3>
        </div>
        <div className="fc" style={{ padding: "20px" }}>
          <div className="fg">
            <label htmlFor="edit-listing-name">Ürün Adı</label>
            <input id="edit-listing-name" className="fi" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="fg">
            {!isIndividual && <label>Paket başına parça<input className="fi" type="number" min={1} max={100} value={packageUnits} disabled={packageLocked} onChange={(event) => setPackageUnits(Number(event.target.value))} /></label>}
            <label htmlFor="edit-listing-category">Kategori</label>
            <select id="edit-listing-category" className="fi" value={categoryId} onChange={(e) => setCategoryId(Number(e.target.value))}>
              {/* bkz. listeleme denetimi PL-8: ürün artık pasif bir kategorideyse
                  (ör. 0076 ile birleştirilen eski kategori) liste ilk seçeneği
                  seçili gösterip yanıltmasın; satıcı güncel bir kategori seçsin. */}
              {categoryId !== "" && categories.length > 0 && !categories.some((c) => c.id === categoryId) && (
                <option value={categoryId}>— Mevcut kategori artık kullanılmıyor, yeni kategori seçin —</option>
              )}
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="fg">
            <label htmlFor="edit-listing-brand">Marka</label>
            <input id="edit-listing-brand" className="fi" list="brand-suggestions" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="Opsiyonel" />
            <datalist id="brand-suggestions">
              {brandSuggestions.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
          </div>
          <div className="fg">
            <label htmlFor="edit-listing-condition">Ürün Durumu</label>
            <select id="edit-listing-condition" className="fi" required value={condition} onChange={(e) => setCondition(e.target.value as ProductCondition)}>
              <option value="">Seçin...</option>
              {PRODUCT_CONDITIONS.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          <div className="fg">
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input type="checkbox" checked={hasDefect} onChange={(e) => setHasDefect(e.target.checked)} />
              Üründe kusur/deformasyon var
            </label>
            {hasDefect && (
              <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}>
                <textarea
                  className="fi"
                  rows={2}
                  value={defectDescription}
                  onChange={(e) => setDefectDescription(e.target.value)}
                  placeholder="Kusuru açıkça tarif edin (ör. sol kolda küçük leke)"
                />
                {defectPhotoUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={defectPhotoUrl} alt="" style={{ width: 92, height: 92, objectFit: "contain", borderRadius: 10, border: "1px solid var(--br)" }} />
                ) : (
                  <p style={{ fontSize: "0.8rem", color: "var(--er)" }}>
                    Kusur fotoğrafı henüz yüklenmedi - yüklemeden ürün onaya/aktife gönderilemez.
                  </p>
                )}
                <input
                  ref={defectPhotoInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  onChange={handleDefectPhotoSelected}
                  disabled={defectPhotoUploading}
                />
                {defectPhotoUploading && <small>Yükleniyor...</small>}
              </div>
            )}
          </div>
          <div className="row2">
            <div className="fg">
              <label htmlFor="edit-listing-price">Fiyat (₺)</label>
              <input id="edit-listing-price" className="fi" type="number" min={0} step="0.01" value={basePrice} onChange={(e) => setBasePrice(e.target.value)} />
            </div>
            <div className="fg">
              {/* bkz. listeleme denetimi PL-12: bu alan indirimli SATIŞ fiyatı
                  değil, indirimden önceki (üstü çizili) fiyattır. */}
              <label htmlFor="edit-listing-compare-price">Eski Fiyat (üstü çizili) (₺)</label>
              <input id="edit-listing-compare-price" className="fi" type="number" min={0} step="0.01" value={compareAtPrice} onChange={(e) => setCompareAtPrice(e.target.value)} placeholder="Opsiyonel" />
              <small style={{ color: "var(--tx3)" }}>
                İndirim göstermek için ürünün önceki satış fiyatını yazın (satış fiyatından yüksek, en fazla 5 katı). İndirimi kaldırmak için boş bırakın.
              </small>
            </div>
          </div>
          {isIndividual ? (
            <div className="fg">
              <label>Durum</label>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span className={`st st-${STATUS_CLASS[status]}`}>{STATUS_LABEL[status]}</span>
                {(status === "draft" || status === "inactive" || status === "rejected") && (
                  <button type="button" className="btn btn-pr btn-sm" onClick={() => void handleSave(true)} disabled={saving}>
                    <i className="fas fa-paper-plane" /> Onaya Gönder
                  </button>
                )}
              </div>
              {status === "pending" && (
                <p style={{ fontSize: "0.8rem", color: "var(--tx3)", marginTop: 6 }}>
                  Ürününüz admin onayını bekliyor, onaylanınca sitede görünecek.
                </p>
              )}
              {(status === "active" || status === "inactive") && (
                <p style={{ fontSize: "0.8rem", color: "var(--tx3)", marginTop: 6 }}>
                  Onaylanmış üründe ad, marka, kategori, açıklama, özellik, durum/kusur bilgisi ya da fotoğraf değişikliği
                  veya fiyatın %30&apos;dan fazla değişmesi ürünü yeniden admin onayına gönderir; onaylanana kadar sitede görünmez.
                  Fotoğraf sırası, kargo bilgileri ve %30&apos;a kadar fiyat değişiklikleri yayını etkilemez.
                </p>
              )}
              {status === "rejected" && product.rejectionReason && <p role="status">Ret gerekçesi · {product.rejectionReason}</p>}
              {status === "rejected" && (
                <p style={{ fontSize: "0.8rem", color: "var(--er)", marginTop: 6 }}>
                  Ürününüz reddedildi. Bilgileri güncelleyip tekrar onaya gönderebilirsiniz.
                </p>
              )}
            </div>
          ) : (
            <div className="fg">
              <label>Durum</label>
              <select
                className="fi"
                value={status}
                onChange={(e) => setStatus(e.target.value as VendorProduct["status"])}
                disabled={status === "rejected" || status === "pending" || businessNeedsReview}
              >
                {status === "rejected" && <option value="rejected">Reddedildi (admin tarafından)</option>}
                {status === "pending" && <option value="pending">Onay Bekliyor</option>}
                <option value="draft">Taslak</option>
                <option value="active">Aktif</option>
                <option value="inactive">Pasif</option>
              </select>
              {/* bkz. listeleme denetimi PL-6: admin reddi ya da "Pasife Al"
                  kararından sonra kurumsal satıcının da geri dönüş yolu var -
                  düzenleyip yeniden incelemeye gönderir (API "pending"e izin verir). */}
              {businessNeedsReview && (
                <div style={{ marginTop: 8 }}>
                  <p style={{ fontSize: "0.8rem", color: "var(--er)", marginBottom: 6 }}>
                    {savedStatus === "rejected" && product.rejectionReason && <span>Ret gerekçesi · {product.rejectionReason} </span>}
                    {savedStatus === "rejected" ? "Ürününüz yönetici tarafından reddedildi." : "Ürününüz yönetici tarafından yayından kaldırıldı."}{" "}
                    Bilgileri düzeltip Kaydet&apos;e basın, ardından yeniden incelemeye gönderin.
                  </p>
                  <button type="button" className="btn btn-pr btn-sm" onClick={() => { void handleSave(true); }} disabled={saving}>
                    <i className="fas fa-paper-plane" /> Onaya Gönder
                  </button>
                </div>
              )}
              {status === "pending" && (
                <p style={{ fontSize: "0.8rem", color: "var(--tx3)", marginTop: 6 }}>
                  Ürününüz yönetici incelemesinde; onaylanınca sitede görünecek.
                </p>
              )}
            </div>
          )}
          {!isIndividual && variants.length === 0 && (
            <div className="fg">
              <label htmlFor="edit-listing-stock">Stok Adedi</label>
              <input id="edit-listing-stock" className="fi" type="number" min={0} value={stock} onChange={(e) => setStock(e.target.value)} />
              <small style={{ color: "var(--tx3)" }}>
                Beden/renk varyantı eklemediğiniz için ürün bu stok adediyle tek seçenek olarak satılır. Ürünü aktife çekmeden önce stok girmeniz zorunludur.
              </small>
            </div>
          )}
          <div className="fg">
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input type="checkbox" checked={freeShipping} onChange={(e) => setFreeShipping(e.target.checked)} />
              Bu ürün için kargo her zaman ücretsiz
            </label>
          </div>
          {/* bkz. kullanıcı isteği: "normal kurumsal satıcılar için 2.el
              seçeneği olmasın" - sadece bireysel satıcılarda görünür. */}
          {isIndividual && (
            <div className="fg">
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={isSecondHand} onChange={(e) => setIsSecondHand(e.target.checked)} />
                Bu ürün 2. el
              </label>
            </div>
          )}
          <div className="fg">
            <label>Açıklama</label>
            <textarea className="fi" rows={5} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Ürününüzü müşterilere anlatın: kumaş, kalıp, bakım önerileri..." />
          </div>
          <div className="fg">
            <label>Ürün Özellikleri</label>
            <CategoryFeatureFields categoryId={categoryId} values={attributes} existing={Object.keys(attributes).filter((key) => ["Boy", "Kol", "Yaka", "Kalıp", "Materyal", "Desen"].includes(key))} update={(key, value) =>
              setAttributes((previous) => ({ ...previous, [key]: value }))} />
            {Object.entries(attributes).filter(([key]) => !["Boy", "Kol", "Yaka", "Kalıp", "Materyal", "Desen"].includes(key)).map(([key, value]) => (
              <div key={key} className="row2" style={{ alignItems: "center", marginBottom: 8 }}>
                <input className="fi" value={key} disabled />
                <input className="fi" value={value} onChange={(event) => setAttributes((previous) => ({ ...previous, [key]: event.target.value }))} />
                <button type="button" className="btn btn-danger btn-sm" onClick={() => setAttributes((previous) => Object.fromEntries(Object.entries(previous).filter(([existing]) => existing !== key)))}>Sil</button>
              </div>
            ))}
            <div className="row2" style={{ alignItems: "center" }}>
              <input className="fi" value={newAttributeKey} onChange={(event) => setNewAttributeKey(event.target.value)} placeholder="Özellik (ör. Materyal)" />
              <input className="fi" value={newAttributeValue} onChange={(event) => setNewAttributeValue(event.target.value)} placeholder="Değer" />
              <button
                type="button"
                className="btn btn-sec btn-sm"
                disabled={!newAttributeKey.trim() || !newAttributeValue.trim() || Object.keys(attributes).length >= 20}
                onClick={() => {
                  setAttributes((previous) => ({ ...previous, [newAttributeKey.trim()]: newAttributeValue.trim() }));
                  setNewAttributeKey("");
                  setNewAttributeValue("");
                }}
              >
                Ekle
              </button>
            </div>
            <small style={{ color: "var(--tx3)" }}>Müşteriler bu bilgileri ürün sayfasında tablo halinde görür.</small>
          </div>
          {message && <p role="status" style={{ fontSize: "0.85rem" }}>{message}</p>}
          <button className="btn btn-pr" onClick={() => void handleSave()} disabled={saving} style={{ alignSelf: "flex-start" }}>
            {saving ? "Kaydediliyor..." : "Kaydet"}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3>Kargo Bilgileri</h3>
        </div>
        <div className="fc" style={{ padding: "20px" }}>
          <p style={{ fontSize: "0.8rem", color: "var(--tx3)", margin: 0 }}>
            Opsiyonel. PTT barkodu oluşturulurken varsayılan paket bilgisi olur; paketlenmiş gerçek ölçüler farklıysa sipariş ekranında değiştirebilirsiniz.
            Müşteriden alınan platform kargo bedeli bu alanlardan bağımsızdır.
          </p>
          <div className="row2">
            <div className="fg">
              <label>Ağırlık (gram)</label>
              <input className="fi" type="number" min={0} max={50000} value={weightGrams} onChange={(e) => setWeightGrams(e.target.value)} placeholder="ör. 750" />
            </div>
            <div className="fg">
              <label>En (cm)</label>
              <input className="fi" type="number" min={0} max={500} step="0.1" value={widthCm} onChange={(e) => setWidthCm(e.target.value)} placeholder="ör. 20" />
            </div>
          </div>
          <div className="row2">
            <div className="fg">
              <label>Boy (cm)</label>
              <input className="fi" type="number" min={0} max={500} step="0.1" value={lengthCm} onChange={(e) => setLengthCm(e.target.value)} placeholder="ör. 30" />
            </div>
            <div className="fg">
              <label>Yükseklik (cm)</label>
              <input className="fi" type="number" min={0} max={500} step="0.1" value={heightCm} onChange={(e) => setHeightCm(e.target.value)} placeholder="ör. 5" />
            </div>
          </div>
          <div>
            <button className="btn btn-pr" onClick={() => void handleSave()} disabled={saving} style={{ alignSelf: "flex-start" }}>
              {saving ? "Kaydediliyor..." : "Kaydet"}
            </button>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3>Görseller</h3>
        </div>
        <div className="card-body">
          {images.length === 0 && <p className="photo-help">Henüz ürün fotoğrafı eklenmedi.</p>}
          <div className="product-photo-grid edit-photo-grid">
            {images.map((img, index) => (
              <div key={img.id} className="product-photo">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.url} alt={`Ürün fotoğrafı ${index + 1}`} loading="lazy" />
                {img.variantColor && <span className="st st-muted">{img.variantColor}</span>}
                {img.isPrimary ? (
                  <span className="st st-info">Kapak fotoğrafı</span>
                ) : (
                  <button type="button" className="btn btn-sec btn-sm" disabled={uploading || photoAction !== null} onClick={() => void updatePhoto(img.id, "cover")}>
                    Kapak yap
                  </button>
                )}
                <div className="product-photo-actions">
                  <button type="button" className="btn btn-sec btn-sm" disabled={uploading || photoAction !== null || index === 0} aria-label={`${index + 1}. fotoğrafı sola taşı`} onClick={() => void movePhoto(index, -1)}>←</button>
                  <button type="button" className="btn btn-sec btn-sm" disabled={uploading || photoAction !== null || index === images.length - 1} aria-label={`${index + 1}. fotoğrafı sağa taşı`} onClick={() => void movePhoto(index, 1)}>→</button>
                </div>
                <button type="button" className="btn btn-danger btn-sm" disabled={uploading || photoAction !== null} aria-label={`${index + 1}. fotoğrafı sil`} onClick={() => void updatePhoto(img.id, "remove")}>Sil</button>
              </div>
            ))}
          </div>
          <label htmlFor="edit-listing-images">Galeriden yeni fotoğraf seç</label>
          <input id="edit-listing-images" ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" onChange={(event) => void handleFileSelected(event.target.files?.[0])} disabled={uploading || photoAction !== null} />
          <label className="btn btn-sec product-photo-camera">
            Fotoğraf çek
            <input className="product-camera-input" type="file" accept="image/*" capture="environment" disabled={uploading || photoAction !== null} onChange={(event) => {
              void handleFileSelected(event.target.files?.[0]);
              event.target.value = "";
            }} />
          </label>
          <p className="photo-help" role="status">{uploading ? "Fotoğraf yükleniyor…" : photoAction !== null ? "Fotoğraflar güncelleniyor…" : photoNotice}</p>
          {photoError && <p className="alert alert-er" role="alert">{photoError}</p>}
          {retryPhoto && <button type="button" className="btn btn-sec" disabled={uploading || photoAction !== null} onClick={() => void handleFileSelected(retryPhoto)}>Yüklemeyi tekrar dene</button>}
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3>Ürün Videosu</h3>
        </div>
        <div className="card-body">
          {product.videoUrl ? (
            <div style={{ marginBottom: "1rem" }}>
              <video
                src={product.videoUrl}
                controls
                playsInline
                preload="metadata"
                style={{ width: "100%", maxWidth: 360, borderRadius: 12, background: "#000", display: "block" }}
              />
              {product.videoAiGenerated && (
                <span style={{ display: "inline-block", fontSize: "0.75rem", marginTop: "0.35rem", color: "var(--tx3)" }}>
                  <i className="fas fa-magic" /> {AI_GENERATED_LABEL}
                </span>
              )}
              <br />
              <button className="btn btn-danger btn-sm" style={{ marginTop: "0.5rem" }} onClick={handleDeleteVideo}>
                <i className="fas fa-trash" /> Videoyu Kaldır
              </button>
            </div>
          ) : (
            <p style={{ fontSize: "0.85rem", color: "var(--tx3)", marginBottom: "0.75rem" }}>
              Ürününüz için kısa bir tanıtım videosu ekleyebilirsiniz — ürün sayfasında müşterilere oynatılır (MP4, WebM, MOV · en fazla 50MB).
            </p>
          )}
          <input
            ref={videoInputRef}
            type="file"
            accept="video/mp4,video/webm,video/quicktime"
            onChange={handleVideoSelected}
            disabled={videoUploading}
          />
          {videoUploading && (
            <p style={{ fontSize: "0.85rem", marginTop: "0.4rem" }}>Video yükleniyor... (büyük dosya biraz sürebilir)</p>
          )}
          <AiVideoPanel
            productId={productId}
            images={images}
            onAttached={(videoUrl) => setProduct((p) => (p ? { ...p, videoUrl, videoAiGenerated: true } : p))}
          />
          {mediaMessage && <p style={{ color: "var(--er)", fontSize: "0.85rem", marginTop: "0.4rem" }}>{mediaMessage}</p>}
        </div>
      </div>

      {!isIndividual && (
      <div className="card">
        <div className="ch">
          <h3>Beden / Renk Varyantları</h3>
          {product.trendyolModelCode && <span>Trendyol model {product.trendyolModelCode}</span>}
        </div>
        {variants.length === 0 ? (
          <div className="empty">
            <i className="fas fa-ruler" />
            <p>Henüz varyant eklenmedi. Varyant eklenmezse müşteri ürünü tek bir seçenek olarak satın alır.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="panel-records">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Beden</th>
                  <th>Renk</th>
                  {/* bkz. listeleme denetimi PL-1: değer fark değil, seçeneğin tam fiyatı. */}
                  <th>Satış Fiyatı (₺)</th>
                  <th>{packageUnits > 1 ? "Stok (paket)" : "Stok"}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {variants.map((v) => (
                  <tr key={v.id}>
                    <td data-label="SKU">
                      {v.sku}
                      {v.barcode && <div>Barkod {v.barcode}</div>}
                      {v.supplierStockCode && <div>Tedarikçi kodu {v.supplierStockCode}</div>}
                    </td>
                    <td data-label="Beden">{v.size ?? "—"}</td>
                    <td data-label="Renk">{v.color ?? "—"}</td>
                    <td data-label="Varyant Fiyatı (₺)">
                      <input aria-label={`${v.sku} fiyat`} name="price" form={`variant-${v.id}`}
                        className="fi" type="number" min="0.01" step="0.01" defaultValue={v.priceOverride ?? ""} />
                    </td>
                    <td data-label="Stok">
                      <input aria-label={`${v.sku} stok`} name="stock" form={`variant-${v.id}`}
                        className="fi" type="number" required min="0" max="1000000" defaultValue={v.stock} />
                    </td>
                    <td>
                      <form id={`variant-${v.id}`} onSubmit={(event) => void handleVariantSave(event, v.id)} className="vendor-work-actions">
                        <button type="submit" className="btn btn-pr btn-sm" disabled={variantSaving}>Varyantı kaydet</button>
                        <button type="button" className="btn btn-danger btn-sm" disabled={variantSaving} onClick={() => void handleDeleteVariant(v.id)}>Sil</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <p style={{ padding: "16px 20px 0", fontSize: "0.8rem", color: "var(--tx3)" }}>
          <i className="fas fa-info-circle" /> SKU kodu sistem tarafından otomatik oluşturulur.
        </p>
        <form className="row4" style={{ padding: "16px 20px", alignItems: "flex-end" }} onSubmit={handleAddVariant}>
          <div className="fg">
            <label>Beden</label>
            <input className="fi" value={variantSize} onChange={(e) => setVariantSize(e.target.value)} placeholder="S, M, L..." />
          </div>
          <div className="fg">
            <label>Renk</label>
            <input className="fi" value={variantColor} onChange={(e) => setVariantColor(e.target.value)} />
          </div>
          <div className="fg">
            <label>{packageUnits > 1 ? "Stok (paket)" : "Stok"}</label>
            <input className="fi" type="number" min={0} value={variantStock} onChange={(e) => setVariantStock(e.target.value)} />
          </div>
          <div className="fg">
            {/* bkz. listeleme denetimi PL-1 (KRİTİK): sepet/ödeme bu değeri
                seçeneğin TAM birim fiyatı olarak kullanır; eski "Fiyat Farkı"
                etiketiyle +20 yazan satıcı ürünü 20 TL'ye satıyordu. */}
            <label>Bu seçeneğin satış fiyatı (₺)</label>
            <input
              className="fi"
              type="number"
              min={0}
              step="0.01"
              value={variantPriceOverride}
              onChange={(e) => setVariantPriceOverride(e.target.value)}
              placeholder={basePrice || "Opsiyonel"}
            />
            <small style={{ color: "var(--tx3)" }}>
              Boş bırakırsanız ürün fiyatı ({Number(basePrice || 0).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺) geçerli olur.
            </small>
          </div>
          <button className="btn btn-pr" type="submit" disabled={variantSaving}>
            {variantSaving ? "Ekleniyor..." : "Varyant Ekle"}
          </button>
        </form>
        {variantNotice && <p className="card-body" role="status">{variantNotice}</p>}
        {variantError && <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem", padding: "0 20px 16px" }}>{variantError}</p>}
      </div>
      )}
    </div>
  );
}
