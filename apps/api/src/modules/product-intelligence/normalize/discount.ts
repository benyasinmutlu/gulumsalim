// bkz. listeleme denetimi PL-5/PL-15: "eski (üstü çizili) fiyat" kuralının
// tek doğruluk kaynağı. Tekli giriş (vendor-products.routes.ts), toplu içe
// aktarma (normalize/index.ts) ve XML/feed (merchant-feed.parser.ts) AYNI
// tavanı kullanır - önceden tekli 5x, toplu 20x, feed sınırsızdı. Tavanın
// gerekçesi (Ticaret Bakanlığı "aldatıcı indirim" yönetmeliği, 2026-08-01)
// için bkz. vendor-products.routes.ts yorumu.
export const MAX_DISCOUNT_MULTIPLE = 5;

export type CompareAtPriceProblem = "not_higher" | "too_high";

// null/undefined eski fiyat = indirim yok (geçerli). Aksi halde eski fiyat
// satış fiyatından büyük ve en fazla MAX_DISCOUNT_MULTIPLE katı olmalı.
export function compareAtPriceProblem(
  basePrice: number,
  compareAtPrice: number | null | undefined,
): CompareAtPriceProblem | null {
  if (compareAtPrice === null || compareAtPrice === undefined) return null;
  if (!(compareAtPrice > basePrice)) return "not_higher";
  if (compareAtPrice > basePrice * MAX_DISCOUNT_MULTIPLE) return "too_high";
  return null;
}

// Vitrinde "indirim" sayılması için eski fiyatın gerçekten satış fiyatından
// yüksek olması gerekir (bkz. PL-5: feed kampanyası bitince eski fiyat güncel
// fiyatın ALTINDA kalabiliyordu ve ürün yine "indirimli" listeleniyordu).
export function hasRealDiscount(basePrice: number, compareAtPrice: number | null | undefined): boolean {
  return compareAtPrice !== null && compareAtPrice !== undefined && compareAtPrice > basePrice && basePrice > 0;
}

export function discountPercent(basePrice: number, compareAtPrice: number | null | undefined): number {
  if (!hasRealDiscount(basePrice, compareAtPrice)) return 0;
  return Math.round((1 - basePrice / (compareAtPrice as number)) * 100);
}
