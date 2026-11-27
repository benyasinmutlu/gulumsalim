import { hasRealDiscount } from "../product-intelligence/normalize/discount";

function formatTry(value: number): string {
  return value.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// bkz. listeleme denetimi PL-1 (KRİTİK): varyantın priceOverride alanı sepet,
// ödeme ve feed tarafından o seçeneğin TAM birim fiyatı olarak kullanılır
// (cart.service.ts: unitPrice = priceOverride ?? basePrice). Panel önceden
// alanı "Fiyat Farkı" diye gösteriyordu; 520 TL'lik ürüne "+20" yazan satıcı
// XL'i 20 TL'ye satıyordu. Ürün fiyatının yarısından düşük bir seçenek fiyatı
// neredeyse her zaman bu yanlış anlamadır, bu yüzden reddedilir. Üstü çizili
// eski fiyat gösterilen bir üründe seçenek fiyatı o eski fiyatı aşamaz
// (aksi halde "indirimli" görünen ürün daha pahalıya satılır - PL-13).
// Yalnız satıcı varyant uçlarında uygulanır; feed kendi fiyatını yazar.
export const MIN_VARIANT_PRICE_RATIO = 0.5;

export function variantPriceProblem(
  priceOverride: number | null | undefined,
  basePrice: number,
  compareAtPrice: number | null | undefined,
): string | null {
  if (priceOverride === null || priceOverride === undefined) return null;
  if (basePrice > 0 && priceOverride < basePrice * MIN_VARIANT_PRICE_RATIO) {
    return (
      `Seçenek fiyatı bu seçeneğin TAM satış fiyatıdır (fiyat farkı değil). ` +
      `Ürün fiyatının (${formatTry(basePrice)} ₺) yarısından düşük olamaz; ürün fiyatıyla aynıysa alanı boş bırakın.`
    );
  }
  if (hasRealDiscount(basePrice, compareAtPrice) && priceOverride > (compareAtPrice as number)) {
    return `Seçenek fiyatı, ürünün üstü çizili eski fiyatından (${formatTry(compareAtPrice as number)} ₺) yüksek olamaz.`;
  }
  return null;
}

// bkz. listeleme denetimi PL-11: aynı ürün içinde beden+renk kombinasyonu
// tekil olmalı (DB'de unique index yok - migration eklemeden uygulama
// katmanında, ürün satırı kilitliyken kontrol edilir). Karşılaştırma boşluk
// ve büyük/küçük harf duyarsızdır ("M"/"m ", "Kırmızı"/"KIRMIZI").
function normalizeVariantPart(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("tr-TR");
}

export function variantIdentityKey(size: string | null | undefined, color: string | null | undefined): string {
  return `${normalizeVariantPart(size)}|${normalizeVariantPart(color)}`;
}

export function hasVariantIdentity(size: string | null | undefined, color: string | null | undefined): boolean {
  return normalizeVariantPart(size) !== "" || normalizeVariantPart(color) !== "";
}
