import { featureFilterTokens } from "./category-filters";
import { and, avg, count, eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { categories, productReviews, products, productVariants, vendors } from "../../db/schema/index";
import { meiliClient, PRODUCTS_INDEX } from "../../lib/meilisearch";
import { attachPrimaryImages, favoriteCountExpr, netSalesUnitsExpr } from "./catalog.repository";
import { discountPercent, hasRealDiscount } from "../product-intelligence/normalize/discount";
import { effectivePriceRange } from "./price-range";

// Meilisearch dokümanı - Postgres ana kaynak olarak kalır, bu sadece bir
// arama/filtre projeksiyonu. `visible`, ürünün VE satıcının aynı anda aktif
// olup olmadığını yakalar - sorgu tarafında iki ayrı JOIN yerine tek bir
// filtrelenebilir alan.
async function buildProductDocument(productId: number) {
  const [row] = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      description: products.description,
      attributes: products.attributes,
      brand: products.brand,
      basePrice: products.basePrice,
      packageUnits: products.packageUnits,
      compareAtPrice: products.compareAtPrice,
      categoryId: products.categoryId,
      categoryName: categories.name,
      categorySlug: categories.slug,
      vendorId: products.vendorId,
      vendorName: vendors.storeName,
      vendorSlug: vendors.storeSlug,
      createdAt: products.createdAt,
      firstPublishedAt: products.firstPublishedAt,
      isSecondHand: products.isSecondHand,
      vendorType: vendors.vendorType,
      productStatus: products.status,
      vendorStatus: vendors.status,
      // bkz. denetim raporu madde 11: "Ürün Durumu, Ücretsiz kargo" filtreleri.
      condition: products.condition,
      freeShipping: products.freeShipping,
      // bkz. denetim raporu madde 12: "En çok satan / En çok beğenilen"
      // sıralamaları - burada sadece SIRALAMA için kullanılır, gerçek
      // görüntülenen sayı arama sonrası Postgres'ten tazelenir (bkz.
      // catalog.service.ts fetchSocialProofByIds), bu yüzden hafif gecikmeli
      // olması (senkronizasyon anındaki değer) sorun değil.
      salesCount: netSalesUnitsExpr,
      favoriteCount: favoriteCountExpr,
    })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .innerJoin(categories, eq(products.categoryId, categories.id))
    .where(eq(products.id, productId))
    .limit(1);
  if (!row) return null;

  const [variants, ratingRow, [withImage]] = await Promise.all([
    db
      .select({
        size: productVariants.size,
        color: productVariants.color,
        stock: productVariants.stock,
        priceOverride: productVariants.priceOverride,
      })
      .from(productVariants)
      .where(eq(productVariants.productId, productId)),
    db
      .select({ photo: sql<boolean>`bool_or(${productReviews.photoWebp} IS NOT NULL)`, average: avg(productReviews.rating), total: count(productReviews.id) })
      .from(productReviews)
      .where(and(eq(productReviews.productId, productId), eq(productReviews.status, "approved"))),
    attachPrimaryImages([{ id: row.id }], false),
  ]);

  // bkz. listeleme denetimi PL-13: kart/sıralama/filtre/indirim, sepetin
  // gerçekten tahsil ettiği varyant fiyatlarının en düşüğüne göre.
  const basePrice = Number(row.basePrice);
  const compareAtPrice = row.compareAtPrice !== null ? Number(row.compareAtPrice) : null;
  const { minPrice, maxPrice } = effectivePriceRange(basePrice, variants);

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    brand: row.brand,
    basePrice,
    packageUnits: row.packageUnits,
    minPrice,
    maxPrice,
    compareAtPrice,
    categoryId: row.categoryId,
    categoryName: row.categoryName,
    categorySlug: row.categorySlug,
    vendorId: row.vendorId,
    vendorName: row.vendorName,
    vendorSlug: row.vendorSlug,
    primaryImageUrl: withImage?.primaryImageUrl ?? null,
    createdAt: row.firstPublishedAt?.getTime() || row.createdAt.getTime(),
    sizes: [...new Set(variants.map((v) => v.size).filter((s): s is string => !!s))],
    // "Bedenime uygun göster" filtresi bunu kullanır: sadece stoğu >0 olan
    // varyantların bedenleri - "M var ama stok 0" ürün filtreye girmesin.
    inStockColors: [...new Set(variants.flatMap((variant) => variant.stock > 0 && variant.color ? [variant.color] : []))],
    inStockSizes: [...new Set(variants.filter((v) => v.size && v.stock > 0).map((v) => v.size as string))],
    featureTokens: featureFilterTokens(row.attributes),
    availableVariantKeys: [...new Set(variants.filter((variant) => variant.stock > 0).flatMap(({ size, color }) => [
      ...(size ? [JSON.stringify([size, null])] : []),
      ...(color ? [JSON.stringify([null, color])] : []),
      ...(size && color ? [JSON.stringify([size, color])] : []),
    ]))],
    colors: [...new Set(variants.map((v) => v.color).filter((c): c is string => !!c))],
    avgRating: ratingRow[0]?.average ? Number(ratingRow[0].average) : 0,
    hasReviewPhoto: !!ratingRow[0]?.photo,
    reviewCount: ratingRow[0]?.total ?? 0,
    // bkz. listeleme denetimi PL-5: eski fiyat güncel fiyatın altında/eşitse
    // (ör. feed kampanyası bitti) ürün "indirimli" sayılmaz - SQL saleOnly
    // (catalog.repository.ts) ile aynı kural.
    onSale: hasRealDiscount(minPrice, compareAtPrice),
    isSecondHand: row.isSecondHand,
    vendorIsIndividual: row.vendorType === "individual",
    visible: row.productStatus === "active" && row.vendorStatus === "active",
    condition: row.condition,
    freeShipping: row.freeShipping,
    salesCount: row.salesCount,
    favoriteCount: row.favoriteCount,
    // bkz. denetim raporu madde 12: "En yüksek indirim" sıralaması - gerçek
    // etkin en düşük fiyat/compareAtPrice farkından hesaplanır (sahte bir
    // yüzde alanı tutulmuyor, bkz. catalog.repository.ts listActiveProducts).
    discountPercent: discountPercent(minPrice, compareAtPrice),
  };
}

export async function syncProductToIndex(productId: number) {
  const doc = await buildProductDocument(productId);
  if (!doc) {
    await meiliClient.index(PRODUCTS_INDEX).deleteDocument(productId).catch(() => {});
    return;
  }
  await meiliClient.index(PRODUCTS_INDEX).addDocuments([doc]);
}

export async function removeProductFromIndex(productId: number) {
  await meiliClient.index(PRODUCTS_INDEX).deleteDocument(productId).catch(() => {});
}

// bkz. listeleme denetimi PL-7: görsel, feed ve kategori değişiklikleri arama
// dokümanını hiç tazelemiyordu (satılmış/fiyatı değişmiş ürün aramada eski
// haliyle kalıyor, silinen görsel kırık küçük resim oluyordu). Bu yardımcılar
// COMMIT SONRASI çağrılır; istek yanıtını bekletmez, hata sessizce yutulmaz
// loglanır (dış bir outbox/yeniden deneme yok - gece reindex'i ayrı iş).
const INDEX_SYNC_BATCH = 20;

function logIndexSyncFailure(context: string, productId: number, err: unknown) {
  console.warn(`[search-index] ${context}: ürün ${productId} senkronlanamadı`, err instanceof Error ? err.message : err);
}

export function syncProductToIndexInBackground(productId: number, context: string): void {
  syncProductToIndex(productId).catch((err) => logIndexSyncFailure(context, productId, err));
}

export async function syncProductsToIndex(productIds: Iterable<number>, context: string): Promise<void> {
  const ids = [...new Set(productIds)];
  // Feed/kategori binlerce ürüne dokunabilir - bağlantı havuzunu boğmamak
  // için küçük partiler halinde sıralı işlenir (reindexAllProducts'ın aksine).
  for (let i = 0; i < ids.length; i += INDEX_SYNC_BATCH) {
    await Promise.all(
      ids.slice(i, i + INDEX_SYNC_BATCH).map((id) => syncProductToIndex(id).catch((err) => logIndexSyncFailure(context, id, err))),
    );
  }
}

export function syncProductsToIndexInBackground(productIds: Iterable<number>, context: string): void {
  syncProductsToIndex(productIds, context).catch((err) => console.warn(`[search-index] ${context}: toplu senkron durdu`, err));
}

// Kategori slug/ad/aktiflik değişince (admin) o kategorinin ürünlerinin
// dokümanındaki categorySlug/categoryName tazelenir (bkz. PL-4/PL-7).
export function reindexCategoryProductsInBackground(categoryId: number): void {
  db.select({ id: products.id })
    .from(products)
    .where(eq(products.categoryId, categoryId))
    .then((rows) => syncProductsToIndex(rows.map((row) => row.id), `kategori ${categoryId}`))
    .catch((err) => console.warn(`[search-index] kategori ${categoryId} yeniden indekslenemedi`, err));
}

// Bir satıcının durumu değiştiğinde (onay/askıya alma/yasaklama) tüm
// ürünlerinin `visible` alanı yeniden hesaplanmalı.
export async function reindexVendorProducts(vendorId: number) {
  const rows = await db.select({ id: products.id }).from(products).where(eq(products.vendorId, vendorId));
  await Promise.all(rows.map((r) => syncProductToIndex(r.id)));
}

// Sunucu ilk kurulduğunda ya da index sıfırdan oluşturulduğunda mevcut tüm
// ürünleri tek seferde indeksler (bkz. infra/postgres/seed script'i).
export async function reindexAllProducts() {
  const rows = await db.select({ id: products.id }).from(products);
  const liveIds = new Set(rows.map((r) => r.id));
  const docs = (await Promise.all(rows.map((r) => buildProductDocument(r.id)))).filter((d) => d !== null);
  const index = meiliClient.index(PRODUCTS_INDEX);
  if (docs.length > 0) {
    await index.addDocuments(docs);
  }
  // Postgres'te artık olmayan (ör. doğrudan SQL ile silinmiş) belgeleri
  // index'ten temizle - aksi halde "hayalet" ürünler filtreli aramalarda
  // sonsuza dek görünmeye devam eder.
  const existing = await index.getDocuments({ limit: 10000, fields: ["id"] });
  const staleIds = existing.results.map((d) => d.id as number).filter((id) => !liveIds.has(id));
  if (staleIds.length > 0) {
    await index.deleteDocuments(staleIds);
  }
  return docs.length;
}
