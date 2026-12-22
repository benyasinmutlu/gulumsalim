import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { channelListings, products, productVariants, stockSyncOutbox } from "../../db/schema/index";
import { exposedStock, type SalesChannel } from "./inventory-sync";
import { pgErrorInfo } from "../vendors/vendor-products.rules";
import { outer } from "../../lib/sql-helpers";

// ---------- Kanal listing (ürün ↔ kanal eşleme) ----------

export interface NewChannelListing {
  channel: SalesChannel;
  productId: number;
  variantId?: number | null;
  externalBarcode: string;
  externalProductId?: string | null;
}

// bkz. satıcı paneli denetimi C1 (KRİTİK): varyantlı ürün varyant seçilmeden
// eşlenince listing ürün stoğuna (varyantlı üründe hep 0) bağlanıyordu;
// mutabakat 30 dk içinde o Trendyol barkoduna 0 stok itiyor, kanal siparişleri
// de eşleşmiyordu (aşırı satış). Ayrıca istekteki variantId'nin ürüne ait
// olduğu hiç kontrol edilmiyordu. Kurallar:
//   - varyantı olan ürün yalnız bir VARYANTA eşlenebilir (ürün seviyesi reddedilir)
//   - variantId o ürünün (dolayısıyla o satıcının) varyantı olmalı
//   - varyantsız ürün ürün seviyesinde eşlenir
export type InsertChannelListingResult =
  | { status: "created"; listing: typeof channelListings.$inferSelect }
  | { status: "product_not_found" }
  | { status: "variant_required" }
  | { status: "variant_not_found" }
  | { status: "conflict" };

export async function insertChannelListing(data: NewChannelListing, vendorId: number): Promise<InsertChannelListingResult> {
  const [owned] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, data.productId), eq(products.vendorId, vendorId)))
    .limit(1);
  if (!owned) return { status: "product_not_found" };
  const variants = await db
    .select({ id: productVariants.id })
    .from(productVariants)
    .where(eq(productVariants.productId, data.productId));
  const variantId = data.variantId ?? null;
  if (variantId === null && variants.length > 0) return { status: "variant_required" };
  if (variantId !== null && !variants.some((variant) => variant.id === variantId)) return { status: "variant_not_found" };
  const [row] = await db
    .insert(channelListings)
    .values({
      channel: data.channel,
      productId: data.productId,
      variantId,
      externalBarcode: data.externalBarcode,
      externalProductId: data.externalProductId ?? null,
    })
    .onConflictDoNothing()
    .returning();
  return row ? { status: "created", listing: row } : { status: "conflict" };
}

export interface VariantBarcodeMappingResult {
  created: { variantId: number; barcode: string; listingId: number }[];
  skipped: { variantId: number; label: string; reason: string }[];
}

function variantLabel(variant: { size: string | null; color: string | null; sku: string }): string {
  return [variant.size, variant.color].filter(Boolean).join(" / ") || variant.sku;
}

// bkz. satıcı paneli denetimi C1: "tüm varyantları barkoduyla eşle" - her
// varyant kendi barkoduyla ayrı bir listing olur (Trendyol/İkas barkodu
// varyant başınadır). Barkodu olmayan, zaten eşlenmiş ya da barkodu başka bir
// eşlemede kullanılan varyant atlanır ve gerekçesi döner.
export async function insertVariantListingsByBarcode(
  vendorId: number,
  productId: number,
  channel: SalesChannel,
): Promise<VariantBarcodeMappingResult | null> {
  const [owned] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.vendorId, vendorId)))
    .limit(1);
  if (!owned) return null;
  const variants = await db
    .select({ id: productVariants.id, barcode: productVariants.barcode, size: productVariants.size, color: productVariants.color, sku: productVariants.sku })
    .from(productVariants)
    .where(eq(productVariants.productId, productId))
    .orderBy(productVariants.id);
  const result: VariantBarcodeMappingResult = { created: [], skipped: [] };
  for (const variant of variants) {
    const barcode = variant.barcode?.trim();
    if (!barcode) {
      result.skipped.push({ variantId: variant.id, label: variantLabel(variant), reason: "Varyantın barkodu yok; barkodu ürün düzenleme ekranından ya da elle eşleyin." });
      continue;
    }
    const [row] = await db
      .insert(channelListings)
      .values({ channel, productId, variantId: variant.id, externalBarcode: barcode })
      .onConflictDoNothing()
      .returning({ id: channelListings.id });
    if (row) result.created.push({ variantId: variant.id, barcode, listingId: row.id });
    else result.skipped.push({ variantId: variant.id, label: variantLabel(variant), reason: "Bu varyant bu kanalda zaten eşli ya da barkodu başka bir eşlemede kullanılıyor." });
  }
  return result;
}

// Ürün seviyesinde (variantId boş) eşlenmiş ama ürünün varyantı olan listing:
// stok kaynağı belirsiz -> stok gönderilmez, satıcıdan varyant seçmesi istenir.
// (Alt sorgularda dış tablo outer() ile nitelenir - bkz. lib/sql-helpers.ts.)
const listingNeedsVariantSql = sql<boolean>`(${outer(channelListings.variantId)} IS NULL AND EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(channelListings.productId)}))`;
// Listing'in varyantı listing'in ürününe ait değilse (eski, doğrulanmamış kayıt).
const listingForeignVariantSql = sql<boolean>`(${outer(channelListings.variantId)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.id} = ${outer(channelListings.variantId)} AND ${productVariants.productId} = ${outer(channelListings.productId)}))`;

// inventory-sync.service.ts / reconcile.job.ts ile aynı güvenlik tamponu.
const LISTING_SAFETY_BUFFER = 1;

export async function getVendorChannelListing(listingId: number, vendorId: number) {
  const [row] = await db
    .select({
      id: channelListings.id,
      channel: channelListings.channel,
      productId: channelListings.productId,
      variantId: channelListings.variantId,
      enabled: channelListings.enabled,
      needsVariant: listingNeedsVariantSql,
      foreignVariant: listingForeignVariantSql,
    })
    .from(channelListings)
    .innerJoin(products, eq(channelListings.productId, products.id))
    .where(and(eq(channelListings.id, listingId), eq(products.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

// bkz. satıcı paneli denetimi C1: hatalı (varyant seçilmeden yapılmış)
// eşlemenin onarımı - satıcı doğru varyantı seçer. Varyant listing'in
// ürününe ait olmalı.
export async function assignChannelListingVariant(
  listingId: number,
  vendorId: number,
  variantId: number,
): Promise<"ok" | "not_found" | "variant_not_found" | "conflict"> {
  const listing = await getVendorChannelListing(listingId, vendorId);
  if (!listing) return "not_found";
  const [variant] = await db
    .select({ id: productVariants.id })
    .from(productVariants)
    .where(and(eq(productVariants.id, variantId), eq(productVariants.productId, listing.productId)))
    .limit(1);
  if (!variant) return "variant_not_found";
  try {
    return await db.transaction(async (tx) => {
      const rows = await tx
        .update(channelListings)
        .set({ variantId, syncStatus: "pending", syncError: null, updatedAt: new Date() })
        .where(eq(channelListings.id, listingId))
        .returning({ id: channelListings.id });
      if (rows.length !== 1) return "not_found" as const;
      // Varyant seçilmeden kuyruğa girmiş (ürün stoğuna göre, 0) olaylar artık
      // geçersiz: bekleyenler iptal edilir, seçilen varyantın güncel stoğu
      // yeniden kuyruğa yazılır (listing açıksa drainer hemen iter).
      await tx
        .update(stockSyncOutbox)
        .set({ status: "error", claimToken: null, lastError: "Varyant seçildi; eski stok olayı iptal edildi.", processedAt: new Date() })
        .where(and(eq(stockSyncOutbox.listingId, listingId), inArray(stockSyncOutbox.status, ["pending", "processing"])));
      const [variantStock] = await tx
        .select({ stock: productVariants.stock })
        .from(productVariants)
        .where(eq(productVariants.id, variantId))
        .limit(1);
      await tx.insert(stockSyncOutbox).values({ listingId, targetStock: exposedStock(variantStock?.stock ?? 0, LISTING_SAFETY_BUFFER) });
      return "ok" as const;
    });
  } catch (err) {
    if (pgErrorInfo(err).code === "23505") return "conflict";
    throw err;
  }
}

// Bir satıcının tüm kanal listing'leri (ürün üzerinden vendor scope).
export async function listVendorChannelListings(vendorId: number) {
  return db
    .select({
      id: channelListings.id,
      channel: channelListings.channel,
      productId: channelListings.productId,
      variantId: channelListings.variantId,
      // bkz. satıcı paneli denetimi C1: panel hangi varyantın eşlendiğini ve
      // varyant seçilmesi gereken (stok gönderimi durdurulmuş) eşlemeleri görür.
      variantSize: productVariants.size,
      variantColor: productVariants.color,
      variantSku: productVariants.sku,
      needsVariant: listingNeedsVariantSql,
      foreignVariant: listingForeignVariantSql,
      suggestedVariantId: sql<number | null>`(CASE WHEN ${outer(channelListings.variantId)} IS NULL THEN (SELECT ${productVariants.id} FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(channelListings.productId)} AND (${productVariants.barcode} = ${outer(channelListings.externalBarcode)} OR ${productVariants.sku} = ${outer(channelListings.externalBarcode)}) ORDER BY ${productVariants.id} LIMIT 1) END)`.mapWith((value) => (value == null ? null : Number(value))),
      externalBarcode: channelListings.externalBarcode,
      externalProductId: channelListings.externalProductId,
      enabled: channelListings.enabled,
      lastSyncedStock: channelListings.lastSyncedStock,
      lastSyncedAt: channelListings.lastSyncedAt,
      syncStatus: channelListings.syncStatus,
      syncError: channelListings.syncError,
      productName: products.name,
    })
    .from(channelListings)
    .innerJoin(products, eq(channelListings.productId, products.id))
    .leftJoin(productVariants, eq(channelListings.variantId, productVariants.id))
    .where(eq(products.vendorId, vendorId))
    .orderBy(channelListings.id);
}

// Webhook satırını barkoddan bul (kanal içinde benzersiz).
export async function getListingByBarcode(channel: SalesChannel, barcode: string) {
  const [row] = await db
    .select()
    .from(channelListings)
    .where(and(eq(channelListings.channel, channel), eq(channelListings.externalBarcode, barcode)))
    .limit(1);
  return row ?? null;
}

// Bir ürünün AKTİF ürün-seviyesi listing'leri (stok değişince buralara push
// edilecek). bkz. satıcı paneli denetimi C1: varyant listing'leri ve varyantı
// olan ürünün (hatalı) ürün-seviyesi listing'leri ürün stoğunu almaz.
export const productLevelListingSql = sql`(${outer(channelListings.variantId)} IS NULL AND NOT EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.productId} = ${outer(channelListings.productId)}))`;
// Varyant listing'i yalnız varyant listing'in ürününe aitse stok alır.
export const variantBelongsToListingSql = sql`EXISTS (SELECT 1 FROM ${productVariants} WHERE ${productVariants.id} = ${outer(channelListings.variantId)} AND ${productVariants.productId} = ${outer(channelListings.productId)})`;

export async function getActiveListingsForProduct(productId: number) {
  return db
    .select()
    .from(channelListings)
    .where(and(eq(channelListings.productId, productId), eq(channelListings.enabled, true), productLevelListingSql));
}

// Bir VARYANTIN aktif listing'leri (varyant satılınca bunlara push edilir).
export async function getActiveListingsForVariant(variantId: number) {
  return db
    .select()
    .from(channelListings)
    .where(and(eq(channelListings.variantId, variantId), eq(channelListings.enabled, true), variantBelongsToListingSql));
}

// Reconcile için: bir kanalın tüm aktif listing'leri + MERKEZ stoğu (varyant
// varsa varyant stoğu, yoksa ürün stoğu). Kanaldan çekilen stokla karşılaştırılır.
// bkz. satıcı paneli denetimi C1: mutabakat ASLA varyantı olan ürünün
// ürün-seviyesi listing'ine (ürün stoğu varyantlı üründe 0'dır) ya da ürüne ait
// olmayan bir varyanta bağlı listing'e stok itmez - bu satırlar hiç dönmez.
export async function getEnabledListingsWithStock(channel: SalesChannel) {
  const rows = await db
    .select({
      listingId: channelListings.id,
      barcode: channelListings.externalBarcode,
      variantId: channelListings.variantId,
      productStock: products.stock,
      variantStock: productVariants.stock,
      vendorId: products.vendorId,
    })
    .from(channelListings)
    .innerJoin(products, eq(channelListings.productId, products.id))
    .leftJoin(productVariants, and(eq(channelListings.variantId, productVariants.id), eq(productVariants.productId, channelListings.productId)))
    .where(and(
      eq(channelListings.channel, channel),
      eq(channelListings.enabled, true),
      or(and(isNotNull(channelListings.variantId), isNotNull(productVariants.id)), and(isNull(channelListings.variantId), productLevelListingSql)),
    ));
  return rows.map((r) => ({
    listingId: r.listingId,
    barcode: r.barcode,
    vendorId: r.vendorId,
    centralStock: r.variantId != null ? (r.variantStock ?? 0) : r.productStock,
  }));
}

// Satıcının bu listing'i olduğunu doğrula (yetki kontrolü) + aç/kapa.
// (Varyant seçilmesi gereken listing'i açmayı route katmanı engeller.)
export async function setListingEnabled(listingId: number, vendorId: number, enabled: boolean) {
  const [row] = await db
    .update(channelListings)
    .set({ enabled, updatedAt: new Date() })
    .where(
      and(
        eq(channelListings.id, listingId),
        sql`${channelListings.productId} IN (SELECT id FROM ${products} WHERE ${products.vendorId} = ${vendorId})`,
      ),
    )
    .returning();
  return row ?? null;
}

// ---------- Atomik stok düşümü (aşırı-satış koruması) ----------
// UPDATE ... WHERE stock >= qty: yeterli stok yoksa satır güncellenmez ve null
// döner (çağıran "yetersiz stok" olarak ele alır). Yarış koşulunda güvenli.

export async function atomicDecrementProductStock(productId: number, qty: number): Promise<number | null> {
  const [row] = await db
    .update(products)
    .set({ stock: sql`${products.stock} - ${qty}`, updatedAt: new Date() })
    .where(and(eq(products.id, productId), gte(products.stock, qty)))
    .returning({ stock: products.stock });
  return row?.stock ?? null;
}

export async function atomicDecrementVariantStock(variantId: number, qty: number): Promise<number | null> {
  const [row] = await db
    .update(productVariants)
    .set({ stock: sql`${productVariants.stock} - ${qty}` })
    .where(and(eq(productVariants.id, variantId), gte(productVariants.stock, qty)))
    .returning({ stock: productVariants.stock });
  return row?.stock ?? null;
}

// ---------- Outbox (güvenilir dışa-itme) ----------

export async function enqueueOutbox(listingId: number, targetStock: number) {
  await db.insert(stockSyncOutbox).values({ listingId, targetStock });
}

// İşlenmeye hazır olayları atomik claim eder. FOR UPDATE SKIP LOCKED sayesinde
// birden çok worker aynı satırı alamaz. Aynı listing'in daha eski pending veya
// processing olayı varken yenisi seçilmez; mutlak stok değerleri dış kanala
// daima oluşma sırasıyla gider. Süresi dolan processing lease'i crash recovery
// için tekrar claim edilebilir.
export async function claimDueOutbox(limit: number, leaseMs = 60_000) {
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 500));
  const safeLeaseMs = Math.max(30_000, Math.min(Math.trunc(leaseMs), 15 * 60_000));
  const claimToken = randomUUID();

  return db.transaction(async (tx) => {
    const claimed = await tx.execute(sql<{ id: number }>`
      WITH candidates AS (
        SELECT candidate.id
        FROM ${stockSyncOutbox} AS candidate
        WHERE (
          (candidate.status = 'pending' AND candidate.next_attempt_at <= now())
          OR (candidate.status = 'processing' AND candidate.next_attempt_at <= now())
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ${stockSyncOutbox} AS older
          WHERE older.listing_id = candidate.listing_id
            AND older.id < candidate.id
            AND older.status IN ('pending', 'processing')
        )
        ORDER BY candidate.id
        FOR UPDATE OF candidate SKIP LOCKED
        LIMIT ${safeLimit}
      )
      UPDATE ${stockSyncOutbox} AS target
      SET status = 'processing',
          claim_token = ${claimToken},
          next_attempt_at = now() + (${safeLeaseMs} * interval '1 millisecond')
      FROM candidates
      WHERE target.id = candidates.id
      RETURNING target.id
    `);
    const ids = claimed.rows.map((row) => Number(row.id));
    if (ids.length === 0) return [];

    return tx
      .select({
        id: stockSyncOutbox.id,
        listingId: stockSyncOutbox.listingId,
        targetStock: stockSyncOutbox.targetStock,
        attempts: stockSyncOutbox.attempts,
        claimToken: stockSyncOutbox.claimToken,
        channel: channelListings.channel,
        externalBarcode: channelListings.externalBarcode,
        externalProductId: channelListings.externalProductId,
        enabled: channelListings.enabled,
        // bkz. satıcı paneli denetimi C1: stok kaynağı belirsiz listing'e
        // (varyantlı ürünün ürün-seviyesi eşlemesi / ürüne ait olmayan varyant)
        // kuyruktaki eski olaylar da itilmez.
        stockSourceValid: sql<boolean>`(${productLevelListingSql} OR (${outer(channelListings.variantId)} IS NOT NULL AND ${variantBelongsToListingSql}))`,
        // Per-vendor kimlik bilgisi araması için: listing → ürün → satıcı.
        vendorId: products.vendorId,
      })
      .from(stockSyncOutbox)
      .innerJoin(channelListings, eq(stockSyncOutbox.listingId, channelListings.id))
      .innerJoin(products, eq(channelListings.productId, products.id))
      .where(inArray(stockSyncOutbox.id, ids))
      .orderBy(stockSyncOutbox.id);
  });
}

export async function markOutboxDone(id: number, claimToken: string): Promise<boolean> {
  const rows = await db
    .update(stockSyncOutbox)
    .set({ status: "done", claimToken: null, processedAt: new Date() })
    .where(and(eq(stockSyncOutbox.id, id), eq(stockSyncOutbox.status, "processing"), eq(stockSyncOutbox.claimToken, claimToken)))
    .returning({ id: stockSyncOutbox.id });
  return rows.length === 1;
}

// Başarısız: attempts++ + geri çekilmeli bir sonraki deneme zamanı.
export async function markOutboxRetry(id: number, claimToken: string, error: string, nextAttemptAt: Date): Promise<boolean> {
  const rows = await db
    .update(stockSyncOutbox)
    .set({
      status: "pending",
      claimToken: null,
      attempts: sql`${stockSyncOutbox.attempts} + 1`,
      lastError: error.slice(0, 500),
      nextAttemptAt,
    })
    .where(and(eq(stockSyncOutbox.id, id), eq(stockSyncOutbox.status, "processing"), eq(stockSyncOutbox.claimToken, claimToken)))
    .returning({ id: stockSyncOutbox.id });
  return rows.length === 1;
}

// Kalıcı hata (deneme hakkı bitti).
export async function markOutboxFailed(id: number, claimToken: string, error: string): Promise<boolean> {
  const rows = await db
    .update(stockSyncOutbox)
    .set({ status: "error", claimToken: null, lastError: error.slice(0, 500), processedAt: new Date() })
    .where(and(eq(stockSyncOutbox.id, id), eq(stockSyncOutbox.status, "processing"), eq(stockSyncOutbox.claimToken, claimToken)))
    .returning({ id: stockSyncOutbox.id });
  return rows.length === 1;
}

export async function updateListingSynced(listingId: number, stock: number) {
  await db
    .update(channelListings)
    .set({ lastSyncedStock: stock, lastSyncedAt: new Date(), syncStatus: "synced", syncError: null, updatedAt: new Date() })
    .where(eq(channelListings.id, listingId));
}

export async function updateListingSyncError(listingId: number, error: string) {
  await db
    .update(channelListings)
    .set({ syncStatus: "error", syncError: error.slice(0, 500), updatedAt: new Date() })
    .where(eq(channelListings.id, listingId));
}
