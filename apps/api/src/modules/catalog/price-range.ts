// bkz. listeleme denetimi PL-13: sepet bir varyantın fiyatını
// `priceOverride ?? basePrice` olarak tahsil eder (cart.service.ts), ama
// kartlar, fiyat sıralaması/filtresi ve JSON-LD yalnız basePrice'ı
// gösteriyordu. basePrice 100 / tüm varyantlar 150 olan bir ürün listede
// "100 ₺, %33 indirim" görünüp her seçenekte 150 ₺ tahsil ediyordu.
//
// Etkin fiyat aralığı ürünün TÜM varyantları üzerinden hesaplanır - ürün
// sayfası da stoğu biten varyantı listeden çıkarmaz (yalnız "Stokta Yok"
// der), bu yüzden aralık stok değiştikçe oynamaz. Varyantsız ürünün aralığı
// tek noktadır (basePrice).
export interface VariantPriceInput {
  priceOverride: string | number | null;
}

export interface EffectivePriceRange {
  minPrice: number;
  maxPrice: number;
}

export function effectivePriceRange(basePrice: number, variants: readonly VariantPriceInput[]): EffectivePriceRange {
  const prices = variants
    .map((variant) => (variant.priceOverride === null ? basePrice : Number(variant.priceOverride)))
    .filter((price) => Number.isFinite(price));
  if (prices.length === 0) return { minPrice: basePrice, maxPrice: basePrice };
  return { minPrice: Math.min(...prices), maxPrice: Math.max(...prices) };
}

// Meili fiyat filtresi etkin en düşük fiyata (kartta gösterilen "başlangıç"
// fiyatı) göre çalışır. Deploy ile reindex arasındaki kısa pencerede eski
// dokümanlarda minPrice alanı yoktur; o dokümanlar basePrice ile filtrelenir
// ki fiyat filtresi boş sonuç dönmesin.
export function meiliPriceFilter(operator: ">=" | "<=", value: number): string {
  return `(minPrice ${operator} ${value} OR (minPrice NOT EXISTS AND basePrice ${operator} ${value}))`;
}
