import { meiliClient, PRODUCTS_INDEX } from "../../lib/meilisearch";
import { meiliPriceFilter } from "./price-range";

export interface SearchProductsParams {
  search?: string;
  categoryIds?: number[];
  vendorId?: number;
  size?: string;
  // "Bedenime uygun göster": kullanıcının profildeki bedenleri + ±1 komşuları,
  // stok-farkında (inStockSizes) eşleşir. size (tekil facet) ile birlikte de
  // gelebilir; ikisi AND'lenir.
  sizes?: string[];
  color?: string;
  brand?: string;
  minRating?: number;
  minPrice?: number;
  maxPrice?: number;
  saleOnly?: boolean;
  minDiscountPercent?: number;
  secondHand?: boolean;
  // bkz. denetim raporu madde 11: "Ürün Durumu, Satıcı tipi, Ücretsiz kargo".
  condition?: string;
  freeShipping?: boolean;
  vendorType?: "individual" | "business";
  sort?: "price-asc" | "price-desc" | "newest" | "popular" | "best_selling" | "most_favorited" | "highest_discount";
  page: number;
  limit: number;
}

// Bir arama isteğinin Meilisearch'e mi (metin arama/facet filtre/sıralama
// varsa) yoksa mevcut basit Postgres keyset sorgusuna mı (sade kategori/
// fiyat gözatma) gideceğine burada karar verilir - listProductsQuerySchema
// (bkz. catalog.schemas.ts) ile aynı alan isimlerini kullanır.
export function needsSearchIndex(params: Omit<SearchProductsParams, "page" | "limit">): boolean {
  return Boolean(
    params.search ||
      params.size ||
      params.sizes?.length ||
      params.color ||
      params.brand ||
      params.vendorId ||
      params.minRating ||
      (params.sort && params.sort !== "newest") ||
      params.secondHand ||
      params.condition ||
      params.freeShipping ||
      params.vendorType,
  );
}

const SORT_MAP: Record<NonNullable<SearchProductsParams["sort"]>, string[]> = {
  // bkz. listeleme denetimi PL-13: kartta gösterilen etkin en düşük fiyat.
  "price-asc": ["minPrice:asc"],
  "price-desc": ["minPrice:desc"],
  newest: ["createdAt:desc"],
  popular: ["avgRating:desc"],
  best_selling: ["salesCount:desc"],
  most_favorited: ["favoriteCount:desc"],
  highest_discount: ["discountPercent:desc"],
};

// bkz. kullanıcı isteği: "filtrelerde renk ve marka gibi şeyleri
// listelenenlere göre değişsin, listelende x markası varsa filtrede de x
// markası olsun" - sabit bir renk/marka listesi göstermek yerine, Meilisearch
// facetDistribution ile MEVCUT filtrelere (kategori/fiyat/beden/puan/mağaza/
// arama) göre GERÇEKTEN sonuç döndürecek renk/marka değerleri hesaplanır.
// Renk/marka'nın KENDİSİ bu filtreye dahil edilmez - aksi halde bir renk
// seçildiğinde diğer renkler facet'ten düşerdi (tek seçim aynı anda birini
// göstermesi gerekirken sıfırlanmış gibi görünürdü).
export async function getProductFacets(params: Omit<SearchProductsParams, "page" | "limit" | "color" | "brand" | "sort">) {
  const filters: string[] = ["visible = true"];
  if (params.categoryIds?.length) filters.push(`categoryId IN [${params.categoryIds.join(",")}]`);
  if (params.vendorId !== undefined) filters.push(`vendorId = ${params.vendorId}`);
  if (params.size) filters.push(`sizes = ${JSON.stringify(params.size)}`);
  if (params.sizes?.length) filters.push(`inStockSizes IN [${params.sizes.map((s) => JSON.stringify(s)).join(", ")}]`);
  if (params.minRating !== undefined) filters.push(`avgRating >= ${params.minRating}`);
  if (params.minPrice !== undefined) filters.push(meiliPriceFilter(">=", params.minPrice));
  if (params.maxPrice !== undefined) filters.push(meiliPriceFilter("<=", params.maxPrice));
  if (params.saleOnly) filters.push("onSale = true");
  if (params.minDiscountPercent !== undefined) filters.push(`discountPercent >= ${params.minDiscountPercent}`);
  if (params.secondHand) filters.push("isSecondHand = true");
  if (params.condition) filters.push(`condition = ${JSON.stringify(params.condition)}`);
  if (params.freeShipping) filters.push("freeShipping = true");
  if (params.vendorType) filters.push(`vendorIsIndividual = ${params.vendorType === "individual"}`);

  const result = await meiliClient.index(PRODUCTS_INDEX).search(params.search ?? "", {
    filter: filters.join(" AND "),
    facets: ["brand", "colors"],
    limit: 0,
  });

  const dist = result.facetDistribution ?? {};
  const brands = Object.keys(dist.brand ?? {}).sort((a, b) => a.localeCompare(b, "tr"));
  const colors = Object.keys(dist.colors ?? {}).sort((a, b) => a.localeCompare(b, "tr"));
  return { brands, colors };
}

export async function searchProducts(params: SearchProductsParams) {
  const filters: string[] = ["visible = true"];
  // bkz. catalog.repository.ts getCategoryIdWithDescendants - üst kategori
  // seçilince kendi id'si + alt kategorilerinin id'leri birlikte gelir,
  // Meilisearch'ün "IN" söz dizimiyle tek filtrede eşleştirilir.
  if (params.categoryIds?.length) filters.push(`categoryId IN [${params.categoryIds.join(",")}]`);
  if (params.vendorId !== undefined) filters.push(`vendorId = ${params.vendorId}`);
  if (params.size) filters.push(`sizes = ${JSON.stringify(params.size)}`);
  // Bedenime uygun: stoğu olan bedenlerden herhangi biri eşleşsin (OR).
  if (params.sizes?.length) filters.push(`inStockSizes IN [${params.sizes.map((s) => JSON.stringify(s)).join(", ")}]`);
  if (params.color) filters.push(`colors = ${JSON.stringify(params.color)}`);
  if (params.brand) filters.push(`brand = ${JSON.stringify(params.brand)}`);
  if (params.minRating !== undefined) filters.push(`avgRating >= ${params.minRating}`);
  if (params.minPrice !== undefined) filters.push(meiliPriceFilter(">=", params.minPrice));
  if (params.maxPrice !== undefined) filters.push(meiliPriceFilter("<=", params.maxPrice));
  if (params.saleOnly) filters.push("onSale = true");
  if (params.minDiscountPercent !== undefined) filters.push(`discountPercent >= ${params.minDiscountPercent}`);
  if (params.secondHand) filters.push("isSecondHand = true");
  if (params.condition) filters.push(`condition = ${JSON.stringify(params.condition)}`);
  if (params.freeShipping) filters.push("freeShipping = true");
  if (params.vendorType) filters.push(`vendorIsIndividual = ${params.vendorType === "individual"}`);

  const result = await meiliClient.index(PRODUCTS_INDEX).search(params.search ?? "", {
    filter: filters.join(" AND "),
    sort: params.sort ? SORT_MAP[params.sort] : undefined,
    offset: params.page * params.limit,
    limit: params.limit,
  });

  return {
    items: (result.hits as MeiliProductDoc[]).map(toProductListItem),
    hasMore: result.estimatedTotalHits !== undefined && (params.page + 1) * params.limit < result.estimatedTotalHits,
  };
}

// bkz. mağaza UI denetimi VU-15: /magazalar her mağaza rafı için ayrı bir
// GET /products?vendor=&sort=popular isteği atıyordu (sayfa başına 12 istek).
// Aynı filtre/sıralama (visible + vendorId, "popular" = avgRating:desc) tek bir
// Meilisearch multi-search çağrısında çalışır. multi-search desteklemeyen eski
// bir Meili sürümünde mağaza başına searchProducts'a düşülür.
export async function searchPopularProductsByVendors(vendorIds: number[], limit: number) {
  const shelves = new Map<number, ReturnType<typeof toProductListItem>[]>();
  if (vendorIds.length === 0) return shelves;
  try {
    const response = await meiliClient.multiSearch({
      queries: vendorIds.map((vendorId) => ({
        indexUid: PRODUCTS_INDEX,
        q: "",
        filter: `visible = true AND vendorId = ${vendorId}`,
        sort: SORT_MAP.popular,
        limit,
      })),
    });
    response.results.forEach((result, i) => {
      const vendorId = vendorIds[i];
      if (vendorId !== undefined) shelves.set(vendorId, (result.hits as MeiliProductDoc[]).map(toProductListItem));
    });
  } catch (err) {
    console.warn("[search] multi-search başarısız, mağaza başına aramaya düşülüyor", err instanceof Error ? err.message : err);
    const results = await Promise.all(
      vendorIds.map((vendorId) =>
        searchProducts({ vendorId, sort: "popular", page: 0, limit })
          .then((result) => result.items)
          .catch(() => []),
      ),
    );
    results.forEach((items, i) => {
      const vendorId = vendorIds[i];
      if (vendorId !== undefined) shelves.set(vendorId, items);
    });
  }
  return shelves;
}

// Çağıran taraf (catalog.service.ts) için Postgres yolunun ürettiğiyle
// BİREBİR AYNI şekle normalize edilir - Meilisearch dokümanındaki
// sayısal createdAt/basePrice, API sözleşmesini (ProductListItem)
// bozmasın diye burada string'e çevrilir.
function toProductListItem(doc: MeiliProductDoc) {
  return {
    id: doc.id,
    name: doc.name,
    slug: doc.slug,
    basePrice: doc.basePrice.toFixed(2),
    // bkz. listeleme denetimi PL-13: reindex öncesi eski dokümanda alan yok.
    minPrice: (doc.minPrice ?? doc.basePrice).toFixed(2),
    maxPrice: (doc.maxPrice ?? doc.basePrice).toFixed(2),
    compareAtPrice: doc.compareAtPrice !== null ? doc.compareAtPrice.toFixed(2) : null,
    createdAt: new Date(doc.createdAt).toISOString(),
    vendorStoreName: doc.vendorName,
    vendorSlug: doc.vendorSlug,
    categorySlug: doc.categorySlug,
    primaryImageUrl: doc.primaryImageUrl,
    avgRating: doc.avgRating || null,
    reviewCount: doc.reviewCount,
    // bkz. olay: 2026-08-02 - bu ikisi (isSecondHand zaten var olan bir
    // alandı) daha önce bu normalize edilmiş şekle hiç kopyalanmıyordu,
    // yani filtrelenmiş/sıralanmış arama sonuçlarında "2. El" rozeti hiç
    // çıkmıyordu - fark edilip aynı anda düzeltildi. vendorIsIndividual
    // "Bireysel Satıcı" rozeti için (bkz. product-card.tsx).
    isSecondHand: doc.isSecondHand,
    vendorIsIndividual: doc.vendorIsIndividual,
    // bkz. kullanıcı isteği: "ürünlerin isimlerine güvenme" - anasayfada
    // ürün renklerine göre dinamik bir çerçeve/glow efekti için isimden
    // tahmin yerine varyantların gerçek renk alanı (bkz. search-index.
    // service.ts buildProductDocument) doğrudan taşınır.
    colors: doc.colors,
  };
}

interface MeiliProductDoc {
  id: number;
  name: string;
  slug: string;
  basePrice: number;
  minPrice?: number;
  maxPrice?: number;
  compareAtPrice: number | null;
  createdAt: number;
  vendorName: string;
  vendorSlug: string;
  categorySlug: string;
  primaryImageUrl: string | null;
  avgRating: number;
  reviewCount: number;
  isSecondHand: boolean;
  vendorIsIndividual: boolean;
  colors: string[];
}
