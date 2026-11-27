import { createHash, randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/client";
import {
  productImages,
  products,
  productVariants,
  vendorFeedItems,
  vendorFeedSources,
  vendorFeedSyncRuns,
  vendors,
  type MerchantFeedFieldMapping,
} from "../../db/schema/index";
import { slugify } from "../../lib/slugify";
import type { FeedFormat, FeedProvider, NormalizedFeedItem } from "./merchant-feed.types";
import { applyFeedStockDelta } from "./merchant-feed.stock";
import { addFeedWarning, type FeedWarnings } from "./merchant-feed.parser";
import { feedPriceChangePercent, isSuspiciousFeedPriceChange } from "./merchant-feed.pricing";
import { syncProductsToIndexInBackground } from "../catalog/search-index.service";

export type FeedSourceCreate = {
  vendorId: number;
  name: string;
  provider: FeedProvider;
  format: FeedFormat;
  feedHost: string;
  encryptedUrl: string;
  defaultCategoryId: number;
  intervalMinutes: number;
  stockBuffer: number;
  missingGraceRuns: number;
  staleAfterMinutes: number;
  fieldMapping: MerchantFeedFieldMapping;
};

export async function createFeedSource(input: FeedSourceCreate) {
  const [row] = await db.insert(vendorFeedSources).values(input).returning();
  if (!row) throw new Error("Feed kaynağı oluşturulamadı");
  return row;
}

export async function updateFeedSource(vendorId: number, sourceId: number, input: Omit<FeedSourceCreate, "vendorId">) {
  // bkz. listeleme denetimi PL-7: stoğu sıfırlanan ürünlerin arama dokümanı
  // commit sonrası tazelenir (aşağıdaki tüm feed yazma yollarında aynı desen).
  const touchedProductIds = new Set<number>();
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.update(vendorFeedSources).set({
      ...input,
      status: "paused",
      lastEtag: null,
      lastModified: null,
      lastContentHash: null,
      consecutiveFailures: 0,
      lastError: null,
      nextSyncAt: new Date(),
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    }).where(and(
      eq(vendorFeedSources.id, sourceId),
      eq(vendorFeedSources.vendorId, vendorId),
      sql`(${vendorFeedSources.leaseExpiresAt} IS NULL OR ${vendorFeedSources.leaseExpiresAt} <= now())`,
    )).returning();
    if (!row) return null;

    const linkedItems = await tx.select().from(vendorFeedItems)
      .where(and(eq(vendorFeedItems.sourceId, sourceId), eq(vendorFeedItems.active, true)));
    for (const item of linkedItems) {
      if (item.variantId) await tx.update(productVariants).set({ stock: 0 }).where(eq(productVariants.id, item.variantId));
      else await tx.update(products).set({ stock: 0, updatedAt: new Date() }).where(eq(products.id, item.productId));
      touchedProductIds.add(item.productId);
    }
    if (linkedItems.length > 0) {
      await tx.update(vendorFeedItems).set({ active: false, updatedAt: new Date() })
        .where(and(eq(vendorFeedItems.sourceId, sourceId), eq(vendorFeedItems.active, true)));
    }
    return row;
  });
  syncProductsToIndexInBackground(touchedProductIds, `feed ${sourceId} yenileme`);
  return result;
}

export async function listVendorFeedSources(vendorId: number) {
  return db.select({
    id: vendorFeedSources.id,
    name: vendorFeedSources.name,
    provider: vendorFeedSources.provider,
    format: vendorFeedSources.format,
    feedHost: vendorFeedSources.feedHost,
    status: vendorFeedSources.status,
    intervalMinutes: vendorFeedSources.intervalMinutes,
    defaultCategoryId: vendorFeedSources.defaultCategoryId,
    stockBuffer: vendorFeedSources.stockBuffer,
    missingGraceRuns: vendorFeedSources.missingGraceRuns,
    staleAfterMinutes: vendorFeedSources.staleAfterMinutes,
    lastAttemptAt: vendorFeedSources.lastAttemptAt,
    lastSuccessAt: vendorFeedSources.lastSuccessAt,
    nextSyncAt: vendorFeedSources.nextSyncAt,
    consecutiveFailures: vendorFeedSources.consecutiveFailures,
    lastError: vendorFeedSources.lastError,
    createdAt: vendorFeedSources.createdAt,
  }).from(vendorFeedSources).where(eq(vendorFeedSources.vendorId, vendorId)).orderBy(desc(vendorFeedSources.createdAt));
}

export async function listAdminFeedSources() {
  return db.select({
    id: vendorFeedSources.id,
    vendorId: vendorFeedSources.vendorId,
    vendorName: vendors.storeName,
    name: vendorFeedSources.name,
    provider: vendorFeedSources.provider,
    feedHost: vendorFeedSources.feedHost,
    status: vendorFeedSources.status,
    lastAttemptAt: vendorFeedSources.lastAttemptAt,
    lastSuccessAt: vendorFeedSources.lastSuccessAt,
    nextSyncAt: vendorFeedSources.nextSyncAt,
    staleAfterMinutes: vendorFeedSources.staleAfterMinutes,
    consecutiveFailures: vendorFeedSources.consecutiveFailures,
    lastError: vendorFeedSources.lastError,
  }).from(vendorFeedSources).innerJoin(vendors, eq(vendorFeedSources.vendorId, vendors.id)).orderBy(desc(vendorFeedSources.updatedAt));
}

export async function getOwnedFeedSource(vendorId: number, sourceId: number) {
  const [row] = await db.select().from(vendorFeedSources)
    .where(and(eq(vendorFeedSources.id, sourceId), eq(vendorFeedSources.vendorId, vendorId))).limit(1);
  return row ?? null;
}

export async function getFeedSource(sourceId: number) {
  const [row] = await db.select().from(vendorFeedSources).where(eq(vendorFeedSources.id, sourceId)).limit(1);
  return row ?? null;
}

export async function setFeedSourceStatus(vendorId: number, sourceId: number, status: "active" | "paused") {
  const touchedProductIds = new Set<number>();
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.update(vendorFeedSources).set({
      status,
      lastError: status === "active" ? null : undefined,
      consecutiveFailures: status === "active" ? 0 : undefined,
      nextSyncAt: status === "active" ? new Date() : undefined,
      // Duraklatma sonrasi yeniden etkinlestirme her zaman tam govde okumali.
      // Boylece 304 yaniti sifirlanmis stoklari kapali birakmaz.
      lastEtag: null,
      lastModified: null,
      lastContentHash: null,
      updatedAt: new Date(),
    }).where(and(
      eq(vendorFeedSources.id, sourceId),
      eq(vendorFeedSources.vendorId, vendorId),
      sql`(${vendorFeedSources.leaseExpiresAt} IS NULL OR ${vendorFeedSources.leaseExpiresAt} <= now())`,
    )).returning();
    if (!row || status === "active") return row ?? null;

    const linkedItems = await tx.select().from(vendorFeedItems)
      .where(and(eq(vendorFeedItems.sourceId, sourceId), eq(vendorFeedItems.active, true)));
    for (const item of linkedItems) {
      if (item.variantId) await tx.update(productVariants).set({ stock: 0 }).where(eq(productVariants.id, item.variantId));
      else await tx.update(products).set({ stock: 0, updatedAt: new Date() }).where(eq(products.id, item.productId));
      touchedProductIds.add(item.productId);
    }
    if (linkedItems.length > 0) {
      await tx.update(vendorFeedItems).set({ active: false, updatedAt: new Date() })
        .where(and(eq(vendorFeedItems.sourceId, sourceId), eq(vendorFeedItems.active, true)));
    }
    return row;
  });
  syncProductsToIndexInBackground(touchedProductIds, `feed ${sourceId} duraklatma`);
  return result;
}

export async function listFeedRuns(vendorId: number, sourceId: number, limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  return db.select({
    id: vendorFeedSyncRuns.id,
    status: vendorFeedSyncRuns.status,
    httpStatus: vendorFeedSyncRuns.httpStatus,
    itemCount: vendorFeedSyncRuns.itemCount,
    createdCount: vendorFeedSyncRuns.createdCount,
    updatedCount: vendorFeedSyncRuns.updatedCount,
    unchangedCount: vendorFeedSyncRuns.unchangedCount,
    deactivatedCount: vendorFeedSyncRuns.deactivatedCount,
    error: vendorFeedSyncRuns.error,
    startedAt: vendorFeedSyncRuns.startedAt,
    finishedAt: vendorFeedSyncRuns.finishedAt,
  }).from(vendorFeedSyncRuns)
    .innerJoin(vendorFeedSources, eq(vendorFeedSyncRuns.sourceId, vendorFeedSources.id))
    .where(and(eq(vendorFeedSources.vendorId, vendorId), eq(vendorFeedSources.id, sourceId)))
    .orderBy(desc(vendorFeedSyncRuns.startedAt)).limit(safeLimit);
}

export async function listAdminFeedRuns(sourceId: number, limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  return db.select({
    id: vendorFeedSyncRuns.id,
    status: vendorFeedSyncRuns.status,
    httpStatus: vendorFeedSyncRuns.httpStatus,
    itemCount: vendorFeedSyncRuns.itemCount,
    createdCount: vendorFeedSyncRuns.createdCount,
    updatedCount: vendorFeedSyncRuns.updatedCount,
    unchangedCount: vendorFeedSyncRuns.unchangedCount,
    deactivatedCount: vendorFeedSyncRuns.deactivatedCount,
    error: vendorFeedSyncRuns.error,
    startedAt: vendorFeedSyncRuns.startedAt,
    finishedAt: vendorFeedSyncRuns.finishedAt,
  }).from(vendorFeedSyncRuns)
    .where(eq(vendorFeedSyncRuns.sourceId, sourceId))
    .orderBy(desc(vendorFeedSyncRuns.startedAt)).limit(safeLimit);
}

export async function createFeedRun(sourceId: number) {
  const [row] = await db.insert(vendorFeedSyncRuns).values({ sourceId, status: "running" }).returning({ id: vendorFeedSyncRuns.id });
  if (!row) throw new Error("Feed çalışma kaydı oluşturulamadı");
  return row.id;
}

export type FeedRunSummary = {
  status: "success" | "unchanged" | "error" | "rejected";
  httpStatus?: number;
  contentHash?: string;
  itemCount?: number;
  createdCount?: number;
  updatedCount?: number;
  unchangedCount?: number;
  deactivatedCount?: number;
  error?: string;
};

export async function finishFeedRun(runId: number, summary: FeedRunSummary) {
  await db.update(vendorFeedSyncRuns).set({
    ...summary,
    error: summary.error?.slice(0, 1000),
    finishedAt: new Date(),
  }).where(eq(vendorFeedSyncRuns.id, runId));
}

export async function claimDueFeedSources(limit = 2, leaseMs = 600_000) {
  const safeLimit = Math.max(1, Math.min(10, Math.trunc(limit)));
  const safeLeaseMs = Math.max(60_000, Math.min(10 * 60_000, Math.trunc(leaseMs)));
  const leaseToken = randomUUID();
  return db.transaction(async (tx) => {
    const claimed = await tx.execute(sql<{ id: number }>`
      WITH candidates AS (
        SELECT source.id
        FROM ${vendorFeedSources} AS source
        /* bkz. satıcı arka uç denetimi VB-16: askıya alınmış/kapanmış
           mağazanın feed'i zamanlayıcı tarafından çekilmeye devam etmesin. */
        INNER JOIN ${vendors} AS vendor ON vendor.id = source.vendor_id
        WHERE source.status = 'active'
          AND vendor.status = 'active'
          AND source.next_sync_at <= now()
          AND (source.lease_expires_at IS NULL OR source.lease_expires_at <= now())
        ORDER BY source.next_sync_at, source.id
        FOR UPDATE OF source SKIP LOCKED
        LIMIT ${safeLimit}
      )
      UPDATE ${vendorFeedSources} AS target
      SET lease_token = ${leaseToken},
          lease_expires_at = now() + (${safeLeaseMs} * interval '1 millisecond'),
          last_attempt_at = now(),
          updated_at = now()
      FROM candidates
      WHERE target.id = candidates.id
      RETURNING target.id
    `);
    const ids = claimed.rows.map((row) => Number(row.id));
    if (ids.length === 0) return [];
    return tx.select().from(vendorFeedSources).where(inArray(vendorFeedSources.id, ids)).orderBy(vendorFeedSources.id);
  });
}

export async function claimOwnedFeedSource(vendorId: number, sourceId: number, leaseMs = 600_000) {
  const token = randomUUID();
  const now = new Date();
  const [row] = await db.update(vendorFeedSources).set({
    leaseToken: token,
    leaseExpiresAt: new Date(now.getTime() + leaseMs),
    lastAttemptAt: now,
    updatedAt: now,
  }).where(and(
    eq(vendorFeedSources.id, sourceId),
    eq(vendorFeedSources.vendorId, vendorId),
    sql`${vendorFeedSources.status} <> 'paused'`,
    sql`(${vendorFeedSources.leaseExpiresAt} IS NULL OR ${vendorFeedSources.leaseExpiresAt} <= now())`,
  )).returning();
  return row ?? null;
}

export async function markFeedSourceSuccess(
  sourceId: number,
  leaseToken: string,
  input: { status: string; etag?: string; lastModified?: string; contentHash?: string; nextSyncAt: Date },
) {
  const [row] = await db.update(vendorFeedSources).set({
    status: input.status === "paused" ? "paused" : "active",
    lastEtag: input.etag,
    lastModified: input.lastModified,
    lastContentHash: input.contentHash,
    lastSuccessAt: new Date(),
    consecutiveFailures: 0,
    lastError: null,
    nextSyncAt: input.nextSyncAt,
    leaseToken: null,
    leaseExpiresAt: null,
    updatedAt: new Date(),
  }).where(and(eq(vendorFeedSources.id, sourceId), eq(vendorFeedSources.leaseToken, leaseToken))).returning({ id: vendorFeedSources.id });
  return Boolean(row);
}

export async function markFeedSourceFailure(
  sourceId: number,
  leaseToken: string,
  input: { previousStatus: string; error: string; nextAttemptAt: Date; permanent: boolean; resetContentHash?: boolean },
) {
  const [row] = await db.update(vendorFeedSources).set({
    status: input.previousStatus === "paused" ? "paused" : input.permanent ? "error" : "active",
    consecutiveFailures: sql`${vendorFeedSources.consecutiveFailures} + 1`,
    lastError: input.error.slice(0, 1000),
    lastEtag: input.resetContentHash ? null : undefined,
    lastModified: input.resetContentHash ? null : undefined,
    lastContentHash: input.resetContentHash ? null : undefined,
    nextSyncAt: input.nextAttemptAt,
    leaseToken: null,
    leaseExpiresAt: null,
    updatedAt: new Date(),
  }).where(and(eq(vendorFeedSources.id, sourceId), eq(vendorFeedSources.leaseToken, leaseToken))).returning({ id: vendorFeedSources.id });
  return Boolean(row);
}

export async function countActiveFeedItems(sourceId: number): Promise<number> {
  const [row] = await db.select({ value: count() }).from(vendorFeedItems)
    .where(and(eq(vendorFeedItems.sourceId, sourceId), eq(vendorFeedItems.active, true)));
  return Number(row?.value ?? 0);
}

function feedSku(vendorId: number, sourceId: number, item: NormalizedFeedItem): string {
  const readable = (item.sku ?? item.barcode ?? item.externalKey).toLocaleUpperCase("tr-TR")
    .replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "ITEM";
  const suffix = createHash("sha256").update(item.externalKey).digest("hex").slice(0, 10).toUpperCase();
  return `FEED-${vendorId}-${sourceId}-${readable}-${suffix}`;
}

function exposedStock(item: NormalizedFeedItem, buffer: number): number {
  return item.available ? Math.max(0, Math.floor(item.stock) - buffer) : 0;
}

export async function applyFeedItems(source: typeof vendorFeedSources.$inferSelect, items: NormalizedFeedItem[]) {
  // bkz. listeleme denetimi PL-7: feed fiyat/ad/stok güncellemeleri arama
  // dokümanını tazelemiyordu (sıralı/filtreli listede eski fiyat görünürken
  // ödeme yeni fiyattan alınıyordu). Değişmeyen satırlar hariç dokunulan
  // ürünler commit sonrası partiler halinde senkronlanır.
  const touchedProductIds = new Set<number>();
  const result = await db.transaction(async (tx) => {
    if (!source.leaseToken) throw new Error("Feed ürünleri geçerli lease olmadan uygulanamaz");
    // Lease yalnız claim anında değil, katalog transaction'ı içinde de doğrulanır.
    // Kaynak satır kilidi transaction bitene kadar başka worker'ın lease almasını,
    // URL yenilemesini veya kaynağı durdurmasını engeller.
    const [leasedSource] = await tx.select({ id: vendorFeedSources.id }).from(vendorFeedSources)
      .where(and(eq(vendorFeedSources.id, source.id), eq(vendorFeedSources.leaseToken, source.leaseToken)))
      .for("update").limit(1);
    if (!leasedSource) throw new Error("Feed lease süresi doldu veya başka worker tarafından devralındı");
    const feedRows = await tx.select().from(vendorFeedItems)
      .where(eq(vendorFeedItems.sourceId, source.id));
    // Checkout varyant satırlarını, ardından ürün satırlarını artan kimlik
    // sırasıyla güncelliyor. Aynı kilit sırasını kullanmak deadlock riskini
    // azaltır; FOR UPDATE sonrası okunan stok da eşzamanlı satışı ezmez.
    const variantIds = [...new Set(feedRows.flatMap((row) => row.variantId ? [row.variantId] : []))].sort((a, b) => a - b);
    const productIds = [...new Set(feedRows.map((row) => row.productId))].sort((a, b) => a - b);
    const variantRows = variantIds.length > 0
      ? await tx.select({ id: productVariants.id, stock: productVariants.stock, priceOverride: productVariants.priceOverride }).from(productVariants)
          .where(inArray(productVariants.id, variantIds)).orderBy(asc(productVariants.id)).for("update")
      : [];
    const productRows = productIds.length > 0
      ? await tx.select({ id: products.id, stock: products.stock, basePrice: products.basePrice, status: products.status }).from(products)
          .where(and(inArray(products.id, productIds), eq(products.vendorId, source.vendorId)))
          .orderBy(asc(products.id)).for("update")
      : [];
    const variantStocks = new Map(variantRows.map((row) => [row.id, row.stock]));
    const productStocks = new Map(productRows.map((row) => [row.id, row.stock]));
    // bkz. listeleme denetimi PL-14: fiyat sıçrama koruması için mevcut fiyatlar.
    const variantPrices = new Map(variantRows.map((row) => [row.id, row.priceOverride]));
    const productPricing = new Map(productRows.map((row) => [row.id, { basePrice: row.basePrice, status: row.status }]));
    const priceHolds: FeedWarnings = { messages: [], total: 0 };
    let newPriceHolds = 0;
    const existing = feedRows.map((row) => {
      const currentStock = row.variantId ? variantStocks.get(row.variantId) : productStocks.get(row.productId);
      if (currentStock === undefined) throw new Error("Feed ürün bağlantısı bulunamadı veya satıcı sahipliği değişti");
      return { ...row, currentStock };
    });
    const byExternal = new Map(existing.map((row) => [row.externalKey, row]));
    const groupProducts = new Map(existing.filter((row) => row.groupKey).map((row) => [row.groupKey!, row.productId]));
    const seen = new Set<string>();
    let createdCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    let deactivatedCount = 0;

    for (const item of items) {
      seen.add(item.externalKey);
      const stock = exposedStock(item, source.stockBuffer);
      const current = byExternal.get(item.externalKey);
      if (current) {
        // Kaynak stogu 10 iken Gulum Salim'da 1 satis olduysa yerel stok 9'dur.
        // Feed sonraki turda hala 10 diyorsa 10'a resetlemek yerine delta=0
        // uygulanir ve 9 korunur. Kaynak 8'e dustuyse delta=-2 -> yerel 7.
        const targetStock = applyFeedStockDelta(current.currentStock, current.sourceStock, stock, current.active);
        // bkz. listeleme denetimi PL-14: AKTİF üründe %50'den büyük fiyat
        // değişimi uygulanmaz (eski fiyat + eski "üstü çizili" fiyat korunur).
        // Varyant satırında kıyas o varyantın kendi fiyatıyla yapılır; aynı
        // gruptaki farklı beden fiyatları birbirini tetiklemesin.
        const pricing = productPricing.get(current.productId);
        const currentPrice = Number(
          (current.variantId ? variantPrices.get(current.variantId) : null) ?? pricing?.basePrice ?? item.price,
        );
        const holdPrice = pricing?.status === "active" && isSuspiciousFeedPriceChange(currentPrice, Number(item.price));
        if (holdPrice) {
          addFeedWarning(
            priceHolds,
            `${item.externalKey}: fiyat ${currentPrice.toFixed(2)} → ${item.price} (%${feedPriceChangePercent(currentPrice, Number(item.price))}) aktif üründe uygulanmadı`,
          );
          // dataHash değiştiyse bu sıçrama ilk kez görülüyor - satıcıya yalnız
          // o zaman bildirim gider (her saatlik turda tekrar edilmez).
          if (current.dataHash !== item.dataHash) newPriceHolds++;
        }
        await tx.update(products).set({
          name: item.name,
          description: item.description,
          brand: item.brand,
          ...(holdPrice
            ? {}
            : {
                basePrice: item.price,
                // bkz. listeleme denetimi PL-5: feed eski fiyatı (sale_price) artık
                // vermiyorsa indirim kalkar - undefined yazılmadığı için bayat eski
                // fiyat güncel fiyatın altında kalıyordu.
                compareAtPrice: item.compareAtPrice ?? null,
              }),
          ...(current.variantId ? {} : { stock: targetStock }),
          updatedAt: new Date(),
        }).where(and(eq(products.id, current.productId), eq(products.vendorId, source.vendorId)));
        if (!holdPrice && pricing) pricing.basePrice = item.price;
        if (current.variantId) {
          await tx.update(productVariants).set({
            size: item.size,
            color: item.color,
            ...(holdPrice ? {} : { priceOverride: item.price }),
            stock: targetStock,
          }).where(eq(productVariants.id, current.variantId));
        }
        if (item.imageUrl) {
          const [hasImage] = await tx.select({ id: productImages.id }).from(productImages)
            .where(and(eq(productImages.productId, current.productId), eq(productImages.url, item.imageUrl))).limit(1);
          if (!hasImage) {
            const [anyImage] = await tx.select({ id: productImages.id }).from(productImages)
              .where(eq(productImages.productId, current.productId)).limit(1);
            await tx.insert(productImages).values({ productId: current.productId, url: item.imageUrl, isPrimary: !anyImage, sortOrder: 0 });
          }
        }
        await tx.update(vendorFeedItems).set({
          groupKey: item.groupKey,
          dataHash: item.dataHash,
          sourceStock: stock,
          missingRuns: 0,
          active: true,
          lastSeenAt: new Date(),
          updatedAt: new Date(),
        }).where(eq(vendorFeedItems.id, current.id));
        if (current.dataHash === item.dataHash && current.active) unchangedCount++;
        else {
          updatedCount++;
          touchedProductIds.add(current.productId);
        }
        continue;
      }

      let productId = item.groupKey ? groupProducts.get(item.groupKey) : undefined;
      let variantId: number | null = null;
      if (!productId) {
        const slugSuffix = createHash("sha256").update(`${source.id}:${item.groupKey ?? item.externalKey}`).digest("hex").slice(0, 10);
        const [product] = await tx.insert(products).values({
          vendorId: source.vendorId,
          categoryId: source.defaultCategoryId,
          name: item.name,
          slug: `${slugify(item.name).slice(0, 120) || "urun"}-${slugSuffix}`,
          description: item.description,
          brand: item.brand,
          basePrice: item.price,
          compareAtPrice: item.compareAtPrice,
          stock: item.groupKey || item.sku || item.size || item.color ? 0 : stock,
          // bkz. listeleme denetimi PL-15: feed yalnız kurumsal satıcılara açık
          // (yeni ürün); düzenleme formu durum seçilmeden kaydetmediği için
          // toplu yükleme ile aynı varsayılan verilir.
          condition: "new_with_tags",
          status: "draft",
          fingerprint: createHash("sha256").update(`feed:${source.id}:${item.groupKey ?? item.externalKey}`).digest("hex"),
        }).returning({ id: products.id });
        if (!product) throw new Error("Feed ürünü oluşturulamadı");
        productId = product.id;
        if (item.groupKey) groupProducts.set(item.groupKey, productId);
      }
      if (item.groupKey || item.sku || item.size || item.color) {
        const [variant] = await tx.insert(productVariants).values({
          productId,
          sku: feedSku(source.vendorId, source.id, item),
          size: item.size,
          color: item.color,
          priceOverride: item.price,
          stock,
        }).returning({ id: productVariants.id });
        if (!variant) throw new Error("Feed varyantı oluşturulamadı");
        variantId = variant.id;
      }
      if (item.imageUrl) {
        const [anyImage] = await tx.select({ id: productImages.id }).from(productImages).where(eq(productImages.productId, productId)).limit(1);
        if (!anyImage) await tx.insert(productImages).values({ productId, url: item.imageUrl, isPrimary: true, sortOrder: 0 });
      }
      await tx.insert(vendorFeedItems).values({
        sourceId: source.id,
        externalKey: item.externalKey,
        groupKey: item.groupKey,
        productId,
        variantId,
        dataHash: item.dataHash,
        sourceStock: stock,
      });
      createdCount++;
      // Yeni ürün taslaktır (görünmez doküman); mevcut gruba eklenen beden ise
      // canlı ürünün beden/stok filtrelerini değiştirir.
      touchedProductIds.add(productId);
    }

    for (const row of existing) {
      if (seen.has(row.externalKey)) continue;
      const missingRuns = row.missingRuns + 1;
      const deactivate = row.active && missingRuns >= source.missingGraceRuns;
      await tx.update(vendorFeedItems).set({
        missingRuns,
        active: deactivate ? false : row.active,
        updatedAt: new Date(),
      }).where(eq(vendorFeedItems.id, row.id));
      if (deactivate) {
        if (row.variantId) await tx.update(productVariants).set({ stock: 0 }).where(eq(productVariants.id, row.variantId));
        else await tx.update(products).set({ stock: 0, updatedAt: new Date() }).where(eq(products.id, row.productId));
        deactivatedCount++;
        touchedProductIds.add(row.productId);
      }
    }

    return { createdCount, updatedCount, unchangedCount, deactivatedCount, priceHolds, newPriceHolds };
  });
  syncProductsToIndexInBackground(touchedProductIds, `feed ${source.id} senkron`);
  return result;
}

export async function zeroAllSourceStocks(sourceId: number, leaseToken: string): Promise<number> {
  const touchedProductIds = new Set<number>();
  const zeroed = await db.transaction(async (tx) => {
    const [leasedSource] = await tx.select({ id: vendorFeedSources.id }).from(vendorFeedSources)
      .where(and(eq(vendorFeedSources.id, sourceId), eq(vendorFeedSources.leaseToken, leaseToken)))
      .for("update").limit(1);
    if (!leasedSource) return 0;
    const rows = await tx.select().from(vendorFeedItems)
      .where(and(eq(vendorFeedItems.sourceId, sourceId), eq(vendorFeedItems.active, true)));
    for (const row of rows) {
      if (row.variantId) await tx.update(productVariants).set({ stock: 0 }).where(eq(productVariants.id, row.variantId));
      else await tx.update(products).set({ stock: 0, updatedAt: new Date() }).where(eq(products.id, row.productId));
      touchedProductIds.add(row.productId);
    }
    if (rows.length > 0) {
      await tx.update(vendorFeedItems).set({ active: false, updatedAt: new Date() })
        .where(and(eq(vendorFeedItems.sourceId, sourceId), eq(vendorFeedItems.active, true)));
    }
    return rows.length;
  });
  // bkz. listeleme denetimi PL-7
  syncProductsToIndexInBackground(touchedProductIds, `feed ${sourceId} stok sıfırlama`);
  return zeroed;
}
