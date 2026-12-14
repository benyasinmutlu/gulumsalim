// bkz. listeleme denetimi PL-13: sepet her varyantı `priceOverride ??
// basePrice` ile tahsil eder, ama kart/arama/JSON-LD yalnız basePrice'ı
// gösteriyordu (basePrice 100, tüm varyantlar 150 -> listede "100 ₺ %33
// indirim", sepette 150 ₺). API liste satırlarına etkin fiyat aralığını
// (minPrice/maxPrice) ekler; eski önbellekli yanıtlarda alan yoksa basePrice.

export interface PricedListItem {
  basePrice: string;
  compareAtPrice: string | null;
  minPrice?: string | null;
  maxPrice?: string | null;
}

export interface PriceDisplay {
  min: number;
  max: number;
  // Seçeneklere göre fiyat değişiyor mu ("100,00 – 150,00 ₺")
  isRange: boolean;
  // Üstü çizili eski fiyat - yalnız tek fiyatlı üründe ve gerçekten yüksekse
  oldPrice: number | null;
  // Etkin en düşük fiyata göre; aralıkta "%x'e varan" olarak okunur
  discountPercent: number | null;
}

export function priceDisplay(item: PricedListItem): PriceDisplay {
  const base = Number(item.basePrice);
  const min = item.minPrice != null ? Number(item.minPrice) : base;
  const max = item.maxPrice != null ? Number(item.maxPrice) : base;
  const isRange = max > min;
  const compareAt = item.compareAtPrice !== null ? Number(item.compareAtPrice) : null;
  const discounted = compareAt !== null && compareAt > 0 && compareAt > min;
  const percent = discounted ? Math.round((1 - min / compareAt) * 100) : 0;
  return {
    min,
    max,
    isRange,
    oldPrice: discounted && !isRange ? compareAt : null,
    discountPercent: percent > 0 ? percent : null,
  };
}

// Ürün detayında varyantlar zaten elde - aynı kuralla aralık hesaplanır.
export function variantPriceRange(
  basePrice: string,
  variants: readonly { priceOverride: string | null }[],
): { minPrice: string; maxPrice: string } {
  const base = Number(basePrice);
  const prices = variants
    .map((variant) => (variant.priceOverride === null ? base : Number(variant.priceOverride)))
    .filter((price) => Number.isFinite(price));
  if (prices.length === 0) return { minPrice: base.toFixed(2), maxPrice: base.toFixed(2) };
  return { minPrice: Math.min(...prices).toFixed(2), maxPrice: Math.max(...prices).toFixed(2) };
}

export function formatTry(value: number): string {
  return value.toLocaleString("tr-TR", { minimumFractionDigits: 2 });
}

export function formatPriceLabel(display: Pick<PriceDisplay, "min" | "max" | "isRange">): string {
  return display.isRange ? `${formatTry(display.min)} – ${formatTry(display.max)} ₺` : `${formatTry(display.min)} ₺`;
}

// Türkçe yönelme eki sayının okunuşunun son kelimesine göre: "%33'e" (üç),
// "%20'ye" (yirmi), "%40'a" (kırk), "%6'ya" (altı).
const UNIT_DATIVE = ["", "e", "ye", "e", "e", "e", "ya", "ye", "e", "a"];
const TENS_DATIVE = ["", "a", "ye", "a", "a", "ye", "a", "e", "e", "a"];

export function percentDativeSuffix(percent: number): string {
  const n = Math.round(Math.abs(percent));
  if (n % 100 === 0) return n === 0 ? "'a" : "'e"; // sıfır'a, yüz'e
  const units = n % 10;
  if (units !== 0) return `'${UNIT_DATIVE[units]}`;
  return `'${TENS_DATIVE[Math.floor(n / 10) % 10]}`;
}

// "%33 İndirim" ya da aralıklı üründe "%33'e varan İndirim".
export function discountBadgeText(display: PriceDisplay, word = "İndirim"): string | null {
  if (display.discountPercent === null) return null;
  return display.isRange
    ? `%${display.discountPercent}${percentDativeSuffix(display.discountPercent)} varan ${word}`
    : `%${display.discountPercent} ${word}`;
}
