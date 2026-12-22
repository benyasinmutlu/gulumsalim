import type { Category } from "./types";

// "Üzerimde Dene" yalnız giyilen ürünlerde anlamlıdır: kıyafet maskesine
// bindirme yapar. Aksesuar, çanta, ayakkabı ve kozmetikte buton gösterilmez
// (2026-12-22 denetimi: kozmetik ürünü de kıyafetin üstüne yapıştırılıyordu).
// İzin listesi kök kategori slug'ına göredir; yeni bir giyim kökü eklenirse
// buraya da eklenmeli.
const TRYON_ROOTS = new Set(["giyim", "spor-outdoor", "cocuk"]);
// Alt giyim bel hizasından bindirilir (bkz. virtual-tryon.tsx placement).
const BOTTOM_SLUGS = new Set(["alt-giyim"]);

export type TryOnPlacement = "top" | "bottom";

// Ürün görselleri S3'te ve S3 CORS başlığı göndermiyor; tarayıcı modeli
// (WebGL) çapraz kaynaklı görseli okuyamaz, bu yüzden ürün fotoğrafından
// kıyafeti kesip çıkaramazdı. Next'in görsel sunucusu (/_next/image) aynı
// kaynaktan servis eder ve izinli host next.config.ts images.remotePatterns'te
// tanımlıdır. Göreli (/uploads) ve data: adresleri zaten aynı kaynaktır.
export const TRYON_IMAGE_HOSTS = new Set(["gulum-salim-uploads.s3.eu-north-1.amazonaws.com"]);

export function tryOnImageSrc(url: string): string {
  if (url.startsWith("/") || url.startsWith("data:")) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && TRYON_IMAGE_HOSTS.has(parsed.hostname) && parsed.pathname.startsWith("/products/")) {
      // Next 16 varsayılan olarak yalnız q=75'e izin verir (images.qualities).
      return `/_next/image?url=${encodeURIComponent(url)}&w=828&q=75`;
    }
  } catch {
    /* geçersiz adres: olduğu gibi kullanılır */
  }
  return url;
}

export function tryOnPlacementFor(categoryId: number | null | undefined, categories: Category[]): TryOnPlacement | null {
  if (categoryId == null) return null;
  const byId = new Map(categories.map((c) => [c.id, c]));
  let current = byId.get(categoryId);
  let bottom = false;
  // Döngüye karşı derinlik sınırı (ağaç 2-3 seviye).
  for (let depth = 0; current && depth < 10; depth++) {
    if (BOTTOM_SLUGS.has(current.slug)) bottom = true;
    if (current.parentId == null) return TRYON_ROOTS.has(current.slug) ? (bottom ? "bottom" : "top") : null;
    current = byId.get(current.parentId);
  }
  return null;
}
