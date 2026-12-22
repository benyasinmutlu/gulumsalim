import type { Category } from "./types";

// "Üzerimde Dene" yalnız giyilen ürünlerde anlamlıdır. Aksesuar, çanta,
// ayakkabı ve kozmetikte buton gösterilmez (2026-12-22 denetimi: kozmetik
// ürünü de kıyafetin üstüne yapıştırılıyordu). İzin listesi kök kategori
// slug'ına göredir; yeni bir giyim kökü eklenirse buraya da eklenmeli.
const TRYON_ROOTS = new Set(["giyim", "spor-outdoor", "cocuk"]);
const KIND_BY_SLUG = new Map<string, TryOnKind>([
  ["ust-giyim", "upper"],
  ["dis-giyim", "upper"],
  ["alt-giyim", "lower"],
  ["elbise", "full"],
]);

// Ürünün türü: ürün fotoğrafından hangi parçanın alınacağını ve
// kullanıcının hangi kıyafetinin yerine geçeceğini belirler.
//  - upper: üst giyim / dış giyim (kazak, gömlek, ceket...)
//  - lower: alt giyim (pantolon, etek, şort...)
//  - full:  tek parça ya da takım (elbise, tulum...)
export type TryOnKind = "upper" | "lower" | "full";

// Kategori tek başına yetmediğinde (alt kategorisi olmayan kökler, başka
// kategoriye konmuş elbiseler) ürün adından ipucu alınır.
const BOUNDARY = "[^a-zçğıöşü]";
const word = (list: string) => new RegExp(`(^|${BOUNDARY})(${list})(${BOUNDARY}|$)`);
const FULL_WORDS = word("elbise|elbisesi|tulum|tulumu|abiye|salopet|jile|takım|takımı");
const LOWER_WORDS = word("pantolon|pantolonu|etek|eteği|şort|sort|şortu|tayt|taytı|jean|jeans|eşofman altı|bermuda|kapri|jogger|palazzo");
const UPPER_WORDS = word("ceket|ceketi|yelek|yeleği|mont|montu|kaban|hırka|kazak|gömlek|gömleği|bluz|tişört|sweatshirt|tunik|büstiyer|atlet|süveter|trençkot|kimono");

// Ürün görselleri S3'te ve S3 CORS başlığı göndermiyor; tarayıcıdaki model
// çapraz kaynaklı görselin piksellerini okuyamaz, bu yüzden ürün
// fotoğrafından kıyafeti kesip çıkaramazdı. Next'in görsel sunucusu
// (/_next/image) aynı kaynaktan servis eder ve izinli host next.config.ts
// images.remotePatterns'te tanımlıdır. Göreli (/uploads) ve data: adresleri
// zaten aynı kaynaktır.
export const TRYON_IMAGE_HOSTS = new Set(["gulum-salim-uploads.s3.eu-north-1.amazonaws.com"]);

/**
 * Ürün görselinin aynı kaynaktan okunabilir adresi. width, Next'in izinli
 * genişliklerinden biri olmalıdır (imageSizes / deviceSizes): 256 küçük
 * önizleme, 1200 kıyafetin kesileceği tam görsel.
 */
export function tryOnImageSrc(url: string, width: 256 | 1200 = 1200): string {
  if (url.startsWith("/") || url.startsWith("data:")) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && TRYON_IMAGE_HOSTS.has(parsed.hostname) && parsed.pathname.startsWith("/products/")) {
      // Next 16 varsayılan olarak yalnız q=75'e izin verir (images.qualities).
      return `/_next/image?url=${encodeURIComponent(url)}&w=${width}&q=75`;
    }
  } catch {
    /* geçersiz adres: olduğu gibi kullanılır */
  }
  return url;
}

/** Ürün "Üzerimde Dene"ye uygunsa türünü, değilse null döner. */
export function tryOnKindFor(categoryId: number | null | undefined, categories: Category[], productName = ""): TryOnKind | null {
  if (categoryId == null) return null;
  const byId = new Map(categories.map((c) => [c.id, c]));
  let current = byId.get(categoryId);
  let byCategory: TryOnKind | null = null;
  // Döngüye karşı derinlik sınırı (ağaç 2-3 seviye).
  for (let depth = 0; current && depth < 10; depth++) {
    byCategory ??= KIND_BY_SLUG.get(current.slug) ?? null;
    if (current.parentId == null) {
      if (!TRYON_ROOTS.has(current.slug)) return null;
      const name = productName.toLocaleLowerCase("tr-TR");
      // Adında açıkça elbise/tulum/takım geçen ürün, üst giyime konmuş olsa
      // da tek parçadır (ör. "gömlek yaka mini elbise").
      if (byCategory !== "lower" && FULL_WORDS.test(name)) return "full";
      if (byCategory) return byCategory;
      // Alt kategorisi olmayan kökler (çocuk, spor): adda alt giyim sözcüğü
      // varsa ve ardından bir üst giyim sözcüğü gelmiyorsa alt giyimdir.
      const lower = name.search(LOWER_WORDS);
      if (lower >= 0 && !UPPER_WORDS.test(name.slice(lower + 1))) return "lower";
      return "upper";
    }
    current = byId.get(current.parentId);
  }
  return null;
}
