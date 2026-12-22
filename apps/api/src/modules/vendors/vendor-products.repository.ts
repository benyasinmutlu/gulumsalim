import { randomBytes } from "node:crypto";
import { and, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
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
import { pgErrorInfo, variantIdentityKey } from "./vendor-products.rules";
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
export async function listVendorProducts(vendorId: number) {
  return db
    .select({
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
      defectPhotoUrl: sql<string | null>`(SELECT ${productImages.url} FROM ${productImages} WHERE ${productImages.productId} = ${outer(products.id)} AND ${productImages.isDefectPhoto} = true LIMIT 1)`,
      status: products.status,
      rejectionReason: products.rejectionReason,
      packageUnits: products.packageUnits,
      viewCount: products.viewCount,
      createdAt: products.createdAt,
      updatedAt: products.updatedAt,
      favoriteCount: sql<number>`(SELECT COUNT(*) FROM ${productFavorites} WHERE ${productFavorites.productId} = ${outer(products.id)})`.mapWith(
        Number,
      ),
      // bkz. kullanıcı isteği: "ürünleri düzenleyebilmeli stok durumunu
      // görsel başlık vs vs" - liste ekranında hiç stok/görsel yoktu, her
      // ürünü tek tek açmadan durumu görmek imkansızdı.
      // bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
      // zorunlu olarak girilmeli bireysel satıcıların ise ... stoğu 1
      // olacak" - varyantı olan üründe stok hâlâ variant toplamı, varyantsız
      // üründe artık products.stock (eskiden bu durumda stok kavramı hiç
      // yoktu, bkz. eski yorum aşağıda).
      totalStock: sql<number>`(CASE WHEN EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(products.id)}) THEN (SELECT COALESCE(SUM(${productVariants.stock}), 0) FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(products.id)}) ELSE ${outer(products.stock)} END)`.mapWith(
        Number,
      ),
      hasVariants: sql<boolean>`EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(products.id)})`,
      primaryImageUrl: sql<string | null>`(SELECT ${productImages.url} FROM ${productImages} WHERE ${productImages.productId} = ${outer(products.id)} ORDER BY ${productImages.isPrimary} DESC, ${productImages.sortOrder} ASC LIMIT 1)`,
      // bkz. listeleme denetimi PL-6: admin "Pasife Al"/"Reddet" kararı altındaki
      // ürünü panel ayırt edebilsin ("Aktif Et" yerine "Onaya Gönder" göstersin).
      // Alt sorgu yalnız pasif/reddedilmiş satırlarda çalışır (CASE kısa devre).
      underAdminTakedown: sql<boolean>`(CASE WHEN ${outer(products.status)} IN ('inactive', 'rejected') THEN ${adminTakedownSql(outer(products.id))} ELSE false END)`,
      // Düzenleme formu bu alanları liste yanıtından okuyor ama liste hiç
      // döndürmüyordu - kayıtlı kargo ölçüleri formda hep boş görünüyordu.
      weightGrams: products.weightGrams,
      widthCm: products.widthCm,
      heightCm: products.heightCm,
      lengthCm: products.lengthCm,
    })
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
  sizeChart?: ProductSizeChartInput;
  packageUnits?: number;
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10) - bkz. catalog.ts yorumu.
  weightGrams?: number;
  widthCm?: string;
  heightCm?: string;
  lengthCm?: string;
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

export const MAX_PRODUCT_IMAGES = 8;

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
  const cap = options.cap ?? MAX_PRODUCT_IMAGES;
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: products.id, status: products.status }).from(products).where(eq(products.id, productId)).for("update");
    if (!locked) return null;
    const [counted] = await tx
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(productImages)
      .where(eq(productImages.productId, productId));
    const existing = counted?.count ?? 0;
    if (existing >= cap) return null;
    const [row] = await tx
      .insert(productImages)
      .values({ productId, url, isPrimary: existing === 0, sortOrder: existing, isDefectPhoto })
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
export async function deleteProductImageById(imageId: number, options: { productId?: number; vendorType?: VendorType } = {}) {
  if (options.productId === undefined || options.vendorType !== "individual") {
    await db.delete(productImages).where(eq(productImages.id, imageId));
    return null;
  }
  const productId = options.productId;
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ status: products.status }).from(products).where(eq(products.id, productId)).for("update");
    const deleted = await tx
      .delete(productImages)
      .where(and(eq(productImages.id, imageId), eq(productImages.productId, productId)))
      .returning({ id: productImages.id });
    if (!locked || deleted.length === 0) return null;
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
    await tx.update(productImages).set({ isPrimary: true }).where(eq(productImages.id, imageId));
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

export async function updateProductVariant(variantId: number, data: Partial<Omit<VariantWriteInput, "priceOverride">> & { priceOverride?: string | null }) {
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
