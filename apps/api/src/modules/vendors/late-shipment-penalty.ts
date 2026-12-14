// =============================================================================
// Geç kargo cezası (satıcı sözleşmesi §9; kullanıcı kararı 2026-11-30)
// =============================================================================
// Ödenmiş bir kalem, ödemeden (orders.paid_at) itibaren 48 İŞ SAATİ içinde
// kargoya verilmezse (order_items.shipped_at - satıcı takip numarasıyla
// "kargoya verildi" yaptığında yazılır) kalemin ödenen tutarının %25'i bir
// kez ceza olarak kesinti defterine yazılır. Hafta sonu ve resmi tatiller
// sayılmaz (bkz. business-hours.ts). Sipariş İPTAL EDİLMEZ, akış devam eder.
// Kalem başına tek ceza: vendor_adjustments üzerindeki kısmi benzersiz indeks
// (iptal edilmemiş late_shipment_penalty) ikinci kaydı reddeder.
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orders } from "../../db/schema/index";
import { env } from "../../config/env";
import { isUniqueViolation } from "../../lib/pg-errors";
import { formatKurus, toKurus } from "../accounting/accounting-money";
import { createNotification } from "../notifications/notifications.repository";
import { lateShipmentDeadline } from "./business-hours";
import { recordVendorAdjustmentTx } from "./vendor-adjustments";

export const LATE_SHIPMENT_PENALTY_PERCENT = 25;
// Kural yürürlüğe girmeden önce ödenmiş siparişlere geriye dönük ceza yazılmaz.
export const DEFAULT_LATE_SHIPMENT_PENALTY_EFFECTIVE_FROM = new Date("2026-12-01T00:00:00+03:00");
const LOOKBACK_MS = 60 * 24 * 60 * 60 * 1000;
const MIN_ELAPSED_MS = 48 * 60 * 60 * 1000; // 48 iş saati en az 48 takvim saatidir

export function latePenaltyAmount(paidAmount: string | null, total: string): string {
  const base = toKurus(paidAmount ?? total) ?? toKurus(total) ?? 0n;
  return formatKurus((base * BigInt(LATE_SHIPMENT_PENALTY_PERCENT) + 50n) / 100n);
}

export interface LatePenaltyCandidate {
  paidAt: Date;
  shippedAt: Date | null;
}

// SAF: kalem şu an (now) itibarıyla geç mi?
export function isShipmentLate(candidate: LatePenaltyCandidate, now: Date): boolean {
  const deadline = lateShipmentDeadline(candidate.paidAt);
  if (now.getTime() <= deadline.getTime()) return false;
  return candidate.shippedAt === null || candidate.shippedAt.getTime() > deadline.getTime();
}

function formatIstanbul(date: Date): string {
  return date.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" });
}

export async function applyLateShipmentPenalties(now = new Date(), limit = 200) {
  const effectiveFrom = env.LATE_SHIPMENT_PENALTY_EFFECTIVE_FROM ?? DEFAULT_LATE_SHIPMENT_PENALTY_EFFECTIVE_FROM;
  const lowerBound = new Date(Math.max(effectiveFrom.getTime(), now.getTime() - LOOKBACK_MS));
  const rows = await db
    .select({
      id: orderItems.id,
      vendorId: orderItems.vendorId,
      orderNumber: orders.orderNumber,
      productName: orderItems.productNameSnapshot,
      total: orderItems.total,
      paidAmount: orderItems.paidAmount,
      shippedAt: orderItems.shippedAt,
      paidAt: orders.paidAt,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(
      eq(orders.paymentStatus, "paid"),
      gte(orders.paidAt, lowerBound),
      lte(orders.paidAt, new Date(now.getTime() - MIN_ELAPSED_MS)),
      // İptal/iade edilen kalemler cezalandırılmaz (iptal ayrı süreç).
      inArray(orderItems.vendorStatus, ["pending", "processing", "shipped", "delivered"]),
      sql`NOT EXISTS (
        SELECT 1 FROM "vendor_adjustments" va
        WHERE va.order_item_id = "order_items"."id"
          AND va.kind = 'late_shipment_penalty'
          AND va.status <> 'reversed'
      )`,
    ))
    .limit(limit);

  let applied = 0;
  for (const row of rows) {
    if (!row.paidAt) continue;
    if (!isShipmentLate({ paidAt: row.paidAt, shippedAt: row.shippedAt }, now)) continue;
    const deadline = lateShipmentDeadline(row.paidAt);
    const amount = latePenaltyAmount(row.paidAmount, row.total);
    if ((toKurus(amount) ?? 0n) <= 0n) continue;
    try {
      await db.transaction((tx) => recordVendorAdjustmentTx(tx, {
        vendorId: row.vendorId,
        kind: "late_shipment_penalty",
        amount,
        orderItemId: row.id,
        refType: "order_item",
        refId: String(row.id),
        reason: `#${row.orderNumber} "${row.productName}" 48 iş saati içinde kargoya verilmedi (son tarih ${formatIstanbul(deadline)}). Kalem tutarının %${LATE_SHIPMENT_PENALTY_PERCENT}'i.`,
      }));
    } catch (error) {
      if (isUniqueViolation(error)) continue;
      throw error;
    }
    applied++;
    await createNotification(
      row.vendorId,
      "late_shipment_penalty",
      "Geç Kargo Cezası",
      `#${row.orderNumber} siparişindeki "${row.productName}" 48 iş saati içinde kargoya verilmediği için ${Number(amount).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺ ceza bir sonraki hakedişinizden düşülecek. Sipariş iptal edilmedi; lütfen en kısa sürede kargolayın.`,
      "/satici/panel/siparisler",
    ).catch(() => undefined);
  }
  return { checked: rows.length, applied };
}

// Satıcı panelinde gösterilen son kargolama tarihi.
export function shipByDeadline(paidAt: Date | null): string | null {
  return paidAt ? lateShipmentDeadline(paidAt).toISOString() : null;
}
