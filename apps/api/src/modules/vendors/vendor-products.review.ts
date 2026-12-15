// Bireysel satıcı ürünlerinde "değişiklik sonrası yeniden onay" kuralı.
//
// bkz. sahip kararı (2026-12-15): bireysel (2. el) satıcının ürünü admin
// onayından geçtikten sonra satıcı adı/markayı/kategoriyi/açıklamayı/
// fotoğrafları/fiyatı serbestçe değiştirebiliyordu ve ürün incelemesiz
// yayında kalıyordu (ör. onaylanmış 150 TL'lik çanta, sahte lüks marka adıyla
// 1.500 TL'ye çekilip yayında kalıyordu). Artık bireysel satıcıda,
// onaylanmış (aktif ya da satıcının kendi durdurduğu pasif) bir ürünün
// "denetlenen" içeriği değişirse ürün, değişiklikle AYNI işlemde yeniden
// incelemeye düşer. Kurumsal satıcının davranışı değişmedi.
//
// Denetlenen değişiklikler (herhangi biri yeterli):
//   - ad, adres (slug), marka, kategori, açıklama
//   - ürün özellikleri (attributes - ürün sayfasında tablo olarak görünür)
//   - ürün durumu (condition), "2. el" işareti, kusur bilgisi (var/yok ya da
//     kusur açıklaması) - alıcının gördüğü ürün beyanı
//   - satış fiyatında (basePrice) mevcut fiyata göre %30'dan FAZLA artış/azalış
//     (tam %30 yayında kalır)
//   - eski (üstü çizili) fiyat: yeni bir değer, referansa (mevcut eski fiyat,
//     yoksa mevcut satış fiyatı) göre %30'dan fazla saparsa. İndirimi
//     kaldırmak (null) denetlenmez - ürün hakkında yeni bir iddia eklemez.
//   - görsel ekleme (kusur fotoğrafı dahil) ve görsel silme; satıcının
//     yüklediği video (yeni video). Yalnız sıralama / kapak seçimi denetlenmez
//     (zaten incelenmiş görseller arasında yer değiştirir).
// Denetlenmeyenler: stok, varyant stoğu/fiyatı (bireysel satıcıda varyant
// yok), kargo bilgileri (ağırlık/ölçü, ücretsiz kargo), beden tablosu, %30
// içindeki fiyat değişiklikleri, video silme.

export type ProductStatus = "draft" | "pending" | "active" | "inactive" | "rejected";
export type VendorType = "business" | "individual";

export type ReReviewReason =
  | "name"
  | "slug"
  | "brand"
  | "category"
  | "description"
  | "attributes"
  | "condition"
  | "second_hand"
  | "defect"
  | "price"
  | "compare_at_price"
  | "images"
  | "video";

// Fiyat değişikliğinde yayında kalma sınırı (dahil): %30.
export const RE_REVIEW_PRICE_CHANGE_PERCENT = 30;

export const PRODUCT_RE_REVIEW_PENDING_MESSAGE = "Ürününüz yapılan değişiklik nedeniyle yeniden onaya gönderildi.";
export const PRODUCT_RE_REVIEW_DRAFT_MESSAGE =
  "Ürününüz yapılan değişiklik nedeniyle taslağa alındı. Yeniden yayına almak için 'Onaya Gönder'i kullanın.";

export interface ModeratedProductSnapshot {
  status: ProductStatus;
  name: string;
  slug: string;
  brand: string | null;
  categoryId: number;
  description: string | null;
  attributes: Record<string, string> | null;
  condition: string | null;
  isSecondHand: boolean;
  hasDefect: boolean;
  defectDescription: string | null;
  basePrice: string | number;
  compareAtPrice: string | number | null;
}

// Yalnız istekte GELEN alanlar dolu olur (undefined = değişmiyor).
export interface ModeratedProductPatch {
  name?: string;
  slug?: string;
  brand?: string;
  categoryId?: number;
  description?: string;
  attributes?: Record<string, string>;
  condition?: string;
  isSecondHand?: boolean;
  hasDefect?: boolean;
  defectDescription?: string;
  basePrice?: number;
  // null = indirimi kaldır.
  compareAtPrice?: number | null;
}

// Düzenleme formu her kayıtta bütün alanları yeniden gönderir; yalnız büyük/
// küçük harf, boşluk ya da görünmez karakter farkı "değişiklik" sayılmasın
// (aksi halde stok/kargo kaydı bile ürünü onaya düşürürdü).
export function canonicalText(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f​-‍⁠﻿]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("tr-TR");
}

function canonicalAttributes(attributes: Record<string, string> | null | undefined): string {
  const entries = Object.entries(attributes ?? {})
    .map(([key, value]) => [canonicalText(key), canonicalText(value)] as const)
    .filter(([key, value]) => key !== "" && value !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

function toCents(value: string | number): number {
  return Math.round(Number(value) * 100);
}

// Kuruş üzerinden tam sayı karşılaştırması (kayan nokta yuvarlaması sınırı
// kaydırmasın): |yeni - eski| > eski * %30 ise denetlenir. Tam %30 yayında kalır.
export function isPriceChangeBeyondLimit(previous: string | number, next: string | number): boolean {
  const previousCents = toCents(previous);
  const nextCents = toCents(next);
  if (!(previousCents > 0)) return nextCents !== previousCents;
  return Math.abs(nextCents - previousCents) * 100 > previousCents * RE_REVIEW_PRICE_CHANGE_PERCENT;
}

export function moderatedChangeReasons(current: ModeratedProductSnapshot, patch: ModeratedProductPatch): ReReviewReason[] {
  const reasons: ReReviewReason[] = [];
  if (patch.name !== undefined && canonicalText(patch.name) !== canonicalText(current.name)) reasons.push("name");
  if (patch.slug !== undefined && patch.slug !== current.slug) reasons.push("slug");
  if (patch.brand !== undefined && canonicalText(patch.brand) !== canonicalText(current.brand)) reasons.push("brand");
  if (patch.categoryId !== undefined && patch.categoryId !== current.categoryId) reasons.push("category");
  if (patch.description !== undefined && canonicalText(patch.description) !== canonicalText(current.description)) reasons.push("description");
  if (patch.attributes !== undefined && canonicalAttributes(patch.attributes) !== canonicalAttributes(current.attributes)) reasons.push("attributes");
  if (patch.condition !== undefined && patch.condition !== current.condition) reasons.push("condition");
  if (patch.isSecondHand !== undefined && patch.isSecondHand !== current.isSecondHand) reasons.push("second_hand");

  const effectiveHasDefect = patch.hasDefect ?? current.hasDefect;
  const defectFlagChanged = patch.hasDefect !== undefined && patch.hasDefect !== current.hasDefect;
  const defectTextChanged =
    effectiveHasDefect && patch.defectDescription !== undefined && canonicalText(patch.defectDescription) !== canonicalText(current.defectDescription);
  if (defectFlagChanged || defectTextChanged) reasons.push("defect");

  if (patch.basePrice !== undefined && isPriceChangeBeyondLimit(current.basePrice, patch.basePrice)) reasons.push("price");
  if (patch.compareAtPrice !== undefined && patch.compareAtPrice !== null) {
    const reference = current.compareAtPrice ?? current.basePrice;
    if (isPriceChangeBeyondLimit(reference, patch.compareAtPrice)) reasons.push("compare_at_price");
  }
  return reasons;
}

// Denetlenen değişiklik sonrası ürünün yeni durumu; null = durum değişmez.
//   - Yalnız bireysel satıcı ve yalnız daha önce onaylanmış (active/inactive)
//     ürün. Taslak/onay bekleyen/reddedilmiş ürün zaten yayında değil ve
//     yayına ancak admin onayıyla girebilir.
//   - Satıcı ürünün yayında olmasını istiyorsa (aktif ürün ya da pasiften
//     "aktif"e/"onaya" çekme) -> "pending": admin onaylayınca tekrar yayına girer.
//   - Satıcı ürünü durdurmuşsa ya da bu istekte durduruyorsa/taslağa alıyorsa
//     -> "draft": satıcının durdurma kararı korunur (admin onayıyla kendiliğinden
//     yayına girmez), ama pasiften onaysız "aktif"e dönüş yolu kapanır; ürün
//     ancak "Onaya Gönder" ile yayına dönebilir.
export function reReviewStatus(input: {
  vendorType: VendorType | null | undefined;
  currentStatus: ProductStatus;
  requestedStatus?: ProductStatus;
  reasons: readonly ReReviewReason[];
}): "pending" | "draft" | null {
  if (input.vendorType !== "individual" || input.reasons.length === 0) return null;
  const wantsLive = input.requestedStatus === undefined ? input.currentStatus === "active" : input.requestedStatus === "active" || input.requestedStatus === "pending";
  if (input.currentStatus === "active" || input.currentStatus === "inactive") return wantsLive ? "pending" : "draft";
  return null;
}

export function reReviewMessage(status: "pending" | "draft"): string {
  return status === "pending" ? PRODUCT_RE_REVIEW_PENDING_MESSAGE : PRODUCT_RE_REVIEW_DRAFT_MESSAGE;
}

// API yanıtına eklenen alanlar (satıcı paneli mesajı bunlardan gösterir).
export function reReviewResponseFields(status: "pending" | "draft" | null | undefined) {
  if (!status) return { reReviewRequired: false as const };
  return { reReviewRequired: true as const, reReviewStatus: status, reReviewMessage: reReviewMessage(status) };
}
