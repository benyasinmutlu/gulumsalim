import { z } from "zod";

// bkz. listeleme denetimi PL-19: z.coerce.boolean() boş olmayan HER metni true
// yapıyordu ("?saleOnly=false" indirimli filtresini AÇIYORDU). Sorgu dizesi
// bayrakları yalnız "true"/"1"/"on" ise açık sayılır; boş/eksik = belirtilmemiş.
export const queryBooleanSchema = z.preprocess((value) => {
  if (value === undefined || value === null || value === "") return undefined;
  return value === true || value === "true" || value === "1" || value === "on";
}, z.boolean().optional());

export const listProductsQuerySchema = z.object({
  category: z.string().optional(),
  cursor: z.string().optional(),
  includeTotal: queryBooleanSchema,
  limit: z.coerce.number().int().min(1).max(50).default(12),
  minPrice: z.coerce.number().nonnegative().optional(),
  maxPrice: z.coerce.number().nonnegative().optional(),
  search: z.string().trim().min(1).max(120).optional(),
  saleOnly: queryBooleanSchema,
  // bkz. kullanıcı isteği (2026-08-02): "İndirim Oranlarına Göre Keşfet"
  // (Trendyol'dan ilham) - "%X ve üzeri indirim" kartları için, saleOnly'nin
  // dar bir uzantısı (Meilisearch'e yönlendirmiyor, bkz. catalog.search.ts
  // needsSearchIndex - direkt Postgres'te hesaplanan gerçek indirim yüzdesi).
  minDiscountPercent: z.coerce.number().min(0).max(100).optional(),
  secondHand: queryBooleanSchema,
  // bkz. denetim raporu madde 11: "Ürün Durumu, Satıcı tipi, Ücretsiz/
  // avantajlı kargo" filtreleri - backend'de alan zaten vardı (products.condition,
  // products.freeShipping, vendors.vendorType), sadece sorgu/index katmanına
  // hiç bağlanmamıştı.
  condition: z.enum(["new_with_tags", "new_without_tags", "very_good", "good", "used"]).optional(),
  campaignId: z.coerce.number().int().positive().optional(),
  photoReviews: queryBooleanSchema,
  freeShipping: queryBooleanSchema,
  vendorType: z.enum(["individual", "business"]).optional(),
  // Meilisearch tabanlı facet filtreleri/sıralama (bkz. catalog.search.ts) -
  // bunlardan biri verilirse sorgu Postgres keyset yerine Meilisearch'e gider.
  size: z.string().max(240).optional(),
  // "Bedenime uygun göster" anahtarı - açıkken sunucu, giriş yapmış müşterinin
  // profildeki bedenlerini (+ ±1 komşu, stok-farkında) filtre olarak uygular.
  // Beden bilgisi istemciden GELMEZ, tek kaynak profildir.
  fitToMe: queryBooleanSchema,
  color: z.string().max(240).optional(),
  features: z.string().max(2500).optional(),
  brand: z.string().optional(),
  vendor: z.string().max(2048).refine(value => value.split(",").length <= 30).optional(),
  minRating: z.coerce.number().min(1).max(5).optional(),
  // bkz. denetim raporu madde 12: "En çok satan / En çok beğenilen / En
  // yüksek indirim" sıralamaları - Meilisearch dokümanına eklenen sortable
  // salesCount/favoriteCount/discountPercent alanlarını kullanır (bkz.
  // catalog.search.ts SORT_MAP, search-index.service.ts).
  sort: z
    .enum(["price-asc", "price-desc", "newest", "popular", "best_selling", "most_favorited", "most_reviewed", "highest_discount"])
    .optional(),
});

export type ListProductsQuery = z.infer<typeof listProductsQuerySchema>;

export const productSlugParamsSchema = z.object({
  slug: z.string().min(1),
});

export const toggleFavoriteSchema = z.object({
  productId: z.number().int().positive(),
});
