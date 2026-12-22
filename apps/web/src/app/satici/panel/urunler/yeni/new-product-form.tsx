"use client";

import CategoryFeatureFields from "../../category-feature-fields";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ClientApiError, fetchJson, mutateJson, uploadFile } from "@/lib/client-api";
import type { Category, ProductCondition, VendorProduct } from "@/lib/types";
import { PRODUCT_CONDITIONS, isSecondHandCondition } from "@/lib/product-condition";
import { clearListingDraft, readListingDraft, saveListingDraft } from "./listing-draft";
import { useIsIndividualVendor } from "../../vendor-type-context";

function slugify(value: string) {
  return value
    .toLocaleLowerCase("tr-TR")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

interface StagedImage {
  file: File;
  url: string;
}

interface ColorStockRow {
  key: number;
  color: string;
  size: string;
  stock: string;
}

interface EnrichResponse {
  suggestions: {
    title: string | null;
    categoryId: number | null;
    description: string | null;
    attributes: Record<string, string>;
  };
  guidance: { missingInformation: string[]; warnings: string[] };
  sources: Record<string, "ai" | "ml" | "rule">;
}

const WIZARD_STEPS = ["Fotoğraflar", "Ürün bilgileri", "Kategori", "Durum ve kusurlar", "Fiyat ve kargo", "Önizleme"];
const MAX_PRODUCT_IMAGES = 8;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const ALLOWED_VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);

export default function NewProductForm({ vendorId }: { vendorId: number }) {
  const router = useRouter();
  // bkz. kullanıcı isteği: "bireysel satıcılar ürün yüklerken hem mobilde
  // hem de desktopda step step ilerlesin en son yayınla diyene kadar" -
  // işletme satıcılarında tek sayfalık form aynen kalıyor, sadece bireysel
  // satıcıda adım adım sihirbaz gösteriliyor (aynı state/handler'lar,
  // sadece render farklı).
  const isIndividual = useIsIndividualVendor();
  const [step, setStep] = useState(0);
  const [wallet, setWallet] = useState<import("@/lib/types").VendorWallet | null>(null);
  useEffect(() => {
    if (isIndividual) fetchJson<import("@/lib/types").VendorWallet>("/vendor/wallet").then(setWallet).catch(() => setWallet(null));
  }, [isIndividual]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryId, setCategoryId] = useState<number | "">("");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [brand, setBrand] = useState("");
  const [packageUnits, setPackageUnits] = useState(1);
  const [basePrice, setBasePrice] = useState("");
  const [compareAtPrice, setCompareAtPrice] = useState("");
  // bkz. denetim raporu madde 1: "Ürün kondisyonu zorunlu olmalı" - artık
  // attributes jsonb'sine gömülen serbest metin değil, yapılandırılmış ve
  // zorunlu bir alan (bkz. products.condition, her iki satıcı tipinde de).
  const [condition, setCondition] = useState<ProductCondition | "">("");
  // bkz. denetim raporu madde 2: "Kusur/deformasyon sistemi" - evet ise
  // açıklama VE fotoğraf zorunlu (bkz. handleSubmit doğrulaması).
  const [hasDefect, setHasDefect] = useState(false);
  const [defectDescription, setDefectDescription] = useState("");
  const [defectPhoto, setDefectPhoto] = useState<StagedImage | null>(null);
  const defectPhotoInputRef = useRef<HTMLInputElement>(null);
  // bkz. kullanıcı isteği: "satıcılar ürünleri yüklerken o ürünün
  // renklerinden kaç tane olduğunu girebilsinler toplam bu ürünün stok ne
  // kadar gibi şeyler olsun" - sadece kurumsal satıcı akışında (bireysel
  // satıcı tekil ürün/2.el modelinde varyant kullanmıyor, bkz. edit-product.tsx
  // aynı gerekçe).
  const [colorRows, setColorRows] = useState<ColorStockRow[]>([]);
  const colorRowKey = useRef(0);
  // bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
  // zorunlu olarak girilmeli" - renk/beden satırı eklenmezse ürün artık
  // stok takibi olmadan DEĞİL, bu düz alandaki miktarla satılır (zorunlu).
  const [plainStock, setPlainStock] = useState("");
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): ürünün fiziksel kargo
  // verisi - opsiyonel. Müşteriden alınan platform kargo bedelini değiştirmez;
  // PTT barkodu oluşturulurken varsayılan paket verisi olarak kullanılır.
  const [weightGrams, setWeightGrams] = useState("");
  const [widthCm, setWidthCm] = useState("");
  const [heightCm, setHeightCm] = useState("");
  const [lengthCm, setLengthCm] = useState("");
  const [showSizeChart, setShowSizeChart] = useState(false);
  const [sizeChart, setSizeChart] = useState<Record<string, { bust: string; waist: string; hip: string }>>({});
  const [images, setImages] = useState<StagedImage[]>([]);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [video, setVideo] = useState<File | null>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [aiFacts, setAiFacts] = useState<Record<string, string>>({});
  const [aiResult, setAiResult] = useState<EnrichResponse | null>(null);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [draftNotice, setDraftNotice] = useState("");
  const [photoError, setPhotoError] = useState("");
  const submission = useRef(false);
  const savedProduct = useRef<VendorProduct | null>(null);
  const [savedDraftId, setSavedDraftId] = useState<number | null>(null);
  const uploadedPhotos = useRef(new Map<File, number>());
  const uploadedExtras = useRef(new Set<File>());
  // bkz. satıcı paneli denetimi I8: sunucuya yüklenmiş kusur fotoğrafı - değiştirilir
  // ya da kusur işareti kaldırılırsa sunucudaki eski fotoğraf silinir.
  const uploadedDefect = useRef<{ file: File; id: number } | null>(null);
  const [removingPhoto, setRemovingPhoto] = useState<File | null>(null);

  useEffect(() => {
    if (!isIndividual) return;
    let active = true;
    readListingDraft(vendorId).then((draft) => {
      if (!draft || !active) return;
      const stage = (file: File) => ({ file, url: URL.createObjectURL(file) });
      setStep(draft.step);
      setName(draft.name); setSlug(draft.slug); setCategoryId(draft.categoryId);
      setCondition(draft.condition); setDescription(draft.description); setBrand(draft.brand);
      setBasePrice(draft.basePrice); setCompareAtPrice(draft.compareAtPrice); setAiFacts(draft.facts);
      setImages(draft.files.map(stage)); setVideo(draft.video); setHasDefect(draft.hasDefect);
      setDefectDescription(draft.defectDescription); setDefectPhoto(draft.defectFile ? stage(draft.defectFile) : null);
      setWeightGrams(draft.dimensions[0]); setWidthCm(draft.dimensions[1]);
      setHeightCm(draft.dimensions[2]); setLengthCm(draft.dimensions[3]);
      setDraftNotice("Bu cihazdaki taslak açıldı.");
    }).catch(() => {});
    return () => { active = false; };
  }, [isIndividual, vendorId]);

  async function saveOnDevice() {
    try {
      await saveListingDraft(vendorId, {
        step, name, slug, categoryId, condition, description, brand, basePrice, compareAtPrice,
        facts: aiFacts, files: images.map((image) => image.file), video, hasDefect, defectDescription,
        defectFile: defectPhoto?.file ?? null, dimensions: [weightGrams, widthCm, heightCm, lengthCm],
      });
      setDraftNotice("Taslak bu cihazda kaydedildi. Ürün ekle ekranından devam edebilirsiniz.");
    } catch {
      setDraftNotice("Taslak bu cihazda kaydedilemedi.");
    }
  }


  // Kategoriler yalnızca admin tarafından yönetilir - satıcı yeni kategori
  // OLUŞTURAMAZ (aksi halde her mağaza keyfine göre kategori açardı). Sadece
  // mevcut kategorilerden seçilir.
  useEffect(() => {
    fetchJson<Category[]>("/categories").then(setCategories).catch(() => setError("Kategoriler yüklenemedi. Sayfayı yenileyip tekrar deneyin."));
  }, []);

  // bkz. denetim raporu: "Marka yönetimi" - admin onaylı markalar
  // datalist önerisi olarak sunulur, serbest metin girişi kilitlenmez.
  const [brandSuggestions, setBrandSuggestions] = useState<string[]>([]);
  useEffect(() => {
    fetchJson<string[]>("/brands").then(setBrandSuggestions).catch(() => {});
  }, []);

  // Seçilen görseller yüklenmeden önce önizlenir; ürün oluşturulunca hepsi
  // sırayla /vendor/products/{id}/images'a gönderilir. İlk görsel vitrin olur.
  function handleAddImages(files: FileList | null) {
    if (!files || files.length === 0) return;
    const selected = Array.from(files);
    const invalidType = selected.find((file) => !ALLOWED_IMAGE_TYPES.has(file.type));
    if (invalidType) {
      setPhotoError(`${invalidType.name}: yalnız JPG, PNG, WebP veya GIF yükleyebilirsiniz.`);
      return;
    }
    const tooLarge = selected.find((file) => file.size > MAX_IMAGE_BYTES);
    if (tooLarge) {
      setPhotoError(`${tooLarge.name}: görsel en fazla 12 MB olabilir.`);
      return;
    }
    if (images.length + selected.length > MAX_PRODUCT_IMAGES) {
      setPhotoError(`Bir ürüne en fazla ${MAX_PRODUCT_IMAGES} görsel ekleyebilirsiniz.`);
      return;
    }
    setPhotoError("");
    const next = selected.map((file) => ({ file, url: URL.createObjectURL(file) }));
    setImages((prev) => [...prev, ...next]);
    if (imageInputRef.current) imageInputRef.current.value = "";
  }

  function handleVideo(file: File | undefined) {
    if (!file) {
      setVideo(null);
      return;
    }
    if (!ALLOWED_VIDEO_TYPES.has(file.type)) {
      setError("Yalnız MP4, WebM veya MOV video yükleyebilirsiniz.");
      return;
    }
    if (file.size > MAX_VIDEO_BYTES) {
      setError("Video en fazla 50 MB olabilir.");
      return;
    }
    setError(null);
    setVideo(file);
  }

  // bkz. denetim raporu madde 2: kusur fotoğrafı genel galeri görsellerinden
  // ayrı, tekil bir alan - "Bu üründe kusur var" işaretlenince zorunlu.
  function handleDefectPhoto(file: File | undefined) {
    if (!file) {
      setDefectPhoto(null);
      return;
    }
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      setError("Kusur fotoğrafı için yalnız JPG, PNG, WebP veya GIF yükleyebilirsiniz.");
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setError("Kusur fotoğrafı en fazla 12 MB olabilir.");
      return;
    }
    setError(null);
    if (defectPhoto) URL.revokeObjectURL(defectPhoto.url);
    setDefectPhoto({ file, url: URL.createObjectURL(file) });
  }

  function moveImage(from: number, to: number) {
    setImages((current) => {
      const next = [...current];
      const [image] = next.splice(from, 1);
      if (!image) return current;
      next.splice(to, 0, image);
      return next;
    });
  }

  // bkz. satıcı paneli denetimi I8: taslağa önceden yüklenmiş fotoğraf da
  // silinebilir (önceden "Sil" düğmesi kilitliydi; 8 fotoğraf yüklenip biri
  // hatalıysa sihirbazdan çıkış yoktu). Sunucudaki kopya önce silinir.
  async function removeImage(index: number) {
    const target = images[index];
    if (!target) return;
    const uploadedId = uploadedPhotos.current.get(target.file);
    if (uploadedId !== undefined && savedProduct.current) {
      setRemovingPhoto(target.file);
      setPhotoError("");
      try {
        await mutateJson(`/vendor/products/${savedProduct.current.id}/images/${uploadedId}`, "DELETE");
      } catch (err) {
        setPhotoError(err instanceof ClientApiError ? err.message : "Fotoğraf silinemedi, tekrar deneyin.");
        return;
      } finally {
        setRemovingPhoto(null);
      }
      uploadedPhotos.current.delete(target.file);
    }
    URL.revokeObjectURL(target.url);
    setImages((prev) => prev.filter((image) => image.file !== target.file));
  }

  function handleNameChange(value: string) {
    setName(value);
    if (!slugTouched) setSlug(slugify(value));
  }

  function addColorRow() {
    colorRowKey.current += 1;
    setColorRows((prev) => [...prev, { key: colorRowKey.current, color: "", size: "", stock: "0" }]);
  }

  function updateColorRow(key: number, field: "color" | "size" | "stock", value: string) {
    setColorRows((prev) => prev.map((r) => (r.key === key ? { ...r, [field]: value } : r)));
  }

  function removeColorRow(key: number) {
    setColorRows((prev) => prev.filter((r) => r.key !== key));
  }

  const totalStock = colorRows.reduce((sum, r) => sum + (Number(r.stock) || 0), 0);

  const chartSizes = [...new Set(colorRows.map((row) => row.size.trim()).filter(Boolean))];

  function updateSizeChart(label: string, field: "bust" | "waist" | "hip", value: string) {
    setSizeChart((previous) => {
      const current = previous[label] ?? { bust: "", waist: "", hip: "" };
      return { ...previous, [label]: { ...current, [field]: value } };
    });
  }

  function updateAiFact(field: string, value: string) {
    setAiFacts((previous) => ({ ...previous, [field]: value }));
  }

  function buildSizeChart(): Record<string, { bust?: number; waist?: number; hip?: number }> | undefined {
    const result: Record<string, { bust?: number; waist?: number; hip?: number }> = {};
    for (const label of chartSizes) {
      const measurements = sizeChart[label];
      if (!measurements) continue;
      const entry: { bust?: number; waist?: number; hip?: number } = {};
      for (const field of ["bust", "waist", "hip"] as const) {
        const value = Number(measurements[field]);
        if (measurements[field] && Number.isFinite(value) && value >= 30 && value <= 200) entry[field] = value;
      }
      if (Object.keys(entry).length > 0) result[label] = entry;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }

  function buildAttributes(): Record<string, string> | undefined {
    const result: Record<string, string> = { ...(aiResult?.suggestions.attributes ?? {}) };
    const mappings = isIndividual
      ? [
          ["size", "Beden"], ["color", "Renk"],
          ["material", "Materyal"], ["usage", "Kullanım"],
        ]
      : [
          ["productType", "Ürün Tipi"], ["material", "Materyal"], ["pattern", "Desen"],
          ["fit", "Kalıp"], ["collection", "Koleksiyon"], ["care", "Bakım"],
          ["targetAudience", "Kullanım Alanı"], ["notableFeatures", "Öne Çıkan Özellikler"],
        ];
    for (const [factKey, label] of mappings) {
      const value = aiFacts[factKey]?.trim();
      if (value) result[label] = value;
    }
    for (const [key, value] of Object.entries(aiFacts)) {
      if (key.startsWith("feature:") && value.trim()) result[key.slice(8)] = value.trim();
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }

  // Ürün-zeka "✨ Otomatik doldur": mevcut ad/marka/kategori/bedeni enrich
  // endpoint'ine gönderip boş alanları (açıklama, kategori) öneriyle doldurur.
  // AI kapalıyken rule katmanı önerir. Hiçbir şey kaydetmez, satıcı düzenler.
  async function handleEnrich() {
    if (name.trim().length < 1) return;
    setEnriching(true);
    setError(null);
    try {
      const sizes = colorRows
        .map((r) => r.size)
        .filter(Boolean)
        .join(",") || (isIndividual ? aiFacts.size ?? "" : "");
      const categoryName = categories.find((c) => c.id === categoryId)?.name;
      const facts = isIndividual
        ? {
            condition: PRODUCT_CONDITIONS.find((c) => c.value === condition)?.label,
            usage: aiFacts.usage,
            defects: hasDefect ? defectDescription : "yok",
            color: aiFacts.color,
            material: aiFacts.material,
            pattern: aiFacts.pattern,
          }
        : {
            color: [...new Set(colorRows.map((row) => row.color.trim()).filter(Boolean))].join(", ") || aiFacts.color,
            material: aiFacts.material,
            pattern: aiFacts.pattern,
            fit: aiFacts.fit,
            collection: aiFacts.collection,
            care: aiFacts.care,
            productType: aiFacts.productType,
            targetAudience: aiFacts.targetAudience,
            notableFeatures: aiFacts.notableFeatures,
          };
      const res = await mutateJson<EnrichResponse>(
        "/vendor/products/enrich",
        "POST",
        {
          name,
          description: description || undefined,
          brand: brand || undefined,
          category: categoryName || undefined,
          sizes: sizes || undefined,
          facts: Object.fromEntries(Object.entries(facts).filter((entry): entry is [string, string] => Boolean(entry[1]?.trim()))),
        },
      );
      setAiResult(res);
      if (!description && res.suggestions.description) setDescription(res.suggestions.description);
      if (categoryId === "" && res.suggestions.categoryId) setCategoryId(res.suggestions.categoryId);
    } catch {
      setError("Otomatik doldurma şu an çalışmadı, elle devam edebilirsiniz.");
    } finally {
      setEnriching(false);
    }
  }

  const aiGuidanceBlock = aiResult && (
    <div style={{ marginTop: 12, border: "1px solid var(--br)", borderRadius: 10, padding: 12, background: "var(--bg2, #fafafa)" }}>
      {aiResult.suggestions.title && aiResult.suggestions.title !== name && (
        <div style={{ marginBottom: 10 }}>
          <strong>Başlık önerisi:</strong> {aiResult.suggestions.title}{" "}
          <button type="button" className="btn btn-sec btn-sm" onClick={() => handleNameChange(aiResult.suggestions.title!)}>Başlığı Kullan</button>
        </div>
      )}
      {Object.keys(aiResult.suggestions.attributes).length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
          {Object.entries(aiResult.suggestions.attributes).map(([key, value]) => (
            <span key={key} className="st st-muted">{key}: {value}</span>
          ))}
        </div>
      )}
      {aiResult.guidance.missingInformation.length > 0 && (
        <div style={{ color: "var(--tx2)", fontSize: 13, marginTop: 6 }}>
          <strong>İlanı güçlendirmek için:</strong>
          <ul style={{ margin: "5px 0 0 18px" }}>{aiResult.guidance.missingInformation.map((item) => <li key={item}>{item}</li>)}</ul>
        </div>
      )}
      {aiResult.guidance.warnings.length > 0 && (
        <div style={{ color: "var(--er)", fontSize: 13, marginTop: 8 }}>
          <strong>Kontrol et:</strong>
          <ul style={{ margin: "5px 0 0 18px" }}>{aiResult.guidance.warnings.map((item) => <li key={item}>{item}</li>)}</ul>
        </div>
      )}
      <small style={{ display: "block", marginTop: 8, color: "var(--tx3)" }}>
        AI yalnız öneri verir. Yayınlamadan önce tüm bilgileri siz doğrulayın.
      </small>
    </div>
  );

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    const saveDraft = submitter instanceof HTMLButtonElement && submitter.value === "draft";
    // Sihirbazda ara adımlarda Enter'a basılırsa formu erken göndermesin -
    // sadece son adımda ("Yayınla") gerçekten gönderilir.
    if (isIndividual && step !== WIZARD_STEPS.length - 1) return;
    await saveProduct(saveDraft);
  }

  async function saveProduct(saveDraft: boolean) {
    if (submission.current) return;
    if (!categoryId) {
      setError("Lütfen bir kategori seçin");
      return;
    }
    if (!condition) {
      setError("Lütfen ürün durumunu seçin");
      return;
    }
    if (hasDefect && defectDescription.trim().length < 5) {
      setError("Kusuru en az birkaç kelimeyle açıklayın");
      return;
    }
    if (hasDefect && !defectPhoto) {
      setError("Kusur/deformasyon fotoğrafı yükleyin");
      return;
    }
    if (!isIndividual && colorRows.length === 0 && (!plainStock || Number(plainStock) <= 0)) {
      setError("Lütfen stok adedi girin veya en az bir renk/stok satırı ekleyin.");
      return;
    }
    // bkz. listeleme denetimi PL-11: önceden rengi boş satırlar sessizce
    // atlanıyordu (yalnız bedenli seçenekler kayboluyor, ürün stok 0 ile
    // oluşuyordu). Artık beden VEYA renk yeterli; ikisi de boş satır ve aynı
    // beden+renk tekrarı ürün oluşturulmadan önce reddedilir.
    if (!isIndividual && colorRows.length > 0) {
      if (colorRows.some((row) => !row.color.trim() && !row.size.trim())) {
        setError("Her seçenek satırına beden veya renkten en az birini yazın (boş satırları silin).");
        return;
      }
      const seenKeys = new Set<string>();
      for (const row of colorRows) {
        const key = `${row.size.trim().toLocaleLowerCase("tr-TR")}|${row.color.trim().toLocaleLowerCase("tr-TR")}`;
        if (seenKeys.has(key)) {
          setError(`Aynı seçenek iki kez girilmiş: ${[row.size.trim(), row.color.trim()].filter(Boolean).join(" / ")}`);
          return;
        }
        seenKeys.add(key);
      }
    }
    submission.current = true;
    setLoading(true);
    setError(null);
    setPhotoError("");
    try {
      const fields = {
        categoryId,
        name,
        slug,
        description: description || undefined,
        attributes: buildAttributes(),
        brand: brand || undefined,
        condition,
        hasDefect,
        defectDescription: hasDefect ? defectDescription : undefined,
        basePrice: Number(basePrice),
        ...(!isIndividual ? { packageUnits } : {}),
        compareAtPrice: compareAtPrice ? Number(compareAtPrice) : undefined,
        isSecondHand: isIndividual ? isSecondHandCondition(condition) : false,
        stock: !isIndividual && colorRows.length === 0 ? Number(plainStock) : undefined,
        sizeChart: buildSizeChart(),
        weightGrams: weightGrams !== "" ? Number(weightGrams) : undefined,
        widthCm: widthCm !== "" ? Number(widthCm) : undefined,
        heightCm: heightCm !== "" ? Number(heightCm) : undefined,
        lengthCm: lengthCm !== "" ? Number(lengthCm) : undefined,
      };
      const product = savedProduct.current
        ? await mutateJson<VendorProduct>(`/vendor/products/${savedProduct.current.id}`, "PATCH", fields)
        : await mutateJson<VendorProduct>("/vendor/products", "POST", fields);
      savedProduct.current = product;
      setSavedDraftId(product.id);
      const setupFailures: string[] = [];

      // Renk/beden satırları girildiyse, ürün oluştuktan sonra her biri ayrı
      // bir varyant olarak kaydedilir (mevcut /vendor/products/{id}/variants
      // uç noktası, bkz. edit-product.tsx aynı desen). Satırlar yukarıda
      // doğrulandı: her birinde beden veya renk var (bkz. PL-11).
      for (const row of colorRows) {
        const label = [row.size.trim(), row.color.trim()].filter(Boolean).join(" / ");
        try {
          await mutateJson(`/vendor/products/${product.id}/variants`, "POST", {
            color: row.color.trim() || undefined,
            size: row.size.trim() || undefined,
            stock: Number(row.stock) || 0,
          });
        } catch {
          setupFailures.push(`${label} varyantı`);
        }
      }

      // Ürün oluştu; seçilen görselleri sırayla yükle. Tek bir görsel
      // başarısız olsa da ürün oluşturuldu - kullanıcı düzenleme sayfasından
      // tekrar deneyebilir.
      for (let i = 0; i < images.length; i++) {
        setUploadStatus(`Görsel yükleniyor ${i + 1}/${images.length}...`);
        if (uploadedPhotos.current.has(images[i].file)) continue;
        try {
          const uploaded = await uploadFile<{ id: number }>(`/vendor/products/${product.id}/images`, images[i].file);
          uploadedPhotos.current.set(images[i].file, uploaded.id);
        } catch {
          setupFailures.push(`${i + 1}. ürün görseli`);
        }
      }

      if (video && !uploadedExtras.current.has(video)) {
        setUploadStatus("Video yükleniyor...");
        try {
          await uploadFile(`/vendor/products/${product.id}/video`, video);
          uploadedExtras.current.add(video);
        } catch {
          setupFailures.push("ürün videosu");
        }
      }

      // bkz. denetim raporu madde 2: kusur fotoğrafı, genel görsel yükleme
      // ucuna isDefectPhoto=true sorgu parametresiyle gönderilir (bkz.
      // vendor-products.routes.ts) - ayrı bir endpoint gerekmedi.
      if (uploadedDefect.current && (!hasDefect || uploadedDefect.current.file !== defectPhoto?.file)) {
        try {
          await mutateJson(`/vendor/products/${product.id}/images/${uploadedDefect.current.id}`, "DELETE");
          uploadedDefect.current = null;
        } catch {
          setupFailures.push("eski kusur fotoğrafının silinmesi");
        }
      }
      if (hasDefect && defectPhoto && uploadedDefect.current?.file !== defectPhoto.file) {
        setUploadStatus("Kusur fotoğrafı yükleniyor...");
        try {
          const uploaded = await uploadFile<{ id: number }>(`/vendor/products/${product.id}/images?isDefectPhoto=true`, defectPhoto.file);
          uploadedDefect.current = { file: defectPhoto.file, id: uploaded.id };
        } catch {
          setupFailures.push("kusur fotoğrafı");
        }
      }

      if (isIndividual && setupFailures.length > 0) {
        setPhotoError(`Yüklenemedi: ${setupFailures.join(", ")}. Yüklenen dosyalar taslakta saklandı.`);
        setStep(0);
        return;
      }
      if (isIndividual && images.length > 1) {
        const imageIds = images.map((image) => uploadedPhotos.current.get(image.file)!);
        await mutateJson(`/vendor/products/${product.id}/images/order`, "PATCH", { imageIds });
        await mutateJson(`/vendor/products/${product.id}/images/${imageIds[0]}/primary`, "POST", {});
      }

      // Ürün çok adımlı kurulum sırasında her zaman taslak başlar. Herhangi
      // bir medya/varyant yüklemesi yarıda kaldıysa eksik ürün otomatik
      // olarak onaya gitmez; kullanıcı düzenleme ekranında tam olarak hangi
      // adımların tekrar gerektiğini görür.
      if (setupFailures.length > 0) {
        const missing = encodeURIComponent(setupFailures.join(", "));
        router.push(`/satici/panel/urunler/${product.id}?setup=incomplete&missing=${missing}`);
        return;
      }

      if (isIndividual && !saveDraft) {
        await mutateJson(`/vendor/products/${product.id}`, "PATCH", { status: "pending" });
      }
      if (isIndividual) await clearListingDraft(vendorId).catch(() => {});
      images.forEach((img) => URL.revokeObjectURL(img.url));
      if (defectPhoto) URL.revokeObjectURL(defectPhoto.url);
      router.push(`/satici/panel/urunler/${product.id}`);
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Ürün oluşturulamadı");
    } finally {
      submission.current = false;
      setLoading(false);
      setUploadStatus(null);
    }
  }

  const imagesBlock = (
    <div className="fg">
      <label htmlFor="listing-images">Ürün fotoğrafları</label>
      {photoError && <div role="alert">
        <p>{photoError}</p>
        {savedDraftId && <button type="button" className="btn btn-sec" disabled={loading} onClick={() => void saveProduct(true)}>Yüklemeyi tekrar dene</button>}
        {savedDraftId && <Link className="btn btn-sec" href={`/satici/panel/urunler/${savedDraftId}`}>Kaydedilen taslağı aç</Link>}
      </div>}
      <div className="file-drop">
        <input
          id="listing-images"
          ref={imageInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif"
          multiple
          onChange={(e) => handleAddImages(e.target.files)}
        />
        <i className="fas fa-images" aria-hidden="true" />
        <p>Galeriden fotoğraf seç</p>
        <small>En fazla 8 fotoğraf, her biri en fazla 12 MB</small>
      </div>
      <label className="btn btn-sec product-photo-camera">
        Fotoğraf çek
        <input className="product-camera-input" type="file" accept="image/*" capture="environment" onChange={(e) => {
          handleAddImages(e.target.files);
          e.target.value = "";
        }} />
      </label>
      {images.length > 0 && (
        <div className="product-photo-grid">
          {images.map((img, i) => (
            <div className="product-photo" key={img.url}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={img.url} alt={`Ürün fotoğrafı ${i + 1}`} />
              {i === 0 ? <span className="st st-info">Kapak fotoğrafı</span> : (
                <button type="button" className="btn btn-sec btn-sm" onClick={() => moveImage(i, 0)}>Kapak yap</button>
              )}
              <div className="product-photo-actions">
                <button type="button" className="btn btn-sec btn-sm" disabled={loading || i === 0} aria-label={`${i + 1}. fotoğrafı sola taşı`} onClick={() => moveImage(i, i - 1)}>←</button>
                <button type="button" className="btn btn-sec btn-sm" disabled={loading || i === images.length - 1} aria-label={`${i + 1}. fotoğrafı sağa taşı`} onClick={() => moveImage(i, i + 1)}>→</button>
                <button type="button" className="btn btn-danger btn-sm" aria-label={`${i + 1}. fotoğrafı kaldır`} disabled={loading || removingPhoto !== null} onClick={() => void removeImage(i)}>
                  {removingPhoto === img.file ? "…" : "Sil"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const videoBlock = (
    <div className="fg">
      <label>Ürün Videosu (opsiyonel)</label>
      <div className="file-drop">
        <input
          ref={videoInputRef}
          type="file"
          accept="video/mp4,video/webm,video/quicktime"
          onChange={(e) => handleVideo(e.target.files?.[0])}
        />
        <i className="fas fa-video" />
        <p>{video ? video.name : "Kısa tanıtım videosu ekleyin"}</p>
        <small>MP4, WEBM, MOV · en fazla 50MB</small>
      </div>
    </div>
  );

  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): opsiyonel fiziksel
  // kargo verisi - platform kargo bedelinden bağımsızdır; PTT kaydında
  // satıcı gerçek paket ölçüsü girmediyse güvenli varsayılan olur.
  const shippingBlock = (
    <div className="fg">
      <label>Kargo Bilgileri (opsiyonel)</label>
      <p style={{ fontSize: "0.8rem", color: "var(--tx3)", margin: "0 0 10px" }}>
        PTT barkodu oluşturulurken varsayılan paket bilgisi olarak kullanılır. Paketlenmiş ölçüler farklıysa sipariş ekranında değiştirebilirsiniz.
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
    </div>
  );

  // bkz. denetim raporu madde 1: her iki satıcı tipinde de zorunlu.
  const conditionBlock = (
    <div className="fg">
      <label htmlFor="new-listing-condition">Ürün Durumu</label>
      <select id="new-listing-condition" className="fi" required value={condition} onChange={(e) => setCondition(e.target.value as ProductCondition)}>
        <option value="">Seçin...</option>
        {PRODUCT_CONDITIONS.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
    </div>
  );

  // bkz. denetim raporu madde 2: "kusur ise açıklama VE fotoğraf zorunlu".
  const defectBlock = (
    <div className="fg">
      <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <input type="checkbox" checked={hasDefect} onChange={(e) => setHasDefect(e.target.checked)} style={{ width: "auto" }} />
        Üründe kusur/deformasyon var
      </label>
      {hasDefect && (
        <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}>
          <textarea
            className="fi"
            rows={2}
            required
            value={defectDescription}
            onChange={(e) => setDefectDescription(e.target.value)}
            placeholder="Kusuru açıkça tarif edin (ör. sol kolda küçük leke)"
          />
          <div className="file-drop">
            <input
              ref={defectPhotoInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              onChange={(e) => handleDefectPhoto(e.target.files?.[0])}
            />
            <i className="fas fa-camera" />
            <p>{defectPhoto ? defectPhoto.file.name : "Kusuru gösteren fotoğraf yükleyin (zorunlu)"}</p>
          </div>
          {defectPhoto && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={defectPhoto.url} alt="" style={{ width: 92, height: 92, objectFit: "contain", borderRadius: 10, border: "1px solid var(--br)" }} />
          )}
        </div>
      )}
    </div>
  );

  if (!isIndividual) {
    return (
      <div className="card">
        <div className="ch">
          <h3>Yeni Ürün</h3>
        </div>
        <form className="fc" style={{ padding: "20px" }} onSubmit={handleSubmit}>
          <div className="fg">
            <label htmlFor="new-listing-category">Kategori</label>
            <select id="new-listing-category" className="fi" required value={categoryId} onChange={(e) => setCategoryId(Number(e.target.value))}>
              <option value="">Seçin...</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="fg">
            <label htmlFor="new-listing-name">Ürün Adı</label>
            <input id="new-listing-name" className="fi" required maxLength={200} value={name} onChange={(e) => handleNameChange(e.target.value)} />
          </div>
          <div className="fg">
            <label htmlFor="new-listing-slug">Ürün Adresi</label>
            <input id="new-listing-slug"
              className="fi"
              value={slug}
              onChange={(e) => {
                setSlugTouched(true);
                setSlug(slugify(e.target.value));
              }}
            />
            {/* bkz. listeleme denetimi PL-10: adres sunucuda kesinleşir. */}
            <small style={{ color: "var(--tx3)" }}>
              Boş bırakırsanız ürün adından oluşturulur; başka bir üründe kullanılıyorsa sonuna otomatik kısa bir ek eklenir.
            </small>
          </div>
          <details className="fg" style={{ border: "1px solid var(--br)", borderRadius: 10, padding: 12 }}>
            <summary style={{ cursor: "pointer", fontWeight: 700 }}>AI katalog brifi (önerilir)</summary>
            <small style={{ display: "block", margin: "6px 0 12px", color: "var(--tx3)" }}>
              Bildiğiniz gerçekleri yazın; AI profesyonel açıklama üretirken bilinmeyen özellikleri uydurmaz.
            </small>
            <div className="row2">
              <div className="fg"><label>Ürün türü</label><input className="fi" value={aiFacts.productType ?? ""} onChange={(e) => updateAiFact("productType", e.target.value)} placeholder="ör. oversize gömlek" /></div>
              <div className="fg"><label>Materyal / kumaş</label><input className="fi" value={aiFacts.material ?? ""} onChange={(e) => updateAiFact("material", e.target.value)} placeholder="Etikette yazdığı şekliyle" /></div>
              <div className="fg"><label>Desen</label><input className="fi" value={aiFacts.pattern ?? ""} onChange={(e) => updateAiFact("pattern", e.target.value)} placeholder="ör. çizgili" /></div>
              <div className="fg"><label>Kalıp</label><input className="fi" value={aiFacts.fit ?? ""} onChange={(e) => updateAiFact("fit", e.target.value)} placeholder="ör. regular fit" /></div>
              <div className="fg"><label>Koleksiyon</label><input className="fi" value={aiFacts.collection ?? ""} onChange={(e) => updateAiFact("collection", e.target.value)} placeholder="Gerçek koleksiyon adı varsa" /></div>
              <div className="fg"><label>Hedef kullanım</label><input className="fi" value={aiFacts.targetAudience ?? ""} onChange={(e) => updateAiFact("targetAudience", e.target.value)} placeholder="ör. günlük, ofis" /></div>
            </div>
            <div className="fg"><label>Bakım bilgisi</label><input className="fi" value={aiFacts.care ?? ""} onChange={(e) => updateAiFact("care", e.target.value)} placeholder="Etiketteki yıkama/bakım bilgisi" /></div>
            <div className="fg"><label>Öne çıkan doğrulanabilir özellikler</label><textarea className="fi" rows={2} value={aiFacts.notableFeatures ?? ""} onChange={(e) => updateAiFact("notableFeatures", e.target.value)} placeholder="Cep, astar, fermuar, ölçü gibi gerçek bilgiler" /></div>
          </details>
          <div className="fg">
            <label style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span>Açıklama</span>
              <button
                type="button"
                onClick={handleEnrich}
                disabled={enriching || name.trim().length < 1}
                title="Ürün adına göre açıklama ve kategori önerisi doldurur"
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  padding: "5px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--pr, #111111)",
                  background: enriching ? "var(--pr, #111111)" : "transparent",
                  color: enriching ? "#fff" : "var(--pr, #111111)",
                  cursor: enriching || name.trim().length < 1 ? "default" : "pointer",
                  opacity: name.trim().length < 1 ? 0.5 : 1,
                }}
              >
                {enriching ? "AI dolduruyor…" : "✨ AI ile otomatik doldur"}
              </button>
            </label>
            <textarea
              className="fi"
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Ürününüzü müşterilerinize tanıtın (opsiyonel)"
            />
            {aiGuidanceBlock}
          </div>
          <div className="row2">
            <div className="fg">
              <label htmlFor="new-listing-brand">Marka</label>
              <input id="new-listing-brand" className="fi" list="brand-suggestions" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="Opsiyonel" />
              <datalist id="brand-suggestions">
                {brandSuggestions.map((b) => (
                  <option key={b} value={b} />
                ))}
              </datalist>
            </div>
            <div className="fg">
              <label>Paket başına parça<input className="fi" type="number" min={1} max={100} value={packageUnits} onChange={(event) => setPackageUnits(Number(event.target.value))} /></label>
              <label htmlFor="new-listing-price">Fiyat (₺)</label>
              <input id="new-listing-price" className="fi" type="number" required min={0} step="0.01" value={basePrice} onChange={(e) => setBasePrice(e.target.value)} />
            </div>
          </div>
          <div className="fg">
            {/* bkz. listeleme denetimi PL-12: indirimden önceki (üstü çizili)
                fiyat - indirimli satış fiyatı değil. */}
            <label htmlFor="new-listing-compare-price">Eski Fiyat (üstü çizili) (₺)</label>
            <input id="new-listing-compare-price" className="fi" type="number" min={0} step="0.01" value={compareAtPrice} onChange={(e) => setCompareAtPrice(e.target.value)} placeholder="Opsiyonel" />
            <small style={{ color: "var(--tx3)" }}>
              Sadece indirim göstermek istiyorsanız ürünün önceki satış fiyatını yazın (satış fiyatından yüksek, en fazla 5 katı).
            </small>
          </div>

              <CategoryFeatureFields categoryId={categoryId} values={Object.fromEntries(Object.entries(aiFacts).filter(([key]) => key.startsWith("feature:")).map(([key, value]) => [key.slice(8), value]))}
                update={(key, value) => updateAiFact(`feature:${key}`, value)} />
          {shippingBlock}
          {conditionBlock}
          {defectBlock}

          <div className="fg">
            <label>Renk / Beden &amp; Stok</label>
            {colorRows.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
                <small style={{ color: "var(--tx3)" }}>Her satıra beden, renk ya da ikisini birden yazabilirsiniz.</small>
                {colorRows.map((row) => (
                  <div key={row.key} className="row4" style={{ alignItems: "flex-end" }}>
                    <div className="fg">
                      <label>Renk</label>
                      <input className="fi" value={row.color} onChange={(e) => updateColorRow(row.key, "color", e.target.value)} placeholder="ör. Kırmızı" />
                    </div>
                    <div className="fg">
                      <label>Beden</label>
                      <input className="fi" value={row.size} onChange={(e) => updateColorRow(row.key, "size", e.target.value)} placeholder="ör. M" />
                    </div>
                    <div className="fg">
                      <label>{packageUnits > 1 ? "Stok (paket)" : "Stok"}</label>
                      <input className="fi" type="number" min={0} value={row.stock} onChange={(e) => updateColorRow(row.key, "stock", e.target.value)} />
                    </div>
                    <button type="button" className="btn btn-danger btn-sm" onClick={() => removeColorRow(row.key)}>
                      Sil
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <button type="button" className="btn btn-sec btn-sm" onClick={addColorRow}>
                <i className="fas fa-plus" /> Renk / Beden Ekle
              </button>
              {colorRows.length > 0 && <span style={{ fontSize: "0.85rem", color: "var(--tx3)" }}>Toplam Stok: {totalStock}</span>}
            </div>
            {colorRows.length === 0 && (
              <div style={{ marginTop: 10 }}>
                <label htmlFor="new-listing-stock">{packageUnits > 1 ? "Stok (paket)" : "Stok Adedi"}</label>
                <input id="new-listing-stock" className="fi" type="number" min={1} required value={plainStock} onChange={(e) => setPlainStock(e.target.value)} placeholder="ör. 20" />
                <small style={{ color: "var(--tx3)" }}>Hiç renk eklemezseniz ürün tek seçenek olarak satılır, stok adedi girmeniz zorunludur.</small>
              </div>
            )}
          </div>

          {chartSizes.length > 0 && (
            <div className="fg">
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={showSizeChart}
                  onChange={(event) => setShowSizeChart(event.target.checked)}
                  style={{ width: "auto" }}
                />
                Beden ölçü tablosu ekle (opsiyonel)
              </label>
              <small style={{ color: "var(--tx3)" }}>
                Ürününüz standart bedenden dar veya bol kalıpsa her beden için gerçek ölçüleri santimetre olarak girin.
                Müşterinin &quot;Sana Oturur mu?&quot; önerisinde bu değerler kullanılır.
              </small>
              {showSizeChart && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 10 }}>
                  {chartSizes.map((label) => (
                    <div key={label} className="row4" style={{ alignItems: "flex-end" }}>
                      <div className="fg">
                        <label>Beden</label>
                        <input className="fi" value={label} disabled style={{ fontWeight: 600 }} />
                      </div>
                      {(["bust", "waist", "hip"] as const).map((field) => (
                        <div className="fg" key={field}>
                          <label>{field === "bust" ? "Göğüs (cm)" : field === "waist" ? "Bel (cm)" : "Kalça (cm)"}</label>
                          <input
                            className="fi"
                            type="number"
                            min={30}
                            max={200}
                            value={sizeChart[label]?.[field] ?? ""}
                            onChange={(event) => updateSizeChart(label, field, event.target.value)}
                            placeholder="—"
                          />
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {imagesBlock}
          {videoBlock}

          <p className="listing-upload-status" role="status">{uploadStatus}</p>
        {error && <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem" }}>{error}</p>}
          <button className="btn btn-pr" type="submit" disabled={loading} style={{ alignSelf: "flex-start" }}>
            {loading ? uploadStatus ?? "Kaydediliyor..." : "Ürünü Oluştur"}
          </button>
        </form>
      </div>
    );
  }

  // --- Bireysel satıcı: adım adım sihirbaz ---
  const canAdvance = [
    images.length > 0,
    name.trim().length > 1,
    categoryId !== "",
    condition !== "" && (!hasDefect || Boolean(defectDescription.trim())),
    Number(basePrice) > 0,
    true,
  ][step];
  const categoryName = categories.find((c) => c.id === categoryId)?.name;
  const selectedCategory = categories.find(category => category.id === categoryId);
  const parent = categories.find(category => category.id === selectedCategory?.parentId);
  const commission = wallet?.commissionOverride ?? wallet?.commissionTable?.find(row =>
    row.slug === selectedCategory?.slug || row.slug === parent?.slug || row.slug === null)?.rate;
  const isLastStep = step === WIZARD_STEPS.length - 1;

  return (
    <div className="card">
      <div className="ch">
        <h3>Yeni Ürün</h3>
      </div>

      <div className="wizard-steps">
        {WIZARD_STEPS.map((label, i) => (
          <div key={label} aria-current={i === step ? "step" : undefined} className={`wizard-step${i === step ? " active" : ""}${i < step ? " done" : ""}`}>
            <span className="wizard-step-dot">{i < step ? <i className="fas fa-check" /> : i + 1}</span>
            <span className="wizard-step-label">{label}</span>
          </div>
        ))}
      </div>

      <form onSubmit={handleSubmit}>
        <div key={step} className="wizard-panel fc" style={{ padding: "20px" }}>
          {step === 0 && (
            <>
              {imagesBlock}
              {videoBlock}
            </>
          )}

          {step === 1 && (
            <>
              <div className="fg">
                <label htmlFor="new-listing-name">Ürün Adı</label>
                <input id="new-listing-name" className="fi" required maxLength={200} value={name} onChange={(e) => handleNameChange(e.target.value)} placeholder="ör. Çiçek Desenli Yazlık Elbise" />
              </div>
              <div className="fg">
                <label htmlFor="new-listing-brand">Marka</label>
                <input id="new-listing-brand" className="fi" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="Opsiyonel" />
              </div>
              <div className="fg">
                <label style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <span>Açıklama</span>
                  <button type="button" className="btn btn-sec btn-sm" onClick={handleEnrich} disabled={enriching || name.trim().length < 1}>
                    {enriching ? "AI inceliyor…" : "✨ AI İlan Rehberi"}
                  </button>
                </label>
                <textarea
                  className="fi"
                  rows={4}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Kumaş, kalıp, kullanım durumu... (opsiyonel)"
                />
                {aiGuidanceBlock}
              </div>
            </>
          )}
          {step === 2 && (
            <>
              <div className="fg">
                <label htmlFor="new-listing-category">Kategori</label>
                <select id="new-listing-category" className="fi" required value={categoryId} onChange={(e) => setCategoryId(Number(e.target.value))}>
                  <option value="">Seçin...</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <CategoryFeatureFields categoryId={categoryId} values={Object.fromEntries(Object.entries(aiFacts).filter(([key]) => key.startsWith("feature:")).map(([key, value]) => [key.slice(8), value]))}
                update={(key, value) => updateAiFact(`feature:${key}`, value)} />
              <div className="row2">
                <div className="fg"><label>Beden</label><input className="fi" value={aiFacts.size ?? ""} onChange={(e) => updateAiFact("size", e.target.value)} placeholder="ör. M / 38" /></div>
                <div className="fg"><label>Renk</label><input className="fi" value={aiFacts.color ?? ""} onChange={(e) => updateAiFact("color", e.target.value)} placeholder="ör. lacivert" /></div>
                <div className="fg"><label>Materyal</label><input className="fi" value={aiFacts.material ?? ""} onChange={(e) => updateAiFact("material", e.target.value)} placeholder="Yalnız etikette yazıyorsa" /></div>
              </div>
            </>
          )}
          {step === 3 && (
            <>
              {conditionBlock}
              <div className="fg"><label>Kullanım bilgisi</label><input className="fi" value={aiFacts.usage ?? ""} onChange={(e) => updateAiFact("usage", e.target.value)} placeholder="ör. iki kez kullanıldı" /></div>
              {defectBlock}
            </>
          )}

          {step === 4 && (
            <>
              <div className="fg">
                <label htmlFor="new-listing-price">Fiyat (₺)</label>
                <input id="new-listing-price" className="fi" type="number" required min={0} step="0.01" value={basePrice} onChange={(e) => setBasePrice(e.target.value)} placeholder="0.00" />
              </div>
              <div className="fg">
                {/* bkz. listeleme denetimi PL-12 */}
                <label htmlFor="new-listing-compare-price">Eski Fiyat (üstü çizili) (₺)</label>
                <input id="new-listing-compare-price" className="fi" type="number" min={0} step="0.01" value={compareAtPrice} onChange={(e) => setCompareAtPrice(e.target.value)} placeholder="Opsiyonel" />
                <small style={{ color: "var(--tx3)" }}>
                  İndirim göstermek istiyorsanız ürünün önceki fiyatını yazın; satış fiyatından yüksek olmalı.
                </small>
              </div>
              {shippingBlock}
            </>
          )}

          {step === 4 && commission != null && Number(basePrice) > 0 && (
            <p role="status">%{commission} komisyon sonrası tahmini tutar
              {" "}{(Number(basePrice) * (1 - commission / 100)).toLocaleString("tr-TR", {style: "currency", currency: "TRY"})}.
              Kargo ve diğer kesintiler hariç.
            </p>
          )}
          {step === 5 && (
            <div className="wizard-preview">
              {images[0] && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={images[0].url} alt="" className="wizard-preview-img" />
              )}
              <div className="wizard-preview-body">
                <h4>{name || "Ürün adı"}</h4>
                <div className="wizard-preview-price">
                  {basePrice ? `${Number(basePrice).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺` : "—"}
                </div>
                <div className="wizard-preview-tags">
                  {categoryName && <span className="st st-muted">{categoryName}</span>}
                  {condition && <span className="st st-muted">{PRODUCT_CONDITIONS.find((c) => c.value === condition)?.label}</span>}
                  <span className="st st-muted">{images.length} fotoğraf</span>
                </div>
                <p className="wizard-preview-hint">
                  Ürün bilgilerini kontrol edin. Onaya gönderilen ilan, yönetici onayından sonra görünür.
                </p>
              </div>
            </div>
          )}
        </div>

        <p className="listing-upload-status" role="status">{uploadStatus}</p>
        {error && <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem", padding: "0 20px" }}>{error}</p>}

        {draftNotice && <p className="listing-upload-status" role="status">{draftNotice}</p>}
        <div className="wizard-nav">
          {!isLastStep && <button type="button" className="btn btn-sec" disabled={loading} onClick={() => void saveOnDevice()}>Bu cihazda taslağı kaydet</button>}
          <button type="button" className="btn btn-sec" onClick={() => setStep((s) => s - 1)} disabled={step === 0 || loading}>
            <i className="fas fa-arrow-left" /> Geri
          </button>
          {isLastStep ? (
            <div className="wizard-submit-actions">
              <button type="submit" className="btn btn-sec" value="draft" disabled={loading}>Taslak kaydet</button>
              <button type="submit" className="btn btn-pr btn-lg" disabled={loading}>
                {loading ? uploadStatus ?? "Kaydediliyor..." : "Onaya gönder"}
              </button>
            </div>
          ) : (
            <button type="button" className="btn btn-pr" onClick={() => setStep((s) => s + 1)} disabled={!canAdvance}>
              İleri <i className="fas fa-arrow-right" />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
