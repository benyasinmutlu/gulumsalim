import { randomBytes } from "node:crypto";
import { hasRealDiscount } from "../product-intelligence/normalize/discount";
import { slugify } from "../../lib/slugify";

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

// bkz. listeleme denetimi PL-10: ürün adresleri tüm satıcılar arasında
// benzersiz ve önceden tarayıcıda üretiliyordu; "zara-siyah-elbise" başka bir
// satıcıda varsa son adımda 409 "Bu ürün adresi zaten kullanılıyor" dönüyordu
// (bireysel sihirbaz adres alanını hiç göstermiyor). İstemcinin slug'ı artık
// yalnız öneridir: sunucu slugify eder, doluysa kısa bir son ek ekler (toplu
// yükleme ile aynı yaklaşım).
const PRODUCT_SLUG_MAX_BASE = 120;

export function productSlugBase(requested: string | null | undefined, name: string): string {
  const base = slugify(requested ?? "") || slugify(name) || "urun";
  return base.slice(0, PRODUCT_SLUG_MAX_BASE).replace(/-+$/, "") || "urun";
}

export function withSlugSuffix(base: string): string {
  return `${base}-${randomBytes(3).toString("hex")}`;
}

export async function pickAvailableProductSlug(
  base: string,
  isTaken: (slug: string) => Promise<boolean>,
  attempts = 5,
): Promise<string | null> {
  if (!(await isTaken(base))) return base;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const candidate = withSlugSuffix(base);
    if (!(await isTaken(candidate))) return candidate;
  }
  return null;
}

// Drizzle (0.44+) sürücü hatasını DrizzleQueryError.cause içine sarar; PG
// hata kodu/kısıt adı birkaç katman içeride olabilir (bkz. orders/
// order-concurrency.ts isRetryableTransactionError aynı desen).
export function pgErrorInfo(err: unknown): { code?: string; constraint?: string } {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (typeof candidate.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return { code: candidate.code, constraint: typeof candidate.constraint === "string" ? candidate.constraint : undefined };
    }
    current = candidate.cause;
  }
  return {};
}

// products.slug UNIQUE ihlali (kontrol ile INSERT arasındaki yarış) mı?
export function isProductSlugUniqueViolation(err: unknown): boolean {
  const { code, constraint } = pgErrorInfo(err);
  return code === "23505" && (!constraint || constraint.includes("slug"));
}

// bkz. satıcı paneli denetimi I8: galeri sınırı yalnız genel (vitrin)
// fotoğrafları sayar; kusur fotoğrafları ayrı sınırlanır. Önceden kusur
// fotoğrafı da 8'lik sınıra sayılıyordu ama sihirbaz 8 + 1 kusur fotoğrafına
// izin veriyordu - 8 fotoğraflı kusurlu ürün hiç tamamlanamıyordu.
export const MAX_PRODUCT_IMAGES = 8;
export const MAX_DEFECT_PHOTOS = 3;

export function productImageCap(isDefectPhoto: boolean): number {
  return isDefectPhoto ? MAX_DEFECT_PHOTOS : MAX_PRODUCT_IMAGES;
}
