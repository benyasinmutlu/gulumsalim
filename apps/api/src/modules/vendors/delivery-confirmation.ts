import { and, asc, eq, gt, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orders, shipments } from "../../db/schema/index";
import { env } from "../../config/env";
import type { PttTrackingEvent } from "../shipping/ptt.client";
import {
  autoConfirmCutoff,
  isPttTrackedShipment,
  PTT_DELIVERY_AUTOMATIC_MESSAGE,
  PTT_TRACKED_PROVIDER_STATUSES,
  pttDeliveryDate,
} from "../orders/delivery-rules";
import { findPaidOrderItemForAction } from "./vendor-orders.repository";
import { deliverOrderItem, InvalidStatusTransitionError, OrderItemNotFoundError } from "./vendor-orders.service";

// Owner kararı (2026-12-15): teslimi satıcı değil; PTT takibi, müşteri onayı,
// N günlük otomatik onay ya da admin düzeltmesi işaretler (bkz.
// orders/delivery-rules.ts). Hepsi AYNI yoldan geçer: deliverOrderItem ->
// markDeliveredAndCreditEarning (hakediş + order_item.delivered muhasebe
// olayı + sipariş/gönderi durumu tek transaction'da) ve müşteri bildirimi.
// O yolun "shipped" koşullu UPDATE'i + vendor_earnings.order_item_id UNIQUE
// kısıtı, aynı kalemin iki kez kredilenmesini imkânsız kılar; bu yüzden
// buradaki işler tekrar çalıştırılabilir (idempotent).

export class DeliveryItemNotFoundError extends Error {}
export class DeliveryNotAllowedError extends Error {}

const RACE_MESSAGE = "Ürün başka bir işlem tarafından güncellendi, sayfayı yenileyin";

function isAlreadyHandled(err: unknown): boolean {
  return err instanceof InvalidStatusTransitionError || err instanceof OrderItemNotFoundError;
}

// Müşterinin "Teslim aldım" onayı. Yetki (oturumdaki sipariş sahibi ya da
// imzalı sipariş erişim anahtarı) route'ta çözülür; burada kalemin GERÇEKTEN
// o siparişe ait, ödenmiş, kargoda ve PTT ile takip edilmeyen bir kalem
// olduğu denetlenir.
export async function confirmDeliveryByCustomer(orderNumber: string, orderItemId: number) {
  const item = await findPaidOrderItemForAction(orderItemId);
  if (!item || item.orderNumber !== orderNumber) throw new DeliveryItemNotFoundError();
  if (item.vendorStatus !== "shipped") {
    throw new DeliveryNotAllowedError("Teslim onayı yalnız kargoya verilmiş ürünler için verilebilir");
  }
  if (isPttTrackedShipment(item.shipmentProvider, item.shipmentProviderStatus)) {
    throw new DeliveryNotAllowedError(PTT_DELIVERY_AUTOMATIC_MESSAGE);
  }
  try {
    return await deliverOrderItem(item.id, { source: "customer", item });
  } catch (err) {
    if (isAlreadyHandled(err)) throw new DeliveryNotAllowedError(RACE_MESSAGE);
    throw err;
  }
}

// Admin elle düzeltmesi (ör. PTT takibi hiç teslim kaydı döndürmedi ama
// ürünün ulaştığı belgelendi). Gerekçe ve denetim kaydı route'tadır.
export async function confirmDeliveryByAdmin(orderItemId: number) {
  const item = await findPaidOrderItemForAction(orderItemId);
  if (!item) throw new DeliveryItemNotFoundError();
  if (item.vendorStatus !== "shipped") {
    throw new DeliveryNotAllowedError("Yalnız kargoya verilmiş kalemler teslim edildi olarak işaretlenebilir");
  }
  try {
    const updated = await deliverOrderItem(item.id, { source: "admin", item });
    return { item: updated, orderNumber: item.orderNumber, productNameSnapshot: item.productNameSnapshot };
  } catch (err) {
    if (isAlreadyHandled(err)) throw new DeliveryNotAllowedError(RACE_MESSAGE);
    throw err;
  }
}

// PTT "teslim edildi" dediğinde gönderideki tüm "shipped" kalemleri PTT'nin
// teslim tarihiyle teslim edilir. Henüz kargoya verilmemiş kalemlere
// dokunulmaz (satıcı sonradan "kargoya verdi" derse tarama onları da alır).
export async function deliverPttShipmentItems(
  shipmentId: number,
  events?: readonly PttTrackingEvent[] | null,
  now = new Date(),
): Promise<{ delivered: number; skipped: number }> {
  const [shipment] = await db
    .select({ provider: shipments.provider, providerStatus: shipments.providerStatus, providerEvents: shipments.providerEvents })
    .from(shipments)
    .where(eq(shipments.id, shipmentId))
    .limit(1);
  if (!shipment || shipment.provider !== "ptt" || shipment.providerStatus !== "delivered") return { delivered: 0, skipped: 0 };
  const deliveredAt = pttDeliveryDate(events ?? (shipment.providerEvents as PttTrackingEvent[] | null), now);
  const items = await db
    .select({ id: orderItems.id })
    .from(orderItems)
    .where(and(eq(orderItems.shipmentId, shipmentId), eq(orderItems.vendorStatus, "shipped")))
    .orderBy(asc(orderItems.id));
  let delivered = 0;
  let skipped = 0;
  for (const { id } of items) {
    try {
      await deliverOrderItem(id, { source: "ptt", deliveredAt });
      delivered += 1;
    } catch (err) {
      if (!isAlreadyHandled(err)) throw err;
      skipped += 1;
    }
  }
  return { delivered, skipped };
}

// PTT "teslim edildi" yazılmış ama kalemi hâlâ "shipped" kalan gönderiler:
// takip anında kalem işaretlemesi yarıda kaldıysa ya da satıcı kalemi PTT
// tesliminden SONRA "kargoya verdi" yaptıysa. Takip worker'ı teslim edilmiş
// gönderiyi bir daha sorgulamadığı için bu tarama saklanan PTT hareketleriyle
// (providerEvents) tamamlar; PTT'ye istek atmaz.
export async function syncPttDeliveredShipments(now = new Date(), limit = 50): Promise<{ delivered: number; failed: number }> {
  const candidates = await db
    .selectDistinct({ id: shipments.id })
    .from(shipments)
    .innerJoin(orderItems, eq(orderItems.shipmentId, shipments.id))
    .where(and(eq(shipments.provider, "ptt"), eq(shipments.providerStatus, "delivered"), eq(orderItems.vendorStatus, "shipped")))
    .orderBy(asc(shipments.id))
    .limit(limit);
  let delivered = 0;
  let failed = 0;
  for (const { id } of candidates) {
    try {
      delivered += (await deliverPttShipmentItems(id, null, now)).delivered;
    } catch {
      failed += 1;
    }
  }
  return { delivered, failed };
}

// PTT dışı kargo: kargoya verilişten N gün (DELIVERY_AUTO_CONFIRM_DAYS,
// varsayılan 10) geçmiş ve müşteri onaylamamış kalemler teslim sayılır
// (delivered_at = şimdi). Kargoya verilme anı bilinmeyen eski kalemlerde
// gönderinin, o da yoksa ödemenin anı esas alınır. PTT ile takip edilen
// kalemler PTT teslim kaydını bekler ve burada hiç seçilmez.
export function autoConfirmCandidateFilter(now: Date, days: number) {
  const shippedAtSql = sql`COALESCE(${orderItems.shippedAt}, ${shipments.shippedAt}, ${orders.paidAt}, ${orders.createdAt})`;
  return and(
    eq(orderItems.vendorStatus, "shipped"),
    eq(orders.paymentStatus, "paid"),
    lte(shippedAtSql, autoConfirmCutoff(now, days)),
    or(
      isNull(shipments.id),
      isNull(shipments.provider),
      ne(shipments.provider, "ptt"),
      notInArray(shipments.providerStatus, [...PTT_TRACKED_PROVIDER_STATUSES]),
    ),
  );
}

export async function autoConfirmShippedItems(
  now = new Date(),
  options: { days?: number; pageSize?: number; maxPages?: number } = {},
): Promise<{ confirmed: number; skipped: number; failed: number }> {
  const { days = env.DELIVERY_AUTO_CONFIRM_DAYS, pageSize = 100, maxPages = 2 } = options;
  let confirmed = 0;
  let skipped = 0;
  let failed = 0;
  // Kalıcı hata veren bir kalem sonrakileri aç bırakmasın diye id ile
  // sayfalanır (bkz. geç kargo cezası taraması). Tur başına en çok
  // pageSize*maxPages (200) kalem: her kalem bir transaction + e-posta,
  // hakediş turunun 10 dakikalık Redis kilidi içinde kalsın; kalanlar
  // 15 dakika sonraki turda işlenir.
  let afterId = 0;
  for (let page = 0; page < maxPages; page++) {
    const rows = await db
      .select({ id: orderItems.id })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .leftJoin(shipments, eq(shipments.id, orderItems.shipmentId))
      .where(and(autoConfirmCandidateFilter(now, days), gt(orderItems.id, afterId)))
      .orderBy(asc(orderItems.id))
      .limit(pageSize);
    for (const { id } of rows) {
      afterId = id;
      try {
        await deliverOrderItem(id, { source: "auto", deliveredAt: now });
        confirmed += 1;
      } catch (err) {
        if (isAlreadyHandled(err)) skipped += 1;
        else failed += 1;
      }
    }
    if (rows.length < pageSize) break;
  }
  return { confirmed, skipped, failed };
}
