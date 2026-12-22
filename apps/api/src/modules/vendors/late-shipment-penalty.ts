// =============================================================================
// Geç kargo cezası (satıcı sözleşmesi §9; kullanıcı kararı 2026-11-30)
// =============================================================================
// Ödenmiş bir kalem, ödemeden (orders.paid_at) itibaren 48 İŞ SAATİ içinde
// kargoya verilmezse (order_items.shipped_at - satıcı takip numarasıyla
// "kargoya verildi" yaptığında yazılır; PTT'ye kayıtlı gönderide PTT'nin
// paketi teslim aldığı an daha erkense o esas alınır, bkz. effectiveShippedAt)
// kalemin satış değerinin (kalem toplamı - satıcı kampanya payı; kargo/kupon
// hariç) %25'i bir
// kez ceza olarak kesinti defterine yazılır. Hafta sonu ve resmi tatiller
// sayılmaz (bkz. business-hours.ts). Sipariş İPTAL EDİLMEZ, akış devam eder.
// Kalem başına tek ceza: vendor_adjustments üzerindeki kısmi benzersiz indeks
// (iptal edilmemiş late_shipment_penalty) ikinci kaydı reddeder.
import { and, asc, eq, gt, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orders, shipments } from "../../db/schema/index";
import { env } from "../../config/env";
import { isUniqueViolation } from "../../lib/pg-errors";
import { formatKurus, toKurus, vendorSaleValue } from "../accounting/accounting-money";
import { createNotification } from "../notifications/notifications.repository";
import { pttHandoverDate } from "../orders/delivery-rules";
import type { PttTrackingEvent } from "../shipping/ptt.client";
import { lateShipmentDeadline } from "./business-hours";
import { recordVendorAdjustmentTx } from "./vendor-adjustments";
import { findVendorCampaignDiscount } from "./vendor-sale-value";

export const LATE_SHIPMENT_PENALTY_PERCENT = 25;
// Kural yürürlüğe girmeden önce ödenmiş siparişlere geriye dönük ceza yazılmaz.
export const DEFAULT_LATE_SHIPMENT_PENALTY_EFFECTIVE_FROM = new Date("2026-12-01T00:00:00+03:00");
const LOOKBACK_MS = 60 * 24 * 60 * 60 * 1000;
const MIN_ELAPSED_MS = 48 * 60 * 60 * 1000; // 48 iş saati en az 48 takvim saatidir

// Taban = satıcının satış değeri (kalem toplamı - satıcı finansmanlı kampanya
// payı, bkz. accounting-money.ts vendorSaleValue). Kargo ücreti (eski v1
// sepette paid_amount'a karışıyordu) ve platformun karşıladığı kupon/kampanya
// indirimi cezayı değiştirmez. Yarım kuruş yukarı yuvarlanır.
export function latePenaltyAmount(total: string, vendorFundedCampaignDiscount: string | null | undefined): string {
  const base = toKurus(vendorSaleValue(total, vendorFundedCampaignDiscount)) ?? 0n;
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

// Kalemin kargoya verildiği an: satıcının "Kargoya verildi" tıklaması
// (order_items.shipped_at) ile, gönderi PTT'ye kayıtlıysa PTT'nin paketi
// teslim aldığı an (ilk kabul hareketi, bkz. delivery-rules.ts
// pttHandoverDate) hangisi ÖNCEYSE o. Satıcı paketi zamanında PTT'ye verip
// sisteme geç işlediyse ya da hiç işlemediyse ceza PTT kaydına göre yazılır.
export function effectiveShippedAt(input: {
  shippedAt: Date | null;
  shipmentProvider?: string | null;
  providerEvents?: unknown;
}, now: Date): Date | null {
  const events = input.shipmentProvider === "ptt" && Array.isArray(input.providerEvents)
    ? (input.providerEvents as PttTrackingEvent[])
    : null;
  const handedOverAt = events && events.length > 0 ? pttHandoverDate(events, now) : null;
  if (!handedOverAt) return input.shippedAt;
  if (!input.shippedAt) return handedOverAt;
  return handedOverAt.getTime() < input.shippedAt.getTime() ? handedOverAt : input.shippedAt;
}

function formatIstanbul(date: Date): string {
  return date.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" });
}

// SAF: ceza kaydının gerekçesi ve satıcı bildirimi. Taban "kalem tutarı"
// değil satış değeridir (kalem tutarı - satıcı kampanya payı, bkz.
// latePenaltyAmount). Kargoya geç verilmiş kaleme "kargolayın" denmez.
export function latePenaltyTexts(input: {
  orderNumber: string;
  productName: string;
  deadline: Date;
  amount: string;
  shippedLate: boolean;
}): { reason: string; notification: string } {
  const deadline = formatIstanbul(input.deadline);
  const amount = `${Number(input.amount).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺`;
  const base = `satış değerinin (ürün tutarı - satıcı kampanya payı) %${LATE_SHIPMENT_PENALTY_PERCENT}'i`;
  const reason = input.shippedLate
    ? `#${input.orderNumber} "${input.productName}" 48 iş saati içinde kargoya verilmedi, geç kargolandı (son tarih ${deadline}). Ceza: ${base}.`
    : `#${input.orderNumber} "${input.productName}" 48 iş saati içinde kargoya verilmedi (son tarih ${deadline}). Ceza: ${base}.`;
  const notification = input.shippedLate
    ? `#${input.orderNumber} siparişindeki "${input.productName}" son kargolama tarihinden (${deadline}) sonra kargoya verildiği için ${amount} ceza (${base}) bir sonraki hakedişinizden düşülecek.`
    : `#${input.orderNumber} siparişindeki "${input.productName}" 48 iş saati içinde (son tarih ${deadline}) kargoya verilmediği için ${amount} ceza (${base}) bir sonraki hakedişinizden düşülecek. Sipariş iptal edilmedi; lütfen en kısa sürede kargolayın.`;
  return { reason, notification };
}

// Aday kalemler SQL'de daraltılır: zaten cezalandırılmış kalemler ve ödemeden
// sonraki 48 TAKVİM saati içinde kargolananlar (48 iş saati >= 48 takvim saati
// olduğundan bunlar kesin zamanında) hiç okunmaz. Kesin son tarih hafta sonu
// ve resmi tatillere bağlı olduğu için JS'te (isShipmentLate) kontrol edilir.
// Eskiden sırasız ilk 200 satır okunuyordu; zamanında kargolanmış kalemler
// geç olanları dışarıda bırakabiliyordu. Artık id sırasıyla (keyset) her turda
// tüm adaylar sayfa sayfa taranır. Kalem başına tek ceza: NOT EXISTS + kısmi
// benzersiz indeks.
export async function applyLateShipmentPenalties(now = new Date(), batchSize = 200) {
  const effectiveFrom = env.LATE_SHIPMENT_PENALTY_EFFECTIVE_FROM ?? DEFAULT_LATE_SHIPMENT_PENALTY_EFFECTIVE_FROM;
  const lowerBound = new Date(Math.max(effectiveFrom.getTime(), now.getTime() - LOOKBACK_MS));
  let checked = 0;
  let applied = 0;
  let afterId = 0;
  for (;;) {
    const rows = await findLatePenaltyCandidates(lowerBound, now, afterId, batchSize);
    checked += rows.length;
    for (const row of rows) {
      if (await applyLatePenaltyToRow(row, now)) applied++;
    }
    const last = rows[rows.length - 1];
    if (!last || rows.length < batchSize) break;
    afterId = last.id;
  }
  return { checked, applied };
}

function findLatePenaltyCandidates(lowerBound: Date, now: Date, afterId: number, batchSize: number) {
  return db
    .select({
      id: orderItems.id,
      vendorId: orderItems.vendorId,
      orderNumber: orders.orderNumber,
      productName: orderItems.productNameSnapshot,
      total: orderItems.total,
      paidAmount: orderItems.paidAmount,
      shippedAt: orderItems.shippedAt,
      paidAt: orders.paidAt,
      // PTT kabul anı (effectiveShippedAt) için.
      shipmentProvider: shipments.provider,
      providerEvents: shipments.providerEvents,
      inPttPackage: orderItems.inPttPackage,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .leftJoin(shipments, eq(shipments.id, orderItems.shipmentId))
    .where(and(
      eq(orders.paymentStatus, "paid"),
      gte(orders.paidAt, lowerBound),
      lte(orders.paidAt, new Date(now.getTime() - MIN_ELAPSED_MS)),
      // İptal/iade edilen kalemler cezalandırılmaz (iptal ayrı süreç).
      inArray(orderItems.vendorStatus, ["pending", "processing", "shipped", "delivered"]),
      // 48 takvim saati içinde kargolanan kalem son tarihten önce kargolanmıştır
      // (MIN_ELAPSED_MS ile aynı 48 saat). PTT kabul anı yalnız daha ERKEN
      // bir an verebildiği için bu ön eleme PTT verisiyle de geçerlidir;
      // kalan adaylarda kesin an JS'te (effectiveShippedAt) hesaplanır.
      sql`(${orderItems.shippedAt} IS NULL OR ${orderItems.shippedAt} > ${orders.paidAt} + interval '48 hours')`,
      sql`NOT EXISTS (
        SELECT 1 FROM "vendor_adjustments" va
        WHERE va.order_item_id = "order_items"."id"
          AND va.kind = 'late_shipment_penalty'
          AND va.status <> 'reversed'
      )`,
      gt(orderItems.id, afterId),
    ))
    .orderBy(asc(orderItems.id))
    .limit(batchSize);
}

type LatePenaltyRow = Awaited<ReturnType<typeof findLatePenaltyCandidates>>[number];

async function applyLatePenaltyToRow(row: LatePenaltyRow, now: Date): Promise<boolean> {
  if (!row.paidAt) return false;
  // PTT kabul anı yalnız PTT paketindeki kalem için geçerlidir (0102).
  const shippedAt = effectiveShippedAt(row.inPttPackage ? row : { shippedAt: row.shippedAt }, now);
  if (!isShipmentLate({ paidAt: row.paidAt, shippedAt }, now)) return false;
  const deadline = lateShipmentDeadline(row.paidAt);
  const amount = latePenaltyAmount(row.total, await findVendorCampaignDiscount(row.id));
  if ((toKurus(amount) ?? 0n) <= 0n) return false;
  const texts = latePenaltyTexts({ orderNumber: row.orderNumber, productName: row.productName, deadline, amount, shippedLate: shippedAt !== null });
  try {
    await db.transaction((tx) => recordVendorAdjustmentTx(tx, {
      vendorId: row.vendorId,
      kind: "late_shipment_penalty",
      amount,
      orderItemId: row.id,
      refType: "order_item",
      refId: String(row.id),
      reason: texts.reason,
    }));
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    throw error;
  }
  await createNotification(
    row.vendorId,
    "late_shipment_penalty",
    "Geç Kargo Cezası",
    texts.notification,
    "/satici/panel/siparisler",
  ).catch(() => undefined);
  return true;
}

// Satıcı panelinde gösterilen son kargolama tarihi.
export function shipByDeadline(paidAt: Date | null): string | null {
  return paidAt ? lateShipmentDeadline(paidAt).toISOString() : null;
}
