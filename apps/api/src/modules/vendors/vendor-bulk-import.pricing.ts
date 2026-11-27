import { normalizePrice } from "../product-intelligence/normalize/price";
import { isShoutingTitle } from "../product-intelligence/normalize/text";

// bkz. listeleme denetimi PL-12: satıcı tablolarında "İndirimli Fiyat"
// sütunu SATIŞ (kampanya) fiyatı demektir; önceden compareAtPrice'a (eski,
// üstü çizili fiyat) eşleniyordu ve "Fiyat 500 / İndirimli 400" satırı 500'den
// indirimsiz yayına giriyordu. Burada iki sütun birlikte yorumlanır:
//   - indirimli < fiyat  -> satış = indirimli, üstü çizili = fiyat
//   - yalnız indirimli   -> satış = indirimli
//   - indirimli >= fiyat -> indirimli yok sayılır (uyarı)
// Girdi/çıktı HAM metindir; asıl normalizasyon/validasyon normalizeProductInput'ta.
export interface BulkPricingInput {
  price: string;
  salePrice: string;
  compareAtPrice: string;
}

export interface BulkPricingResult {
  basePrice: string;
  compareAtPrice: string;
  warnings: string[];
}

export function resolveBulkPricing(input: BulkPricingInput): BulkPricingResult {
  const salePriceRaw = (input.salePrice ?? "").trim();
  if (!salePriceRaw) return { basePrice: input.price, compareAtPrice: input.compareAtPrice, warnings: [] };

  const sale = normalizePrice(salePriceRaw).value;
  if (!sale || Number(sale) <= 0) {
    return { basePrice: input.price, compareAtPrice: input.compareAtPrice, warnings: [`İndirimli fiyat okunamadı (${salePriceRaw}); yok sayıldı`] };
  }
  const list = normalizePrice(input.price).value;
  if (!list) return { basePrice: salePriceRaw, compareAtPrice: input.compareAtPrice, warnings: [] };

  if (Number(sale) < Number(list)) {
    const warnings = (input.compareAtPrice ?? "").trim()
      ? ["Hem eski fiyat hem indirimli fiyat verildi; üstü çizili fiyat olarak Fiyat sütunu kullanıldı"]
      : [];
    return { basePrice: salePriceRaw, compareAtPrice: input.price, warnings };
  }
  if (Number(sale) === Number(list)) return { basePrice: input.price, compareAtPrice: input.compareAtPrice, warnings: [] };
  return {
    basePrice: input.price,
    compareAtPrice: input.compareAtPrice,
    warnings: ["İndirimli fiyat satış fiyatından düşük değil; yok sayıldı"],
  };
}

// bkz. listeleme denetimi PL-15: toplu yükleme tekli girişteki ürün adı
// kurallarını (vendor-products.schemas.ts productNameSchema) uygular - en az 2
// karakter ve tamamen büyük harfli "spam" başlık yasağı. null = geçerli.
export function bulkProductNameProblem(name: string): string | null {
  if (name.trim().length < 2) return "Ürün adı en az 2 karakter olmalı";
  if (isShoutingTitle(name)) return "Ürün adını tamamen büyük harfle yazmayın";
  return null;
}
