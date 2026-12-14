async function campaignScope(id?: number) {
  if (!id) return undefined;
  const { listLiveCampaignRows } = await import("../orders/campaign.repository");
  const campaign = (await listLiveCampaignRows()).find(row => row.id === id);
  if (!campaign) return "id = -1";
  if (campaign.scope === "all") return undefined;
  const key = { product: "id", vendor: "vendorId", category: "categoryId" }[campaign.scope];
  return `${key} = ${campaign.scopeId ?? -1}`;
}

import { fieldsForCategory, parseFeatureSelections } from "./category-filters";
import { attachProductBadges } from "./product-badges";
import { decodeCursor, encodeCursor } from "../../lib/pagination";
import { findActiveVendorBySlugPublic } from "../vendors/vendor.repository";
import { getProductFacets as getProductFacetsFromIndex, needsSearchIndex, searchProducts } from "./catalog.search";
import {
  fetchSocialProofByIds,
  findCategoryBySlug,
  findProductBySlug,
  getCategoryIdWithDescendants,
  listActiveCategories,
  countActiveProducts,
  listActiveProducts,
} from "./catalog.repository";
import type { ListProductsQuery } from "./catalog.schemas";
import { sizeNeighbors } from "../product-intelligence/normalize/size";
import type { SizePrefs } from "../../db/schema/customers";

// Müşterinin beden tercihlerini "bir alt + asıl + bir üst" komşularıyla
// birlikte tek, tekil bir beden listesine açar (Meilisearch inStockSizes IN).
function expandSizePrefs(prefs: SizePrefs): string[] {
  const out = new Set<string>();
  for (const s of prefs.kadinBeden ?? []) for (const n of sizeNeighbors(s, "kadinBeden")) out.add(n);
  for (const s of prefs.ayakkabiNo ?? []) for (const n of sizeNeighbors(String(s), "ayakkabiNo")) out.add(n);
  for (const s of prefs.cocukBeden ?? []) for (const n of sizeNeighbors(s, "cocukBeden")) out.add(n);
  return [...out];
}

export async function getCategories() {
  return listActiveCategories();
}

export async function getProducts(query: ListProductsQuery, sizePrefs?: SizePrefs | null) {
  let categoryIds: number[] | undefined;
  let featureFields: string[] = [];
  if (query.category) {
    const category = await findCategoryBySlug(query.category);
    if (!category) return { items: [], nextCursor: null };
    // Üst kategori (ör. "Giyim") ziyaret edilince alt kategorilerinin
    // ürünleri de gelsin diye (bkz. getCategoryIdWithDescendants yorumu).
    categoryIds = await getCategoryIdWithDescendants(category.id);
    if (query.features) featureFields = await fieldsForCategory(category.id);
  }

  let vendorId: number | number[] | undefined;
  if (query.vendor) {
    const slugs = [...new Set(query.vendor.split(",").filter(Boolean))];
    const matches = await Promise.all(slugs.map(slug => findActiveVendorBySlugPublic(slug)));
    const ids = matches.flatMap(store => store ? [store.id] : []);
    if (!ids.length) return { items: [], nextCursor: null };
    vendorId = ids.length === 1 ? ids[0] : ids;
  }

  // "Bedenime uygun": profildeki bedenler + komşuları (stok-farkında filtre).
  // Bayrak kapalıysa ya da beden yoksa undefined → normal gözatma bozulmaz.
  const fitSizes = query.fitToMe && sizePrefs ? expandSizePrefs(sizePrefs) : undefined;

  const filterParams = {
    search: query.search,
    categoryIds,
    vendorId,
    size: query.size,
    features: Object.fromEntries(Object.entries(parseFeatureSelections(query.features)).filter(([key]) => featureFields.includes(key))),
    sizes: fitSizes && fitSizes.length > 0 ? fitSizes : undefined,
    color: query.color,
    brand: query.brand,
    minRating: query.minRating,
    minPrice: query.minPrice,
    maxPrice: query.maxPrice,
    saleOnly: query.saleOnly,
    minDiscountPercent: query.minDiscountPercent,
    secondHand: query.secondHand,
    condition: query.condition,
    campaignFilter: await campaignScope(query.campaignId),
    photoReviews: query.photoReviews,
    freeShipping: query.freeShipping,
    vendorType: query.vendorType,
    sort: query.sort,
  };

  // Metin arama ya da herhangi bir facet filtresi/sıralama varsa
  // Meilisearch'e gidilir (gerçek tam metin arama + filtreleme);
  // sade kategori/fiyat gözatma mevcut Postgres keyset sorgusunda kalır
  // (1M+ üründe OFFSET'ten daha ölçeklenebilir).
  if (needsSearchIndex(filterParams)) {
    // bkz. listeleme denetimi PL-20: Meili yolunda cursor bir sayfa numarasıdır;
    // bozuk/başka yoldan kalma değer (NaN) offset'i bozuyordu -> ilk sayfa.
    const requestedPage = query.cursor ? Number(query.cursor) : 0;
    const page = Number.isSafeInteger(requestedPage) && requestedPage >= 0 ? requestedPage : 0;
    const { items, hasMore, total } = await searchProducts({ ...filterParams, page, limit: query.limit, exactCount: query.includeTotal });
    // Meilisearch dokümanı favori/satış/görüntülenme sayaçlarını taşımaz
    // (bkz. catalog.repository.ts fetchSocialProofByIds yorumu) - burada
    // Postgres'ten canlı eklenir, Postgres yolunun (listActiveProducts)
    // ürettiğiyle aynı alanlar tamamlanmış olur.
    const counts = await fetchSocialProofByIds(items.map((i) => i.id));
    const enriched = items.map((item) => ({
      ...item,
      viewCount: counts.get(item.id)?.viewCount ?? 0,
      favoriteCount: counts.get(item.id)?.favoriteCount ?? 0,
      purchaseCount: counts.get(item.id)?.purchaseCount ?? 0,
    }));
    return { items: await attachProductBadges(enriched), total, nextCursor: hasMore ? String(page + 1) : null };
  }

  // bkz. listeleme denetimi PL-20: elle üretilmiş {"id":1,"createdAt":"x"}
  // Invalid Date ile Postgres hatasına (500) düşüyordu - geçersizse ilk sayfa.
  const decodedCursor = query.cursor ? decodeCursor(query.cursor) : null;
  const cursor =
    decodedCursor && Number.isSafeInteger(decodedCursor.id) && !Number.isNaN(Date.parse(decodedCursor.createdAt)) ? decodedCursor : null;

  const browseParams = {
    categoryIds,
    minPrice: query.minPrice,
    maxPrice: query.maxPrice,
    saleOnly: query.saleOnly,
    minDiscountPercent: query.minDiscountPercent,
    secondHand: query.secondHand,
    condition: query.condition,
    campaignFilter: await campaignScope(query.campaignId),
    photoReviews: query.photoReviews,
    freeShipping: query.freeShipping,
    vendorType: query.vendorType,
    cursor,
    limit: query.limit,
  };
  const [rows, total] = await Promise.all([listActiveProducts(browseParams), query.includeTotal ? countActiveProducts(browseParams) : undefined]);

  const hasMore = rows.length > query.limit;
  const items = hasMore ? rows.slice(0, query.limit) : rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;

  return { items, nextCursor, total };
}

// bkz. kullanıcı isteği: "filtrelerde renk ve marka gibi şeyleri
// listelenenlere göre değişsin" - /urunler sayfasındaki filtre kenar
// çubuğu artık sabit bir renk/marka listesi değil, bu uçtan aldığı GERÇEK
// (mevcut kategori/fiyat/beden/puan/mağaza/arama filtrelerine göre sonuç
// döndürecek) değerleri gösterir.
export async function getProductFacets(query: ListProductsQuery) {
  let categoryIds: number[] | undefined;
  let featureFields: string[] = [];
  if (query.category) {
    const category = await findCategoryBySlug(query.category);
    if (!category) return { brands: [], colors: [] };
    categoryIds = await getCategoryIdWithDescendants(category.id);
    if (query.features) featureFields = await fieldsForCategory(category.id);
  }

  if (categoryIds?.[0]) featureFields = await fieldsForCategory(categoryIds[0]);
  return getProductFacetsFromIndex({
    featureFields,
    search: query.search,
    categoryIds,

    size: query.size,
    features: Object.fromEntries(Object.entries(parseFeatureSelections(query.features)).filter(([key]) => featureFields.includes(key))),
    minRating: query.minRating,
    minPrice: query.minPrice,
    maxPrice: query.maxPrice,
    saleOnly: query.saleOnly,
    minDiscountPercent: query.minDiscountPercent,
    secondHand: query.secondHand,
    condition: query.condition,
    campaignFilter: await campaignScope(query.campaignId),
    photoReviews: query.photoReviews,
    freeShipping: query.freeShipping,
    vendorType: query.vendorType,
  });
}

export async function getProductBySlug(slug: string) {
  const product = await findProductBySlug(slug);
  if (!product) return null;
  const [enriched] = await attachProductBadges([product], true);
  return enriched ?? null;
}
