// =============================================================================
// Hakediş havuzu / escrow (satıcı komisyon ve ödeme politikası §2, §3, §6)
// =============================================================================
// Ürün bedeli platformun havuz hesabında tutulur. Bir kalemin kazancı ancak
// (1) kalem teslim edildiğinde, (2) teslimden itibaren 14 günlük cayma süresi
// geçtiğinde ve (3) o kalem için açık bir iade talebi ya da müşterinin bu
// mağaza hakkında bekleyen bir şikâyeti yoksa ödenebilir bakiyeye
// (vendors.wallet_balance) aktarılır. Yalnız sorunlu kalemlerin parası
// dondurulur; geri kalanı serbest bırakılır.
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../db/client";
import { categories, orderItems, orders, products, vendorEarnings, vendors } from "../../db/schema/index";
import { formatKurus, toKurus } from "../accounting/accounting-money";
import { frozenCommissionRate, resolveCommissionRate } from "./commission";
import { openAdjustmentsTotal } from "./vendor-adjustments";
import { calculateEarning, earningGrossBase } from "./vendor-orders.service";

export const ESCROW_HOLD_DAYS = 14;
export const ESCROW_HOLD_MS = ESCROW_HOLD_DAYS * 24 * 60 * 60 * 1000;
export const OPEN_REFUND_STATUSES = ["pending", "approved", "item_received", "refunding"] as const;

// Kalemi donduran durumlar: açık iade talebi ya da müşterinin bu mağaza
// hakkında incelenmemiş şikâyeti (şikâyet kalem değil mağaza düzeyinde).
// Alt sorgularda tam nitelikli sütun adları kullanılır (bkz. lib/sql-helpers.ts).
export const itemHasOpenDisputeSql = sql`(
  EXISTS (
    SELECT 1 FROM "order_refunds" r
    WHERE r.order_item_id = "order_items"."id"
      AND r.status IN ('pending', 'approved', 'item_received', 'refunding')
  )
  OR EXISTS (
    SELECT 1 FROM "vendor_complaints" vc
    WHERE vc.vendor_id = "order_items"."vendor_id"
      AND vc.customer_id = "orders"."customer_id"
      AND vc.status = 'pending'
  )
)`;

// Teslim anı: eski kalemlerde delivered_at yoksa kazancın oluştuğu an.
const deliveredAtSql = sql`COALESCE("order_items"."delivered_at", "vendor_earnings"."created_at")`;

export function escrowReleaseAt(deliveredAt: Date): Date {
  return new Date(deliveredAt.getTime() + ESCROW_HOLD_MS);
}

// Süresi dolan ve uyuşmazlığı olmayan kazançları serbest bırakır. Satıcı
// bazında tek transaction: kazanç satırları kilitlenir (SKIP LOCKED - eşzamanlı
// iki tur aynı satırı iki kez kredilemez), released_at yazılır ve toplam net
// tutar cüzdana eklenir. Döndürür: serbest bırakılan kazanç sayısı.
export async function releaseEligibleEarnings(now = new Date(), batchSize = 500): Promise<number> {
  const cutoff = new Date(now.getTime() - ESCROW_HOLD_MS);
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: vendorEarnings.id, vendorId: vendorEarnings.vendorId, netAmount: vendorEarnings.netAmount })
      .from(vendorEarnings)
      .innerJoin(orderItems, eq(orderItems.id, vendorEarnings.orderItemId))
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(and(
        isNull(vendorEarnings.releasedAt),
        eq(orderItems.vendorStatus, "delivered"),
        lte(deliveredAtSql, cutoff),
        sql`NOT ${itemHasOpenDisputeSql}`,
      ))
      .limit(batchSize)
      .for("update", { of: vendorEarnings, skipLocked: true });
    if (rows.length === 0) return 0;

    const perVendor = new Map<number, bigint>();
    for (const row of rows) {
      perVendor.set(row.vendorId, (perVendor.get(row.vendorId) ?? 0n) + (toKurus(row.netAmount) ?? 0n));
    }
    await tx.update(vendorEarnings).set({ releasedAt: now }).where(inArray(vendorEarnings.id, rows.map((row) => row.id)));
    for (const [vendorId, kurus] of perVendor) {
      if (kurus <= 0n) continue;
      await tx
        .update(vendors)
        .set({ walletBalance: sql`${vendors.walletBalance} + ${formatKurus(kurus)}` })
        .where(eq(vendors.id, vendorId));
    }
    return rows.length;
  });
}

function sumKurus(values: Array<string | null | undefined>): bigint {
  return values.reduce((sum, value) => sum + (toKurus(value ?? "0") ?? 0n), 0n);
}

export interface VendorBalanceBreakdown {
  // Ödenebilir: cüzdan - açık kesintiler (>= 0). Bir sonraki dönemsel ödemede aktarılır.
  payable: string;
  // Cüzdandaki ham tutar (kesintiler mahsup edilmeden önce).
  walletBalance: string;
  // Teslim edildi, 14 günlük cayma süresi dolmadı.
  pendingWithdrawalPeriod: string;
  // Açık iade/şikâyet nedeniyle dondurulmuş kazanç.
  frozen: string;
  // Henüz mahsup edilmemiş kesintiler (ceza, AI bedeli, iade geri alımı).
  openDeductions: string;
  // Ödenmiş ama henüz teslim edilmemiş kalemlerin tahmini net tutarı.
  inTransit: string;
  // Cayma süresi biten ilk kazancın serbest kalacağı an (varsa).
  nextReleaseAt: string | null;
}

export async function getVendorBalanceBreakdown(vendorId: number, now = new Date()): Promise<VendorBalanceBreakdown> {
  const [vendor] = await db
    .select({ walletBalance: vendors.walletBalance, commissionRate: vendors.commissionRate })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1);

  const unreleased = await db
    .select({
      netAmount: vendorEarnings.netAmount,
      deliveredAt: sql<Date>`${deliveredAtSql}`.mapWith((value: string | Date) => new Date(value)),
      disputed: sql<boolean>`${itemHasOpenDisputeSql}`,
    })
    .from(vendorEarnings)
    .innerJoin(orderItems, eq(orderItems.id, vendorEarnings.orderItemId))
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(
      eq(vendorEarnings.vendorId, vendorId),
      isNull(vendorEarnings.releasedAt),
      eq(orderItems.vendorStatus, "delivered"),
    ));

  const pending = unreleased.filter((row) => !row.disputed);
  const frozen = unreleased.filter((row) => row.disputed);
  const nextRelease = pending
    .map((row) => escrowReleaseAt(row.deliveredAt))
    .filter((date) => date.getTime() > now.getTime())
    .sort((a, b) => a.getTime() - b.getTime())[0];

  // Yoldaki kalemler: sipariş anında donmuş komisyon (0090 öncesi kalemlerde
  // kategoriye göre) ve satıcı finansmanlı kampanya payı ile tahmini net
  // (gerçek tutar teslimde vendor_earnings'e yazılır).
  const parentCategories = alias(categories, "parent_categories");
  const inTransitRows = await db
    .select({
      total: orderItems.total,
      campaignDiscount: orderItems.campaignDiscount,
      commissionRate: orderItems.commissionRate,
      categorySlug: categories.slug,
      parentCategorySlug: parentCategories.slug,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .leftJoin(products, eq(products.id, orderItems.productId))
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .leftJoin(parentCategories, eq(parentCategories.id, categories.parentId))
    .where(and(
      eq(orderItems.vendorId, vendorId),
      eq(orders.paymentStatus, "paid"),
      inArray(orderItems.vendorStatus, ["pending", "processing", "shipped"]),
    ));
  const inTransit = inTransitRows.reduce((sum, row) => {
    const rate = frozenCommissionRate(row.commissionRate) ?? resolveCommissionRate({
      vendorOverride: vendor?.commissionRate,
      categorySlug: row.categorySlug,
      parentCategorySlug: row.parentCategorySlug,
    }).rate;
    return sum + (toKurus(calculateEarning(earningGrossBase(row.total, row.campaignDiscount), rate).netAmount) ?? 0n);
  }, 0n);

  const walletKurus = toKurus(vendor?.walletBalance ?? "0") ?? 0n;
  const deductionsKurus = toKurus(await openAdjustmentsTotal(vendorId)) ?? 0n;
  const payableKurus = walletKurus - deductionsKurus;

  return {
    payable: formatKurus(payableKurus > 0n ? payableKurus : 0n),
    walletBalance: formatKurus(walletKurus),
    pendingWithdrawalPeriod: formatKurus(sumKurus(pending.map((row) => row.netAmount))),
    frozen: formatKurus(sumKurus(frozen.map((row) => row.netAmount))),
    openDeductions: formatKurus(deductionsKurus),
    inTransit: formatKurus(inTransit),
    nextReleaseAt: nextRelease ? nextRelease.toISOString() : null,
  };
}

// Kazanç listesinde her satırın escrow durumu.
export type EarningEscrowState = "refunded" | "released" | "frozen" | "pending";

export async function listEarningEscrowStates(vendorId: number) {
  const rows = await db
    .select({
      id: vendorEarnings.id,
      releasedAt: vendorEarnings.releasedAt,
      vendorStatus: orderItems.vendorStatus,
      deliveredAt: sql<Date>`${deliveredAtSql}`.mapWith((value: string | Date) => new Date(value)),
      disputed: sql<boolean>`${itemHasOpenDisputeSql}`,
    })
    .from(vendorEarnings)
    .innerJoin(orderItems, eq(orderItems.id, vendorEarnings.orderItemId))
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(eq(vendorEarnings.vendorId, vendorId));
  return new Map(rows.map((row) => {
    const state: EarningEscrowState = row.vendorStatus === "refunded"
      ? "refunded"
      : row.releasedAt
        ? "released"
        : row.disputed ? "frozen" : "pending";
    return [row.id, { state, releaseAt: state === "pending" ? escrowReleaseAt(row.deliveredAt).toISOString() : null }];
  }));
}

// Hesap kapatma vb. için: serbest bırakılmamış (bekleyen/dondurulmuş) kazanç var mı?
export async function countUnreleasedEarnings(vendorId: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(vendorEarnings)
    .innerJoin(orderItems, eq(orderItems.id, vendorEarnings.orderItemId))
    .where(and(eq(vendorEarnings.vendorId, vendorId), isNull(vendorEarnings.releasedAt), eq(orderItems.vendorStatus, "delivered")));
  return row?.count ?? 0;
}
