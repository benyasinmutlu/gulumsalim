import { attachProductBadges } from "./product-badges";
import { and, asc, desc, eq, gte, ilike, inArray, lte, lt, or, sql, type SQL } from "drizzle-orm";
import { outer } from "../../lib/sql-helpers";
import { db } from "../../db/client";
import { categories, orderItems, orders, productFavorites, productImages, productReviews, productSlugHistory, products, productVariants, vendors } from "../../db/schema/index";

// Ürün listesi sorgularında (listActiveProducts, findProductsByIds) tekrar
// eden puan/yorum sayısı hesaplaması - korelasyonlu alt sorgu, sadece
// onaylanmış (approved) değerlendirmeleri sayar. AVG() sürücü seviyesinde
// string (veya kayıt yoksa null) döner, bu yüzden mapWith yerine çağıran
// tarafta elle Number()'a çevrilir (bkz. attachRatings).
const avgRatingExpr = sql<string | null>`(SELECT AVG(rating) FROM ${productReviews} WHERE ${productReviews.productId} = ${outer(products.id)} AND ${productReviews.status} = 'approved')`;
const reviewCountExpr = sql<number>`(SELECT COUNT(*) FROM ${productReviews} WHERE ${productReviews.productId} = ${outer(products.id)} AND ${productReviews.status} = 'approved')`.mapWith(
  Number,
);

// bkz. kullanıcı isteği: "kaç müşteri favorilemiş / kaç kişi satın almış" -
// ürün listesi/kartı için toplumsal kanıt (social proof) sayaçları. Görüntülenme
// sayısı ayrı bir alt sorgu gerektirmez, doğrudan products.viewCount kolonu
// (bkz. catalog.routes.ts incrementProductViewCount) SELECT'e eklenir.
// export edilir - search-index.service.ts Meilisearch dokümanında aynı
// sayaçları (sıralama amaçlı) kullanır, sorguyu tekrar yazmasın diye.
export const favoriteCountExpr = sql<number>`(SELECT COUNT(*) FROM ${productFavorites} WHERE ${productFavorites.productId} = ${outer(products.id)})`.mapWith(
  Number,
);
// Sadece ödemesi tamamlanmış siparişler sayılır - "pending"/"failed" bir
// checkout denemesi satış sayısına dahil edilmez. DISTINCT customer_id
// kullanılır ki aynı müşterinin aynı ürünü birden fazla siparişte alması
// sayıyı yapay şekilde şişirmesin, kaç FARKLI kişinin satın aldığı ölçülsün.
export const netSalesUnitsExpr = sql<number>`(SELECT COALESCE(SUM(${orderItems.quantity}), 0)
  FROM ${orderItems} INNER JOIN ${orders} ON ${outer(orders.id)} = ${orderItems.orderId}
  WHERE ${orderItems.productId} = ${outer(products.id)} AND ${orders.paymentStatus} IN ('paid', 'refunded')
  AND ${orderItems.vendorStatus} NOT IN ('cancelled', 'refunded')
  AND NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_refunds.order_item_id = ${outer(orderItems.id)} AND order_refunds.status = 'refunded'))`.mapWith(Number);

export const purchaseCountExpr = sql<number>`(SELECT COUNT(DISTINCT ${orders.customerId}) FROM ${orderItems} INNER JOIN ${orders} ON ${outer(orders.id)} = ${orderItems.orderId} WHERE ${orderItems.productId} = ${outer(products.id)} AND ${orders.paymentStatus} = 'paid')`.mapWith(
  Number,
);

// bkz. listeleme denetimi PL-13: sepetin tahsil ettiği etkin fiyat
// (`priceOverride ?? basePrice`, bkz. cart.service.ts) ürünün tüm
// varyantları üzerinden; varyantsız üründe basePrice. Meili dokümanındaki
// minPrice/maxPrice (search-index.service.ts, price-range.ts) ile aynı kural.
// numeric -> string döner (basePrice gibi "100.00"), çevirim çağıranda değil
// web'de yapılır - liste sözleşmesindeki diğer fiyat alanlarıyla aynı.
function variantPriceAggregate(fn: "MIN" | "MAX") {
  return sql<string>`COALESCE((SELECT ${sql.raw(fn)}(COALESCE(${productVariants.priceOverride}, ${outer(products.basePrice)})) FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(products.id)}), ${outer(products.basePrice)})`;
}
export const minPriceExpr = variantPriceAggregate("MIN");
export const maxPriceExpr = variantPriceAggregate("MAX");

function attachRatings<T extends { avgRating: string | null; reviewCount: number }>(
  rows: T[],
): (Omit<T, "avgRating"> & { avgRating: number | null })[] {
  return rows.map((row) => ({ ...row, avgRating: row.avgRating !== null ? Number(row.avgRating) : null }));
}
import type { Cursor } from "../../lib/pagination";

// Idempotent değil, kasıtlı olarak "aç/kapat" - favori zaten varsa siler,
// yoksa ekler. Tek sorguda karar vermek için önce insert denenir
// (onConflictDoNothing), sonuç boşsa (satır zaten vardı) silme yapılır.
// Favorileme sonrası keşfet servisine gönderilecek davranışsal event için -
// bkz. catalog.routes.ts /favorites/toggle (önceki denetimde bu event'in
// hiç gönderilmediği, favorilemenin kişiselleştirmeyi hiç etkilemediği
// tespit edildi).
export async function findProductVendorAndCategory(productId: number) {
  const [row] = await db.select({ vendorId: products.vendorId, categoryId: products.categoryId }).from(products).where(eq(products.id, productId)).limit(1);
  return row ?? null;
}

export async function toggleFavorite(customerId: number, productId: number, keep = false): Promise<boolean> {
  const inserted = await db
    .insert(productFavorites)
    .values({ customerId, productId })
    .onConflictDoNothing({ target: [productFavorites.customerId, productFavorites.productId] })
    .returning();
  if (inserted.length > 0 || keep) return true;

  await db
    .delete(productFavorites)
    .where(and(eq(productFavorites.customerId, customerId), eq(productFavorites.productId, productId)));
  return false;
}

export async function listActiveCategories() {
  return db.select().from(categories).where(eq(categories.isActive, true)).orderBy(categories.sortOrder);
}

// gulumsalim.com'daki hesabım sayfasının favori ürünler listesinin
// karşılığı - toggle uç noktası zaten vardı, listeleme yoktu.
// vendorId verilirse (vendor/store-layout.php'deki "sevdikleriniz" vitrini
// için) sonuç sadece o mağazanın ürünleriyle sınırlanır.
export async function listFavoritesByCustomer(customerId: number, vendorId?: number) {
  const conditions = [eq(productFavorites.customerId, customerId), eq(products.status, "active"), eq(vendors.status, "active")];
  if (vendorId !== undefined) conditions.push(eq(products.vendorId, vendorId));

  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      basePrice: products.basePrice,
      packageUnits: products.packageUnits,
      minPrice: minPriceExpr,
      maxPrice: maxPriceExpr,
      compareAtPrice: products.compareAtPrice,
      createdAt: products.createdAt,
      vendorStoreName: vendors.storeName,
      vendorSlug: vendors.storeSlug,
      avgRating: avgRatingExpr,
      reviewCount: reviewCountExpr,
    })
    .from(productFavorites)
    .innerJoin(products, eq(productFavorites.productId, products.id))
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(and(...conditions))
    .orderBy(desc(productFavorites.createdAt));

  return attachPrimaryImages(attachRatings(rows));
}

export async function findCategoryBySlug(slug: string) {
  const [row] = await db.select().from(categories).where(eq(categories.slug, slug)).limit(1);
  return row ?? null;
}

// bkz. kullanıcı isteği (2026-08-02): admin panelinden kurulan "Kategori
// Vitrini" anasayfa bölümü - "Tümünü Gör" linkinin doğru kategori adresine
// gidebilmesi için resolveOneSection'ın categoryId'den slug'a ihtiyacı var.
export async function findCategoryById(id: number) {
  const [row] = await db.select().from(categories).where(eq(categories.id, id)).limit(1);
  return row ?? null;
}

// bkz. kullanıcı isteği: "kategorilerde belli bir sistem olmalı" - kategori
// şeması 2 seviyeli tasarlandığı (üst kategori + alt kategoriler, bkz.
// categories.parentId) için tek sorgu yeterli, daha derin nesting şu an
// yok/gerekmiyor. Bir üst kategori (ör. "Giyim") ziyaret edildiğinde
// SADECE kendi id'siyle filtrelemek 0 ürün gösterirdi (ürünler alt
// kategorilere atanıyor) - bu fonksiyon kendi id'si + doğrudan
// çocuklarının id'lerini döner, çağıran taraf bunu categoryIds olarak kullanır.
export async function getCategoryIdWithDescendants(categoryId: number): Promise<number[]> {
  const children = await db.select({ id: categories.id }).from(categories).where(eq(categories.parentId, categoryId));
  return [categoryId, ...children.map((c) => c.id)];
}

export async function findActiveProductIdBySlug(slug: string) {
  const [row] = await db
    .select({ id: products.id })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(and(eq(products.slug, slug), eq(products.status, "active"), eq(vendors.status, "active")))
    .limit(1);
  return row ?? null;
}

interface ListProductsParams {
  categoryIds?: number[];
  vendorId?: number | number[];
  minPrice?: number;
  maxPrice?: number;
  search?: string;
  saleOnly?: boolean;
  minDiscountPercent?: number;
  secondHand?: boolean;
  // bkz. denetim raporu madde 11: "Ürün Durumu, Satıcı tipi, Ücretsiz kargo".
  condition?: "new_with_tags" | "new_without_tags" | "very_good" | "good" | "used";
  freeShipping?: boolean;
  vendorType?: "individual" | "business";
  // Yalnız satıcının kendi mağaza önizlemesi (bkz. public-vendors.routes.ts):
  // onay bekleyen/askıdaki mağazanın aktif ürünleri de listelenir.
  includeInactiveVendor?: boolean;
  cursor?: Cursor | null;
  limit: number;
}

// Satıcı durumu her sorguda canlı kontrol edilir (JOIN + WHERE) - askıya
// alınan/yasaklanan bir satıcının ürünleri ayrı bir senkronizasyon işine
// gerek kalmadan anında görünmez olur.
// bkz. kullanıcı isteği: "/sana-ozel sayfasında ... altında en çok bakılan
// ürünler kategoriler ... listele, diğer bölümler için de algoritma
// oluştur" - kişiselleştirilmiş (Go discover servisi) akışın altında,
// SQL'den doğrudan hesaplanan basit ama gerçek algoritmik sıralar.
export async function findMostViewedProductIds(limit: number): Promise<number[]> {
  const rows = await db
    .select({ id: products.id })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(and(eq(products.status, "active"), eq(vendors.status, "active")))
    .orderBy(desc(products.viewCount), desc(products.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

export async function findTopViewedCategories(limit: number) {
  const rows = await db
    .select({
      id: categories.id,
      name: categories.name,
      slug: categories.slug,
      image: categories.image,
      totalViews: sql<number>`SUM(${products.viewCount})`,
    })
    .from(categories)
    .innerJoin(products, eq(products.categoryId, categories.id))
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(and(eq(products.status, "active"), eq(vendors.status, "active"), eq(categories.isActive, true)))
    .groupBy(categories.id, categories.name, categories.slug, categories.image)
    .having(sql`SUM(${products.viewCount}) > 0`)
    .orderBy(desc(sql`SUM(${products.viewCount})`))
    .limit(limit);
  return rows;
}

function browseConditions(params: ListProductsParams) {
  const conditions: SQL[] = [eq(products.status, "active")];
  if (!params.includeInactiveVendor) conditions.push(eq(vendors.status, "active"));
  if (params.categoryIds?.length) conditions.push(inArray(products.categoryId, params.categoryIds));
  if (params.vendorId !== undefined) conditions.push(Array.isArray(params.vendorId) ? inArray(products.vendorId, params.vendorId) : eq(products.vendorId, params.vendorId));
  // bkz. listeleme denetimi PL-13: kartta gösterilen etkin en düşük fiyata göre.
  if (params.minPrice !== undefined) conditions.push(gte(minPriceExpr, String(params.minPrice)));
  if (params.maxPrice !== undefined) conditions.push(lte(minPriceExpr, String(params.maxPrice)));
  // Bu sade gözatma yolu kasıtlı olarak ILIKE kullanır - tam metin arama/facet
  // filtreleri istendiğinde catalog.service.ts isteği Meilisearch'e yönlendirir
  // (bkz. needsSearchIndex/catalog.search.ts), bu fonksiyona hiç uğramaz.
  if (params.search) conditions.push(ilike(products.name, `%${params.search}%`));
  // bkz. listeleme denetimi PL-5: eski fiyat güncel fiyatın altına düştüyse
  // (ör. feed kampanyası bitti) ürün "İndirimli Ürünler"de kalmasın - Meili
  // dokümanındaki onSale (search-index.service.ts) ile aynı kural.
  // PL-13: indirim, varyantların en düşük etkin fiyatına göre ("%x'e varan").
  if (params.saleOnly) conditions.push(sql`${products.compareAtPrice} > ${minPriceExpr}`);
  // bkz. kullanıcı isteği (2026-08-02): "İndirim Oranlarına Göre Keşfet" -
  // gerçek indirim yüzdesi doğrudan basePrice/compareAtPrice'tan hesaplanır
  // (sahte/şişirilmiş bir "indirim yüzdesi" alanı DB'de tutulmuyor - tek
  // doğruluk kaynağı gerçek fiyat farkı).
  if (params.minDiscountPercent !== undefined) {
    conditions.push(
      sql`${products.compareAtPrice} > ${minPriceExpr} AND (${products.compareAtPrice} - ${minPriceExpr}) / ${products.compareAtPrice} >= ${params.minDiscountPercent / 100}`,
    );
  }
  if (params.secondHand) conditions.push(eq(products.isSecondHand, true));
  if (params.condition) conditions.push(eq(products.condition, params.condition));
  if (params.freeShipping) conditions.push(eq(products.freeShipping, true));
  if (params.vendorType) conditions.push(eq(vendors.vendorType, params.vendorType));
  return conditions;
}

export async function countActiveProducts(params: ListProductsParams) {
  const [row] = await db.select({ total: sql<number>`count(*)`.mapWith(Number) })
    .from(products).innerJoin(vendors, eq(products.vendorId, vendors.id)).where(and(...browseConditions(params)));
  return row?.total ?? 0;
}

export async function listActiveProducts(params: ListProductsParams) {
  const publicationDate = sql<Date>`coalesce(nullif(${products.firstPublishedAt}, 'epoch'::timestamptz), ${products.createdAt})`.mapWith(products.createdAt);
  const conditions = browseConditions(params);
  if (params.cursor) {
    const cursorDate = new Date(params.cursor.createdAt);
    const cursorCondition = or(
      lt(publicationDate, cursorDate),
      and(eq(publicationDate, cursorDate), lt(products.id, params.cursor.id)),
    );
    if (cursorCondition) conditions.push(cursorCondition);
  }

  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      basePrice: products.basePrice,
      packageUnits: products.packageUnits,
      minPrice: minPriceExpr,
      maxPrice: maxPriceExpr,
      compareAtPrice: products.compareAtPrice,
      createdAt: publicationDate,
      vendorStoreName: vendors.storeName,
      vendorSlug: vendors.storeSlug,
      categorySlug: categories.slug,
      avgRating: avgRatingExpr,
      reviewCount: reviewCountExpr,
      viewCount: products.viewCount,
      favoriteCount: favoriteCountExpr,
      purchaseCount: purchaseCountExpr,
      isSecondHand: products.isSecondHand,
      // bkz. kullanıcı isteği (2026-08-02): "bireysel satıcıların ürünleri
      // ... listelerken belli olsun" - ürün kartında "Bireysel Satıcı"
      // rozeti göstermek için (bkz. product-card.tsx).
      vendorIsIndividual: eq(vendors.vendorType, "individual"),
    })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .innerJoin(categories, eq(products.categoryId, categories.id))
    .where(and(...conditions))
    .orderBy(desc(publicationDate), desc(products.id))
    // Bir fazla satır çekilir: sıradaki sayfa var mı yok mu, ekstra bir
    // COUNT sorgusu atmadan bu şekilde anlaşılır.
    .limit(params.limit + 1);

  return attachPrimaryImages(attachRatings(rows));
}

// Liste sorgularında görsel, ayrı bir toplu sorguyla eklenir (findProductBySlug'ın
// tekil ürün için yaptığı ikinci sorguyla aynı desen) - JOIN ile "ürün başına
// tek görsel" almak subquery/lateral gerektirirdi, bu daha basit ve okunması kolay.
// `imageUrls`: ürün kartında detaya girmeden ok tuşlarıyla resim değiştirme
// özelliği için (bkz. kullanıcı isteği) - kart başına en fazla
// MAX_CARD_IMAGES görsel taşınır, listeleme yükünü şişirmemek için.
const MAX_CARD_IMAGES = 6;

export async function attachPrimaryImages<T extends { id: number }>(
  rows: T[], includeBadges = true,
) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const images = await db
    .select({ productId: productImages.productId, url: productImages.url, isPrimary: productImages.isPrimary })
    .from(productImages)
    .where(inArray(productImages.productId, ids))
    .orderBy(desc(productImages.isPrimary), asc(productImages.sortOrder));
  const primaryByProductId = new Map<number, string>();
  const allByProductId = new Map<number, string[]>();
  for (const img of images) {
    if (img.isPrimary && !primaryByProductId.has(img.productId)) primaryByProductId.set(img.productId, img.url);
    const list = allByProductId.get(img.productId) ?? [];
    if (list.length < MAX_CARD_IMAGES) list.push(img.url);
    allByProductId.set(img.productId, list);
  }
  const withImages = rows.map((row) => ({
    ...row,
    primaryImageUrl: primaryByProductId.get(row.id) ?? allByProductId.get(row.id)?.[0] ?? null,
    imageUrls: allByProductId.get(row.id) ?? [],
  }));
  return includeBadges ? attachProductBadges(withImages) : withImages;
}

// Go keşfet servisinden dönen ürün ID'lerini ürün kartı verisine çevirir.
// Sıralama çağıran tarafından (bkz. discovery.service.ts) skor sırasına
// göre yeniden kurulur - IN (...) sorgusu sıra garantisi vermez.
// NOT: `ids` sırası anlamlıdır (çağıran taraf best-seller/yeni gelen/
// kişiselleştirilmiş sıralamasını burada belirler - bkz.
// homepage-sections.service.ts). Düz "WHERE id IN (...)" Postgres'te GİRİŞ
// SIRASINI KORUMAZ (genelde fiziksel/PK sırasına döner) - bu yüzden
// array_position ile açıkça o sıraya göre ORDER BY yapılıyor.
export async function findProductsByIds(ids: number[]) {
  if (ids.length === 0) return [];
  const orderArray = sql.raw(`ARRAY[${ids.map((id) => Number(id)).join(",")}]::bigint[]`);
  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      basePrice: products.basePrice,
      packageUnits: products.packageUnits,
      minPrice: minPriceExpr,
      maxPrice: maxPriceExpr,
      compareAtPrice: products.compareAtPrice,
      createdAt: products.createdAt,
      vendorStoreName: vendors.storeName,
      vendorSlug: vendors.storeSlug,
      categorySlug: categories.slug,
      avgRating: avgRatingExpr,
      reviewCount: reviewCountExpr,
      viewCount: products.viewCount,
      favoriteCount: favoriteCountExpr,
      purchaseCount: purchaseCountExpr,
      isSecondHand: products.isSecondHand,
      vendorIsIndividual: eq(vendors.vendorType, "individual"),
    })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .innerJoin(categories, eq(products.categoryId, categories.id))
    .where(and(inArray(products.id, ids), eq(products.status, "active"), eq(vendors.status, "active")))
    .orderBy(sql`array_position(${orderArray}, ${products.id})`);

  return attachPrimaryImages(attachRatings(rows));
}

// Meilisearch sonuçları (bkz. catalog.search.ts) bu sayaçları indekste
// TUTMAZ - sık değişen bir değeri arama indeksinde taşımak onu hızla
// bayatlatır. Bunun yerine catalog.service.ts, arama sonucundaki ürün
// ID'leriyle bu fonksiyonu çağırıp sayaçları sonradan (Postgres'ten canlı)
// ekler - Postgres yolunun (listActiveProducts/findProductsByIds) ürettiği
// şekille birebir aynı sözleşme korunur.
export async function fetchSocialProofByIds(
  ids: number[],
): Promise<Map<number, { viewCount: number; favoriteCount: number; purchaseCount: number }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: products.id,
      viewCount: products.viewCount,
      favoriteCount: favoriteCountExpr,
      purchaseCount: purchaseCountExpr,
    })
    .from(products)
    .where(inArray(products.id, ids));
  return new Map(rows.map((r) => [r.id, { viewCount: r.viewCount, favoriteCount: r.favoriteCount, purchaseCount: r.purchaseCount }]));
}

export async function findProductBySlug(slug: string) {
  const [product] = await db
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
      vendorId: products.vendorId,
      vendorStoreName: vendors.storeName,
      vendorSlug: vendors.storeSlug,
      videoUrl: products.videoUrl,
      videoAiGenerated: products.videoAiGenerated,
      freeShipping: products.freeShipping,
      stock: products.stock,
      sizeChart: products.sizeChart,
      isSecondHand: products.isSecondHand,
      condition: products.condition,
      hasDefect: products.hasDefect,
      defectDescription: products.defectDescription,
    })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(and(eq(products.slug, slug), eq(products.status, "active"), eq(vendors.status, "active")))
    .limit(1);
  if (!product) return null;

  const images = await db
    .select({ url: productImages.url, isPrimary: productImages.isPrimary, sortOrder: productImages.sortOrder, isDefectPhoto: productImages.isDefectPhoto, variantColor: productImages.marketplaceVariantColor })
    .from(productImages)
    .where(eq(productImages.productId, product.id))
    // bkz. listeleme denetimi PL-22: "Vitrin Görseli Yap" yalnız kartları
    // etkiliyordu; detay galerisi, og:image ve JSON-LD images[0] kullanır.
    // Vitrin görseli başa, kusur fotoğrafları sona alınır.
    .orderBy(asc(productImages.isDefectPhoto), desc(productImages.isPrimary), asc(productImages.sortOrder));

  const variants = await db
    .select({
      id: productVariants.id,
      sku: productVariants.sku,
      size: productVariants.size,
      color: productVariants.color,
      priceOverride: productVariants.priceOverride,
      stock: productVariants.stock,
    })
    .from(productVariants)
    .where(eq(productVariants.productId, product.id))
    .orderBy(productVariants.id);

  return { ...product, images, variants };
}

// bkz. denetim raporu: "301 yönlendirmeleri" - satıcı ürün adresini
// değiştirdiğinde eski bağlantı 404 vermesin, aktif ürünün GÜNCEL kategori/
// slug'ına yönlendirilebilsin.
export async function findRedirectForOldProductSlug(oldSlug: string): Promise<{ slug: string; categorySlug: string | null } | null> {
  const [row] = await db
    .select({
      slug: products.slug,
      categorySlug: categories.slug,
      categoryActive: categories.isActive,
      status: products.status,
      vendorStatus: vendors.status,
    })
    .from(productSlugHistory)
    .innerJoin(products, eq(productSlugHistory.productId, products.id))
    .innerJoin(categories, eq(products.categoryId, categories.id))
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(eq(productSlugHistory.oldSlug, oldSlug))
    .orderBy(desc(productSlugHistory.createdAt))
    .limit(1);
  if (!row || row.status !== "active" || row.vendorStatus !== "active") return null;
  // bkz. listeleme denetimi PL-4: web'in kanonik adres kuralıyla aynı - pasif
  // kategorideki ürünün kanonik adresi /urun/{slug}; aksi halde yönlendirme
  // önce 404 veren (artık 308 veren) eski kategori adresine gidiyordu.
  return { slug: row.slug, categorySlug: row.categoryActive ? row.categorySlug : null };
}

// gulumsalim.com'daki products.views sayacının karşılığı - admin
// dashboard'daki "En Çok Görüntülenen Ürünler" için.
export async function incrementProductViewCount(productId: number) {
  await db.update(products).set({ viewCount: sql`${products.viewCount} + 1` }).where(eq(products.id, productId));
}

// bkz. kullanıcı isteği: "websitesindeki ürünleri mağazaları gösterceksin
// orada" (sonra: "mağazaları ve kategorileri gösterme" - sadece ürün adları
// kalsın) - arama kutusundaki yazılıp-silinen efekt (bkz.
// components/search-box.tsx) için sitedeki gerçek, popüler ürün adları.
export async function getSearchHighlights() {
  // bkz. listeleme denetimi PL-21: askıya alınmış/kapanmış mağazaların ürün
  // adları da arama kutusu efektinde görünüyordu - satıcı durumu da aranır.
  const productRows = await db
    .select({ name: products.name })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(and(eq(products.status, "active"), eq(vendors.status, "active")))
    .orderBy(desc(products.viewCount))
    .limit(8);
  return { products: productRows.map((r) => r.name) };
}
