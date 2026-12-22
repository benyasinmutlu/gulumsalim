import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import {
  channelListings,
  orderItems,
  productFavorites,
  productImages,
  productSlugHistory,
  products,
  productVariants,
  vendorFeedItems,
} from "../../db/schema/index";
import { outer } from "../../lib/sql-helpers";
import { deleteProductSafely } from "../catalog/product-deletion.repository";
import { adminTakedownSql } from "../catalog/product-moderation.repository";
import { pgErrorInfo, productImageCap, variantIdentityKey } from "./vendor-products.rules";
import { reReviewStatus, type ProductStatus, type VendorType } from "./vendor-products.review";

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type LockedProduct = typeof products.$inferSelect;

// bkz. vendor-products.review.ts: bireysel satıcının görsel/video değişikliği
// onaylanmış ürünü yeniden incelemeye düşürür. Ürün satırı kilitliyken
// (FOR UPDATE) çağrılır; durum değişikliği medya değişikliğiyle aynı
// transaction'da yazılır. Yeni durumu (ya da null) döndürür.
async function applyMediaReReview(tx: DbTx, productId: number, currentStatus: ProductStatus, vendorType: VendorType | undefined) {
  const status = reReviewStatus({ vendorType, currentStatus, reasons: ["images"] });
  if (!status) return null;
  await tx.update(products).set({ status, updatedAt: new Date() }).where(eq(products.id, productId));
  return status;
}

// bkz. kullanıcı isteği: "satıcı panelinde ... ürünlerine kaç kişi baktı
// ... favorideyse de göster" - viewCount zaten products tablosunda vardı
// (products.viewCount, bkz. catalog.repository.ts incrementProductViewCount)
// ama satıcı panelinde hiç gösterilmiyordu; favoriteCount burada eklendi.
// Sepet sayısı (cartCount) Redis'te tutulduğu için burada değil, route
// katmanında ayrıca eklenir (bkz. vendor-products.routes.ts).
// Satıcı panelindeki ürün satırı. bkz. satıcı paneli denetimi I4: önceki liste
// ucu her ürün için ~7 bağlı alt sorguyla TÜM ürünleri döndürüyordu; düzenleme
// sayfası tek ürünü bulmak için bütün listeyi indiriyordu. Aynı sütun kümesi
// artık sayfalı liste, tek ürün (GET /vendor/products/:id) ve eski (sayfasız)
// liste tarafından paylaşılır. Postgres, ORDER BY + LIMIT varken pahalı
// alt sorguları yalnız sayfaya giren satırlar için hesaplar.
// Varyantı olan üründe stok = varyant toplamı, varyantsız üründe products.stock
// (varyant yoksa SUM NULL döner ve COALESCE ürün stoğuna düşer).
const totalStockSql = sql<number>`COALESCE((SELECT SUM(${productVariants.stock}) FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(products.id)}), ${outer(products.stock)})`;
const hasVariantsSql = sql<boolean>`EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(products.id)})`;
const primaryImageSql = sql<string | null>`(SELECT ${productImages.url} FROM ${productImages} WHERE ${productImages.productId} = ${outer(products.id)} AND ${productImages.isDefectPhoto} = false ORDER BY ${productImages.isPrimary} DESC, ${productImages.sortOrder} ASC, ${productImages.id} ASC LIMIT 1)`;

function vendorProductColumns() {
  return {
    id: products.id,
    vendorId: products.vendorId,
    categoryId: products.categoryId,
    name: products.name,
    slug: products.slug,
    description: products.description,
    attributes: products.attributes,
    brand: products.brand,
    trendyolModelCode: products.trendyolModelCode,
    basePrice: products.basePrice,
    compareAtPrice: products.compareAtPrice,
    videoUrl: products.videoUrl,
    videoAiGenerated: products.videoAiGenerated,
    freeShipping: products.freeShipping,
    isSecondHand: products.isSecondHand,
    condition: products.condition,
    hasDefect: products.hasDefect,
    defectDescription: products.defectDescription,
    defectPhotoUrl: sql<string | null>`(SELECT ${productImages.url} FROM ${productImages} WHERE ${productImages.productId} = ${outer(products.id)} AND ${productImages.isDefectPhoto} = true ORDER BY ${productImages.id} LIMIT 1)`,
    status: products.status,
    rejectionReason: products.rejectionReason,
    packageUnits: products.packageUnits,
    // bkz. satıcı paneli denetimi I7: "Paket başına parça" kilidi bu alana
    // bakıyor ama liste hiç döndürmüyordu (alan hep undefined -> hep kilitli).
    firstPublishedAt: products.firstPublishedAt,
    sizeChart: products.sizeChart,
    viewCount: products.viewCount,
    createdAt: products.createdAt,
    updatedAt: products.updatedAt,
    favoriteCount: sql<number>`(SELECT COUNT(*) FROM ${productFavorites} WHERE ${productFavorites.productId} = ${outer(products.id)})`.mapWith(Number),
    totalStock: totalStockSql.mapWith(Number),
    hasVariants: hasVariantsSql,
    primaryImageUrl: primaryImageSql,
    underAdminTakedown: sql<boolean>`(CASE WHEN ${outer(products.status)} IN ('inactive', 'rejected') THEN ${adminTakedownSql(outer(products.id))} ELSE false END)`,
    weightGrams: products.weightGrams,
    widthCm: products.widthCm,
    heightCm: products.heightCm,
    lengthCm: products.lengthCm,
  };
}

// bkz. satıcı paneli denetimi I4: tek ürünün panel görünümü (düzenleme sayfası).
export async function getVendorProductDetail(vendorId: number, productId: number) {
  const [row] = await db
    .select(vendorProductColumns())
    .from(products)
    .where(and(eq(products.id, productId), eq(products.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

export const VENDOR_PRODUCT_STATUSES = ["draft", "pending", "active", "inactive", "rejected"] as const;
export type VendorProductStatusFilter = (typeof VENDOR_PRODUCT_STATUSES)[number];
// Panel ve gösterge panelindeki "Azalan stok" tanımı: yayındaki, 5 ve altı stok.
export const LOW_STOCK_THRESHOLD = 5;

export interface VendorProductPageQuery {
  search?: string;
  status?: VendorProductStatusFilter;
  stock?: "in_stock" | "low" | "out_of_stock";
  sort: "newest" | "oldest" | "updated" | "price_asc" | "price_desc" | "stock_asc" | "stock_desc" | "name";
  page: number;
  pageSize: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

// Arama Türkçe harflerden bağımsız ve veritabanı yerel ayarından (C/UTF-8)
// bağımsız çalışsın: iki taraf da aynı ASCII katlamasından geçer ("Şal" ~ "sal").
const TURKISH_FROM = "ÇĞİIÖŞÜçğıöşü";
const TURKISH_TO = "cgiiosucgiosu";
export function foldSearchText(value: string): string {
  let folded = "";
  for (const char of value) {
    const index = TURKISH_FROM.indexOf(char);
    folded += index >= 0 ? TURKISH_TO[index] : char;
  }
  return folded.toLowerCase();
}
function foldedColumn(column: SQL | typeof products.name) {
  return sql`lower(translate(coalesce(${column}, ''), ${TURKISH_FROM}, ${TURKISH_TO}))`;
}

function vendorProductFilter(vendorId: number, query: Pick<VendorProductPageQuery, "search" | "stock">): SQL[] {
  const conditions: SQL[] = [eq(products.vendorId, vendorId)];
  const search = query.search?.trim();
  if (search) {
    const pattern = `%${escapeLike(foldSearchText(search))}%`;
    const numericId = /^\d{1,15}$/.test(search) ? Number(search) : null;
    const textMatch = sql`(${foldedColumn(products.name)} LIKE ${pattern} OR ${foldedColumn(sql`${products.brand}`)} LIKE ${pattern} OR ${foldedColumn(sql`${products.trendyolModelCode}`)} LIKE ${pattern})`;
    conditions.push(numericId !== null ? sql`(${textMatch} OR ${products.id} = ${numericId})` : textMatch);
  }
  if (query.stock === "out_of_stock") conditions.push(sql`${totalStockSql} = 0`);
  if (query.stock === "in_stock") conditions.push(sql`${totalStockSql} > 0`);
  if (query.stock === "low") conditions.push(sql`${products.status} = 'active' AND ${totalStockSql} <= ${LOW_STOCK_THRESHOLD}`);
  return conditions;
}

function vendorProductOrder(sort: VendorProductPageQuery["sort"]): SQL[] {
  switch (sort) {
    case "oldest":
      return [asc(products.createdAt), asc(products.id)];
    case "updated":
      return [desc(products.updatedAt), desc(products.id)];
    case "price_asc":
      return [asc(products.basePrice), desc(products.id)];
    case "price_desc":
      return [desc(products.basePrice), desc(products.id)];
    case "stock_asc":
      return [sql`${totalStockSql} ASC`, desc(products.id)];
    case "stock_desc":
      return [sql`${totalStockSql} DESC`, desc(products.id)];
    case "name":
      return [asc(products.name), asc(products.id)];
    default:
      return [desc(products.createdAt), desc(products.id)];
  }
}

// bkz. satıcı paneli denetimi I4: sayfalı, aranabilir, duruma göre süzülebilir
// ürün listesi. `counts` durum sekmeleri için (arama/stok süzgeci uygulanmış,
// durum süzgeci uygulanmamış) - gösterge panelindeki taslak sayısı da buradan.
export async function listVendorProductsPage(vendorId: number, query: VendorProductPageQuery) {
  const base = vendorProductFilter(vendorId, query);
  const where = and(...base, ...(query.status ? [eq(products.status, query.status)] : []));
  const [items, countRows] = await Promise.all([
    db
      .select(vendorProductColumns())
      .from(products)
      .where(where)
      .orderBy(...vendorProductOrder(query.sort))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize),
    db
      .select({ status: products.status, count: sql<number>`count(*)`.mapWith(Number) })
      .from(products)
      .where(and(...base))
      .groupBy(products.status),
  ]);
  const counts = Object.fromEntries(VENDOR_PRODUCT_STATUSES.map((status) => [status, 0])) as Record<VendorProductStatusFilter, number>;
  for (const row of countRows) counts[row.status as VendorProductStatusFilter] = row.count;
  const all = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const total = query.status ? counts[query.status] : all;
  return { items, total, page: query.page, pageSize: query.pageSize, counts: { ...counts, all } };
}

// bkz. satıcı paneli denetimi I4: kanal eşleme ve koleksiyon ekranlarındaki
// açılır listeler için hafif ürün listesi (alt sorgu yalnız varyant var mı).
export async function listVendorProductPicker(vendorId: number, options: { search?: string; limit: number; ids?: number[] }) {
  const conditions = vendorProductFilter(vendorId, { search: options.search });
  if (options.ids?.length) conditions.push(inArray(products.id, options.ids));
  return db
    .select({
      id: products.id,
      name: products.name,
      status: products.status,
      hasVariants: hasVariantsSql,
      primaryImageUrl: primaryImageSql,
    })
    .from(products)
    .where(and(...conditions))
    .orderBy(desc(products.createdAt), desc(products.id))
    .limit(options.limit);
}

// Eski (sayfasız) liste: yalnız sayfa parametresi göndermeyen, dağıtımdan önce
// açılmış eski panel sekmeleri için korunur. Panel artık sayfalı uçları kullanır.
export async function listVendorProducts(vendorId: number) {
  return db
    .select(vendorProductColumns())
    .from(products)
    .where(eq(products.vendorId, vendorId))
    .orderBy(desc(products.createdAt));
}

export async function findVendorProduct(vendorId: number, productId: number) {
  const [row] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

export async function findProductBySlugAnyVendor(slug: string) {
  const [row] = await db.select({ id: products.id }).from(products).where(eq(products.slug, slug)).limit(1);
  return row ?? null;
}

// Bir satıcının (dolu) ürün parmak izlerini set olarak döndürür - toplu/tekli
// girişte kopya tespiti için O(1) kontrol sağlar (satır başına DB sorgusu yok).
export async function findVendorProductFingerprints(vendorId: number): Promise<Set<string>> {
  const rows = await db
    .select({ fingerprint: products.fingerprint })
    .from(products)
    .where(and(eq(products.vendorId, vendorId), isNotNull(products.fingerprint)));
  return new Set(rows.map((r) => r.fingerprint).filter((f): f is string => !!f));
}

type ProductSizeChartInput = Record<string, { bust?: number; waist?: number; hip?: number }>;

interface ProductWriteInput {
  categoryId?: number;
  name?: string;
  slug?: string;
  description?: string;
  attributes?: Record<string, string>;
  brand?: string;
  basePrice?: string;
  // null = eski (üstü çizili) fiyatı kaldır (bkz. listeleme denetimi PL-5).
  compareAtPrice?: string | null;
  status?: "draft" | "pending" | "active" | "inactive";
  freeShipping?: boolean;
  isSecondHand?: boolean;
  condition?: "new_with_tags" | "new_without_tags" | "very_good" | "good" | "used";
  hasDefect?: boolean;
  defectDescription?: string;
  videoUrl?: string | null;
  videoAiGenerated?: boolean;
  stock?: number;
  // null = beden tablosunu kaldır (bkz. satıcı paneli denetimi M8).
  sizeChart?: ProductSizeChartInput | null;
  packageUnits?: number;
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10) - bkz. catalog.ts yorumu.
  // null = alanı temizle (bkz. satıcı paneli denetimi M8).
  weightGrams?: number | null;
  widthCm?: string | null;
  heightCm?: string | null;
  lengthCm?: string | null;
}

interface ProductCreateInput {
  categoryId: number;
  name: string;
  slug: string;
  description?: string;
  attributes?: Record<string, string>;
  brand?: string;
  basePrice: string;
  compareAtPrice?: string;
  isSecondHand?: boolean;
  condition?: "new_with_tags" | "new_without_tags" | "very_good" | "good" | "used";
  hasDefect?: boolean;
  defectDescription?: string;
  // bkz. olay: 2026-08-02 - bireysel satıcı ürünleri "pending" olarak
  // oluşturulur (bkz. vendor-products.routes.ts POST), kurumsal satıcılarda
  // belirtilmezse şema varsayılanı "draft" kalır.
  status?: "draft" | "pending";
  stock?: number;
  sizeChart?: ProductSizeChartInput;
  packageUnits?: number;
  // Ürün-zeka yakın-kopya parmak izi (product-intelligence/dedupe). Kopya
  // tespiti için insert'te saklanır; opsiyonel (eski akışlar boş bırakabilir).
  fingerprint?: string;
  trendyolModelCode?: string;
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10) - bkz. catalog.ts yorumu.
  weightGrams?: number;
  widthCm?: string;
  heightCm?: string;
  lengthCm?: string;
}

export async function insertVendorProduct(vendorId: number, data: ProductCreateInput) {
  const [row] = await db
    .insert(products)
    .values({ ...data, vendorId })
    .returning();
  if (!row) throw new Error("Ürün oluşturulamadı");
  return row;
}

// bkz. denetim raporu: "301 yönlendirmeleri" - eski slug'ı, yeni slug'a
// yazılmadan hemen ÖNCE (route katmanında) kaydeder ki eski bağlantı
// /products/by-old-slug ile çözülebilsin (bkz. catalog.repository.ts
// findRedirectForOldProductSlug).
export async function recordProductSlugChange(productId: number, oldSlug: string): Promise<void> {
  await db.insert(productSlugHistory).values({ productId, oldSlug });
}

export async function updateVendorProduct(vendorId: number, productId: number, data: ProductWriteInput) {
  const [row] = await db
    .update(products)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(products.id, productId), eq(products.vendorId, vendorId)))
    .returning();
  return row ?? null;
}

// bkz. vendor-products.review.ts: bireysel satıcı düzenlemesi. Ürün satırı
// kilitlenir, yeniden inceleme kararı KİLİTLİ (güncel) satıra göre verilir ve
// değişiklikle aynı UPDATE'te yazılır - karar ile yazma arasında admin onayı
// ya da başka bir düzenleme araya giremez. `decide` null dönerse durum,
// istekteki (data.status) ya da mevcut değer olarak kalır.
export async function updateVendorProductWithReview(
  vendorId: number,
  productId: number,
  data: ProductWriteInput,
  decide: (locked: LockedProduct) => "pending" | "draft" | null,
) {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.vendorId, vendorId)))
      .for("update");
    if (!locked) return null;
    const reReviewStatus = decide(locked);
    const [row] = await tx
      .update(products)
      .set({ ...data, ...(reReviewStatus ? { status: reReviewStatus } : {}), updatedAt: new Date() })
      .where(eq(products.id, productId))
      .returning();
    return row ? { product: row, reReviewStatus } : null;
  });
}

// bkz. olay: 2026-08-02 "ürün sil diyorum silmiyor" - önceki halde bu sadece
// düz bir DELETE'ti; product_images/product_variants/product_reviews/
// product_questions/product_favorites/collection_products/
// homepage_collection_products tablolarının HİÇBİRİ cascade değildi (bkz.
// db/schema), yani en az bir görseli olan (yani HER GERÇEK ürün) bir foreign
// key ihlaliyle sessizce başarısız oluyordu - route'ta try/catch olmadığı
// için 500 dönüyordu, satıcı panelindeki removeProduct() de hatayı
// yakalamadığı için kullanıcıya hiçbir şey göstermiyordu (bkz.
// products-table.tsx). Şimdi: ürünün gerçek sipariş geçmişi (order_items)
// varsa silme engellenir (finansal/sipariş kaydı bozulmasın, satıcı bunun
// yerine pasife alabilir) - yoksa bağımlı satırlar bir transaction içinde
// temizlenip ürün silinir, silinen görsellerin URL'leri döner ki route S3/
// yerel depodaki dosyaları da best-effort temizleyebilsin (bkz. tekil görsel
// silme route'undaki aynı desen).
export async function deleteVendorProduct(
  vendorId: number,
  productId: number,
): Promise<{ deleted: boolean; blockedByOrders?: boolean; blockedByFeed?: boolean; imageUrls?: string[] }> {
  const result = await deleteProductSafely(productId, vendorId);
  if (result.status === "blocked_by_orders") return { deleted: false, blockedByOrders: true };
  if (result.status === "blocked_by_feed") return { deleted: false, blockedByFeed: true };
  if (result.status !== "deleted") return { deleted: false };
  return { deleted: true, imageUrls: result.mediaUrls };
}

export async function listProductImages(productId: number) {
  const rows = await db.select().from(productImages).where(eq(productImages.productId, productId)).orderBy(productImages.sortOrder, productImages.id);
  return rows.map(({ marketplaceVariantColor, ...image }) => ({ ...image, variantColor: marketplaceVariantColor }));
}

export async function reorderVendorProductImages(vendorId: number, productId: number, imageIds: number[]) {
  return db.transaction(async (tx) => {
    const [owned] = await tx.select({ id: products.id }).from(products)
      .where(and(eq(products.id, productId), eq(products.vendorId, vendorId))).for("update");
    if (!owned) return "not_found" as const;

    const gallery = await tx.select({ id: productImages.id }).from(productImages)
      .where(and(eq(productImages.productId, productId), eq(productImages.isDefectPhoto, false)))
      .orderBy(productImages.id).for("update");
    const currentIds = new Set(gallery.map((image) => image.id));
    if (imageIds.length !== currentIds.size || new Set(imageIds).size !== imageIds.length ||
        imageIds.some((id) => !currentIds.has(id))) {
      return "changed" as const;
    }

    const order = sql.join(imageIds.map((id, index) => sql`when ${id} then ${index}::integer`), sql` `);
    await tx.update(productImages)
      .set({ sortOrder: sql`case ${productImages.id} ${order} else ${productImages.sortOrder} end` })
      .where(and(eq(productImages.productId, productId), eq(productImages.isDefectPhoto, false)));
    return "ok" as const;
  });
}

export async function insertProductImage(
  productId: number,
  url: string,
  isPrimary: boolean,
  sortOrder: number,
  isDefectPhoto = false,
) {
  const [row] = await db.insert(productImages).values({ productId, url, isPrimary, sortOrder, isDefectPhoto }).returning();
  if (!row) throw new Error("Görsel kaydedilemedi");
  return row;
}

// Sınırlar vendor-products.rules.ts'de (galeri 8, kusur fotoğrafı 3 - ayrı ayrı).
export { MAX_DEFECT_PHOTOS, MAX_PRODUCT_IMAGES, productImageCap } from "./vendor-products.rules";

// bkz. listeleme denetimi PL-26: görsel sayısı sınırı ürün satırı kilidi
// altında sayılır ve eklenir. Eskiden sayım dosya kaydedildikten sonra,
// kilitsiz yapılıyordu; eşzamanlı yüklemeler ikisi de "7 görsel var" görüp
// sınırı aşabiliyordu. Aynı ürüne gelen yüklemeler bu transaction'da sıraya
// girer. Sınır doluysa null döner (çağıran kaydettiği dosyayı siler).
// bkz. vendor-products.review.ts: vendorType verilirse bireysel satıcının
// onaylanmış ürünü, görselle aynı transaction'da yeniden incelemeye düşer.
export async function insertProductImageWithinCap(
  productId: number,
  url: string,
  isDefectPhoto = false,
  options: { cap?: number; vendorType?: VendorType } = {},
) {
  const cap = options.cap ?? productImageCap(isDefectPhoto);
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: products.id, status: products.status }).from(products).where(eq(products.id, productId)).for("update");
    if (!locked) return null;
    // Sınır ve sıra yalnız aynı türdeki (galeri ya da kusur) fotoğraflara göre.
    const [counted] = await tx
      .select({
        count: sql<number>`count(*)`.mapWith(Number),
        nextSort: sql<number>`COALESCE(MAX(${productImages.sortOrder}) + 1, 0)`.mapWith(Number),
        hasPrimary: sql<boolean>`COALESCE(BOOL_OR(${productImages.isPrimary}), false)`,
      })
      .from(productImages)
      .where(and(eq(productImages.productId, productId), eq(productImages.isDefectPhoto, isDefectPhoto)));
    const existing = counted?.count ?? 0;
    if (existing >= cap) return null;
    // Kusur fotoğrafı hiçbir zaman vitrin (kart) görseli olmaz (bkz. PL-22);
    // önceden ürünün ilk yüklenen fotoğrafı kusur fotoğrafıysa kapak oluyordu.
    const isPrimary = !isDefectPhoto && !counted?.hasPrimary;
    const [row] = await tx
      .insert(productImages)
      .values({ productId, url, isPrimary, sortOrder: counted?.nextSort ?? 0, isDefectPhoto })
      .returning();
    if (!row) throw new Error("Görsel kaydedilemedi");
    const reReviewStatus = await applyMediaReReview(tx, productId, locked.status, options.vendorType);
    return { ...row, reReviewStatus };
  });
}

// bkz. denetim raporu madde 2: "kusur ise fotoğraf zorunlu olsun" - ürün
// yayına/onaya gönderilirken (bkz. vendor-products.routes.ts PATCH) kontrol
// edilir.
export async function hasDefectPhoto(productId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: productImages.id })
    .from(productImages)
    .where(and(eq(productImages.productId, productId), eq(productImages.isDefectPhoto, true)))
    .limit(1);
  return !!row;
}

export async function findProductImageOwnedByVendor(vendorId: number, imageId: number) {
  const [row] = await db
    .select({ id: productImages.id, productId: productImages.productId, url: productImages.url, isDefectPhoto: productImages.isDefectPhoto })
    .from(productImages)
    .innerJoin(products, eq(productImages.productId, products.id))
    .where(and(eq(productImages.id, imageId), eq(products.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

// bkz. vendor-products.review.ts: görsel silme de denetlenen bir değişiklik -
// bireysel satıcıda ürün satırı kilitlenip silmeyle aynı transaction'da
// yeniden incelemeye düşer. Yeni durumu (ya da null) döndürür.
// bkz. satıcı paneli denetimi M2: kapak (vitrin) fotoğrafı silinince ürün
// kapaksız kalıyordu - sıradaki genel fotoğraf aynı transaction'da kapak olur.
async function promoteNextPrimaryImage(tx: DbTx, productId: number) {
  const [next] = await tx
    .select({ id: productImages.id })
    .from(productImages)
    .where(and(eq(productImages.productId, productId), eq(productImages.isDefectPhoto, false)))
    .orderBy(asc(productImages.sortOrder), asc(productImages.id))
    .limit(1);
  if (next) await tx.update(productImages).set({ isPrimary: true }).where(eq(productImages.id, next.id));
}

export async function deleteProductImageById(imageId: number, options: { productId?: number; vendorType?: VendorType } = {}) {
  return db.transaction(async (tx) => {
    const productId = options.productId;
    const [locked] = productId !== undefined
      ? await tx.select({ status: products.status }).from(products).where(eq(products.id, productId)).for("update")
      : [];
    const deleted = await tx
      .delete(productImages)
      .where(productId !== undefined ? and(eq(productImages.id, imageId), eq(productImages.productId, productId)) : eq(productImages.id, imageId))
      .returning({ productId: productImages.productId, isPrimary: productImages.isPrimary, isDefectPhoto: productImages.isDefectPhoto });
    const removed = deleted[0];
    if (!removed) return null;
    if (removed.isPrimary && !removed.isDefectPhoto) await promoteNextPrimaryImage(tx, removed.productId);
    if (!locked || productId === undefined || options.vendorType !== "individual") return null;
    return applyMediaReReview(tx, productId, locked.status, options.vendorType);
  });
}

// bkz. vendor-products.review.ts: satıcının yüklediği yeni video da denetlenen
// içerik. Video adresi ve (bireysel satıcıda) yeniden inceleme durumu tek
// transaction'da yazılır.
export async function setVendorProductVideo(vendorId: number, productId: number, videoUrl: string, vendorType: VendorType | undefined) {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: products.status })
      .from(products)
      .where(and(eq(products.id, productId), eq(products.vendorId, vendorId)))
      .for("update");
    if (!locked) return null;
    const status = reReviewStatus({ vendorType, currentStatus: locked.status, reasons: ["video"] });
    const [row] = await tx
      .update(products)
      .set({ videoUrl, videoAiGenerated: false, ...(status ? { status } : {}), updatedAt: new Date() })
      .where(eq(products.id, productId))
      .returning();
    return row ? { product: row, reReviewStatus: status } : null;
  });
}

// bkz. kullanıcı isteği: "burda ürünleri düzenleyebilmeli ... görsel" -
// önceki denetimde bir ürünün ANA (vitrin) görselini yükledikten sonra
// değiştirmenin hiçbir yolu olmadığı tespit edildi, sadece ilk yüklenen
// görsel kalıcı olarak ana görsel kalıyordu.
export async function setPrimaryProductImage(productId: number, imageId: number) {
  return db.transaction(async (tx) => {
    await tx.update(productImages).set({ isPrimary: false }).where(eq(productImages.productId, productId));
    await tx.update(productImages).set({ isPrimary: true })
      .where(and(eq(productImages.id, imageId), eq(productImages.productId, productId), eq(productImages.isDefectPhoto, false)));
  });
}

export async function listProductVariants(productId: number) {
  return db.select().from(productVariants).where(eq(productVariants.productId, productId)).orderBy(productVariants.id);
}

interface VariantWriteInput {
  sku?: string;
  barcode?: string;
  supplierStockCode?: string;
  size?: string;
  color?: string;
  priceOverride?: string;
  stock: number;
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10) - bkz. catalog.ts yorumu.
  weightGrams?: number;
  widthCm?: string;
  heightCm?: string;
  lengthCm?: string;
}

// bkz. kullanıcı isteği: "her şeyiyle sku'yu otomatik oluştursun sistem" -
// {ürün id}-{beden}-{renk}-{rastgele 4 karakter} biçiminde, hem okunabilir
// (hangi ürüne/bedene/renge ait olduğu tek bakışta anlaşılır) hem de
// benzersizliği rastgele son ekle garanti eden bir SKU. Beden/renk
// verilmediyse "STD" (standart) kullanılır.
function slugifyPart(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const cleaned = value
    .toLocaleUpperCase("tr-TR")
    .replace(/Ç/g, "C")
    .replace(/Ğ/g, "G")
    .replace(/İ/g, "I")
    .replace(/Ö/g, "O")
    .replace(/Ş/g, "S")
    .replace(/Ü/g, "U")
    .replace(/[^A-Z0-9]+/g, "")
    .slice(0, 6);
  return cleaned || fallback;
}

function generateVariantSku(productId: number, size?: string, color?: string): string {
  const sizePart = slugifyPart(size, "STD");
  const colorPart = color ? slugifyPart(color, "") : "";
  const randomPart = randomBytes(8).toString("hex").toUpperCase();
  return [productId, sizePart, colorPart, randomPart].filter(Boolean).join("-");
}

// Toplu aktarimda urun ve beden varyantlari tek atomik birimdir. Herhangi bir
// varyant yazilamazsa urun de rollback olur; retry sonrasinda eksik varyantli
// yarim bir urunun "kopya" sanilip atlanmasi engellenir.
export async function insertVendorProductWithVariants(
  vendorId: number,
  data: ProductCreateInput,
  variants: VariantWriteInput[],
  deduplicate = false,
  images: { url: string; variantColor: string | null; sortOrder: number }[] = [],
) {
  return db.transaction(async (tx) => {
    if (deduplicate && data.fingerprint) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${data.fingerprint}, 0))`);
      const [existing] = await tx.select({ id: products.id }).from(products)
        .where(and(eq(products.vendorId, vendorId), eq(products.fingerprint, data.fingerprint))).limit(1);
      if (existing) return null;
    }
    const [product] = await tx.insert(products).values({ ...data, vendorId }).returning();
    if (!product) throw new Error("Ürün oluşturulamadı");
    for (const variant of variants) {
      const sku = variant.sku?.trim() || generateVariantSku(product.id, variant.size, variant.color);
      await tx.insert(productVariants).values({ ...variant, sku, productId: product.id });
    }
    if (images.length > 0) {
      await tx.insert(productImages).values(images.map(({ variantColor, ...image }, index) => ({
        ...image, marketplaceVariantColor: variantColor, productId: product.id, isPrimary: index === 0,
      })));
    }
    return product;
  });
}

// bkz. listeleme denetimi PL-11: aynı ürüne aynı beden+renk ikinci kez
// eklenemez (ikinci satırın stoğu hiçbir zaman satın alınamıyordu, bkz.
// add-to-cart-button ilk eşleşeni seçer).
export class DuplicateVariantError extends Error {
  constructor() {
    super("Bu beden/renk seçeneği zaten var");
  }
}

// Ürün satırını kilitleyip (FOR UPDATE) mevcut seçenekleri okur - aynı ürüne
// eşzamanlı iki varyant isteği kopya kontrolünü ve PF-5 stok sıfırlamasını
// birlikte atlayamasın diye her iki iş bu kilidin altında yapılır.
async function lockProductVariants(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], productId: number) {
  await tx.select({ id: products.id }).from(products).where(eq(products.id, productId)).limit(1).for("update");
  return tx
    .select({ id: productVariants.id, size: productVariants.size, color: productVariants.color })
    .from(productVariants)
    .where(eq(productVariants.productId, productId));
}

export async function duplicateVendorProduct(vendorId: number, sourceId: number, requestId: string) {
  const slug = `taslak-${sourceId}-${requestId}`;
  return db.transaction(async (tx) => {
    const [source] = await tx.select().from(products)
      .where(and(eq(products.id, sourceId), eq(products.vendorId, vendorId))).limit(1);
    if (!source) return null;
    const [copy] = await tx.insert(products).values({
      vendorId, slug, name: `${source.name.slice(0, 183)} (taslak kopyası)`,
      categoryId: source.categoryId, description: source.description, attributes: source.attributes,
      brand: source.brand, basePrice: source.basePrice, compareAtPrice: source.compareAtPrice,
      packageUnits: source.packageUnits,
      condition: source.condition, freeShipping: source.freeShipping, sizeChart: source.sizeChart,
      weightGrams: source.weightGrams, widthCm: source.widthCm, heightCm: source.heightCm, lengthCm: source.lengthCm,
      status: "draft", stock: 0,
    }).onConflictDoNothing({ target: products.slug }).returning({ id: products.id, status: products.status });
    if (!copy) {
      const [existing] = await tx.select({ id: products.id, status: products.status }).from(products)
        .where(and(eq(products.slug, slug), eq(products.vendorId, vendorId))).limit(1);
      return existing ?? null;
    }
    const variants = await tx.select().from(productVariants).where(eq(productVariants.productId, sourceId));
    if (variants.length > 0) {
      await tx.insert(productVariants).values(variants.map((variant) => ({
        productId: copy.id, size: variant.size, color: variant.color, priceOverride: variant.priceOverride, stock: 0,
        sku: generateVariantSku(copy.id, variant.size ?? undefined, variant.color ?? undefined),
      })));
    }
    return copy;
  });
}

// SKU'nun UNIQUE kısıtlaması var - rastgele son ek çakışması istatistiksel
// olarak neredeyse imkansız ama yine de birkaç deneme ile kendini onarır,
// tek seferlik bir hataya karşı satıcının işlemi tekrar denemesini istemez.
export async function insertProductVariant(productId: number, data: VariantWriteInput) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const sku = data.sku?.trim() || generateVariantSku(productId, data.size, data.color);
    try {
      return await db.transaction(async (tx) => {
        const existing = await lockProductVariants(tx, productId);
        const key = variantIdentityKey(data.size, data.color);
        if (existing.some((variant) => variantIdentityKey(variant.size, variant.color) === key)) throw new DuplicateVariantError();
        const [row] = await tx
          .insert(productVariants)
          .values({ ...data, sku, productId })
          .returning();
        if (!row) throw new Error("Varyant oluşturulamadı");
        // bkz. satın alma denetimi PF-5: ürünün İLK varyantı eklenince ürün
        // seviyesindeki stok anlamsızlaşır (stok kaynağı artık varyant
        // toplamı) - eski stok kalırsa varyant seçmeden satın alınabiliyordu.
        if (existing.length === 0) {
          await tx.update(products).set({ stock: 0, updatedAt: new Date() }).where(eq(products.id, productId));
        }
        return row;
      });
    } catch (err) {
      const isUniqueViolation = pgErrorInfo(err).code === "23505";
      // Satıcının kendi girdiği SKU çakıştıysa tekrar denemek anlamsız -
      // ona anlamlı bir hata dönmesi gerekir, otomatik üretilen SKU
      // çakıştıysa (son derece nadir) sessizce yeni bir tane denenir.
      if (!isUniqueViolation || data.sku?.trim() || attempt === maxAttempts) throw err;
    }
  }
  throw new Error("Varyant oluşturulamadı");
}

// Görsellerdeki (findProductImageOwnedByVendor) desenle aynı: mülkiyet
// kontrolü ayrı bir sorguyla yapılır, sonra sade bir id'ye göre yazma
// işlemi çalışır - drizzle'da UPDATE...FROM join'i belirsiz olduğundan
// bu iki adımlı yaklaşım daha güvenilir.
// bkz. listeleme denetimi PL-26: productId de döner ki route, URL'deki
// ürünle varyantın ürünü eşleşmiyorsa 404 verebilsin (aksi halde yanlış
// ürünün arama dokümanı tazeleniyordu).
export async function findVariantOwnedByVendor(vendorId: number, variantId: number) {
  const [row] = await db
    .select({ id: productVariants.id, productId: productVariants.productId, size: productVariants.size, color: productVariants.color })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(eq(productVariants.id, variantId), eq(products.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

type VariantPatchInput = Partial<Omit<VariantWriteInput, "priceOverride" | "weightGrams" | "widthCm" | "heightCm" | "lengthCm">> & {
  priceOverride?: string | null;
  weightGrams?: number | null;
  widthCm?: string | null;
  heightCm?: string | null;
  lengthCm?: string | null;
};

export async function updateProductVariant(variantId: number, data: VariantPatchInput) {
  // Beden/renk değişmiyorsa kopya kontrolü ve kilit gerekmez (stok güncellemesi sık).
  if (data.size === undefined && data.color === undefined) {
    const [row] = await db.update(productVariants).set(data).where(eq(productVariants.id, variantId)).returning();
    return row ?? null;
  }
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({ productId: productVariants.productId, size: productVariants.size, color: productVariants.color })
      .from(productVariants)
      .where(eq(productVariants.id, variantId))
      .limit(1);
    if (!target) return null;
    const existing = await lockProductVariants(tx, target.productId);
    const key = variantIdentityKey(data.size ?? target.size, data.color ?? target.color);
    if (existing.some((variant) => variant.id !== variantId && variantIdentityKey(variant.size, variant.color) === key)) {
      throw new DuplicateVariantError();
    }
    const [row] = await tx.update(productVariants).set(data).where(eq(productVariants.id, variantId)).returning();
    return row ?? null;
  });
}

export type DeleteVariantResult = { status: "deleted" } | { status: "blocked"; reason: "orders" | "feed" | "channel" };

// bkz. listeleme denetimi PL-9: düz DELETE, sipariş/feed/kanal satırlarının
// foreign key'i yüzünden 500 veriyordu (satıcı panelinde hiçbir mesaj
// çıkmıyordu). Sipariş geçmişi, aktif feed bağlantısı veya pazaryeri kanal
// eşleşmesi varsa silme engellenir (satıcı stoğu 0 yapabilir); yalnız artık
// aktif olmayan (kaynaktan kalkmış) feed bağlantıları silinip devam edilir.
export async function deleteProductVariant(variantId: number): Promise<DeleteVariantResult> {
  try {
    return await db.transaction(async (tx) => {
      await tx.select({ id: productVariants.id }).from(productVariants).where(eq(productVariants.id, variantId)).limit(1).for("update");
      const [orderRow] = await tx.select({ id: orderItems.id }).from(orderItems).where(eq(orderItems.variantId, variantId)).limit(1);
      if (orderRow) return { status: "blocked", reason: "orders" } as const;
      const [activeFeedRow] = await tx
        .select({ id: vendorFeedItems.id })
        .from(vendorFeedItems)
        .where(and(eq(vendorFeedItems.variantId, variantId), eq(vendorFeedItems.active, true)))
        .limit(1);
      if (activeFeedRow) return { status: "blocked", reason: "feed" } as const;
      const [listingRow] = await tx.select({ id: channelListings.id }).from(channelListings).where(eq(channelListings.variantId, variantId)).limit(1);
      if (listingRow) return { status: "blocked", reason: "channel" } as const;
      await tx.delete(vendorFeedItems).where(and(eq(vendorFeedItems.variantId, variantId), ne(vendorFeedItems.active, true)));
      await tx.delete(productVariants).where(eq(productVariants.id, variantId));
      return { status: "deleted" } as const;
    });
  } catch (err) {
    // Kontrol ile DELETE arasında yeni bir sipariş satırı oluştuysa (yarış).
    if (pgErrorInfo(err).code === "23503") return { status: "blocked", reason: "orders" };
    throw err;
  }
}
