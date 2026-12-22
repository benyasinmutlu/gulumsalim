import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../../db/client";
import { orderItems, orders, shipments } from "../../db/schema/index";
import { env } from "../../config/env";
import type { PttTrackingEvent } from "../shipping/ptt.client";
import { pttAttentionMessageForSeller, pttAttentionReason, PTT_TRACKING_STALE_MS } from "../shipping/ptt-rules";
import { createNotification } from "../notifications/notifications.repository";
import { outer } from "../../lib/sql-helpers";
import {
  autoConfirmCutoff,
  isPttTrackedShipment,
  PTT_DELIVERY_AUTOMATIC_MESSAGE,
  PTT_TRACKED_PROVIDER_STATUSES,
  pttDeliveryDate,
  pttHandoverDate,
} from "../orders/delivery-rules";
import { lockOrderRow, recomputeOrderStatus } from "../orders/order.repository";
import { syncShipmentAfterItemStatusChange } from "../orders/shipment.repository";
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
  if (isPttTrackedShipment(item.shipmentProvider, item.shipmentProviderStatus, item.trackingCarrier, item.inPttPackage)) {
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

const PTT_DELIVERABLE_ITEM_STATUSES: Array<(typeof orderItems.$inferSelect)["vendorStatus"]> = ["pending", "processing", "shipped"];

// PTT teslimiyle kargoya verildi/teslim edildi sayılabilecek kalemler: yalnız
// satıcının PTT kaydına koyduğu (in_ptt_package) ve başka bir kargoyla
// gönderilmemiş olanlar. Bölünmüş siparişte PTT paketine girmeyen, iptal
// edilen ya da başka kargoyla gönderilen kalem PTT teslimiyle ASLA kargoya
// verildi/teslim edildi yapılmaz (satıcıya gönderilmemiş ürün için hakediş yazılmaz).
function pttPackageItemFilter() {
  return and(
    eq(orderItems.inPttPackage, true),
    or(
      inArray(orderItems.vendorStatus, ["pending", "processing"]),
      isNull(orderItems.trackingCarrier),
      sql`btrim(${orderItems.trackingCarrier}) = ''`,
      sql`${orderItems.trackingCarrier} ILIKE '%ptt%'`,
    ),
  );
}

// PTT gönderiyi teslim ettiyse paket PTT'ye verilmiştir: satıcının hiç
// "kargoya verildi" demediği (pending/processing) kalemler, PTT'nin gönderiyi
// teslim aldığı an (ilk kabul hareketi, bkz. pttHandoverDate) ile kargoya
// verildi sayılır; yoksa teslim anı kullanılır. Satıcı akışıyla aynı kilit
// ve yeniden hesaplama (sipariş + gönderi durumu); müşteriye ayrıca
// "kargoya verildi" bildirimi gitmez (hemen ardından teslim bildirimi gider).
async function markPttHandedOverItemsShipped(
  shipmentId: number,
  orderId: number,
  shippedAt: Date,
  barcode: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrderRow(tx, orderId);
    const updated = await tx
      .update(orderItems)
      .set({
        vendorStatus: "shipped",
        shippedAt,
        ...(barcode ? { trackingCarrier: "PTT Kargo", trackingNumber: barcode } : {}),
      })
      .where(and(eq(orderItems.shipmentId, shipmentId), eq(orderItems.inPttPackage, true), inArray(orderItems.vendorStatus, ["pending", "processing"])))
      .returning({ id: orderItems.id });
    if (updated.length === 0) return;
    await recomputeOrderStatus(tx, orderId);
    await tx
      .update(shipments)
      .set({ shippedAt: sql`COALESCE(${shipments.shippedAt}, ${shippedAt})`, updatedAt: new Date() })
      .where(eq(shipments.id, shipmentId));
    await syncShipmentAfterItemStatusChange(tx, shipmentId, "shipped");
  });
}

// PTT "teslim edildi" dediğinde gönderideki kalemler PTT'nin teslim
// tarihiyle teslim edilir. Satıcının hiç kargoya vermediği kalemler önce PTT
// kabul anıyla kargoya verildi sayılır (markPttHandedOverItemsShipped);
// aksi halde PTT teslimi gelse de teslim/hakediş hiç yazılmazdı.
// İptal edilmiş, PTT paketine girmemiş ya da başka kargoyla gönderilmiş
// kalemlere dokunulmaz (bkz. pttPackageItemFilter).
export async function deliverPttShipmentItems(
  shipmentId: number,
  events?: readonly PttTrackingEvent[] | null,
  now = new Date(),
): Promise<{ delivered: number; skipped: number }> {
  const [shipment] = await db
    .select({
      orderId: shipments.orderId,
      provider: shipments.provider,
      providerStatus: shipments.providerStatus,
      providerEvents: shipments.providerEvents,
      trackingNumber: shipments.trackingNumber,
    })
    .from(shipments)
    .where(eq(shipments.id, shipmentId))
    .limit(1);
  if (!shipment || shipment.provider !== "ptt" || shipment.providerStatus !== "delivered") return { delivered: 0, skipped: 0 };
  const pttEvents = events ?? (shipment.providerEvents as PttTrackingEvent[] | null);
  const deliveredAt = pttDeliveryDate(pttEvents, now);
  const items = await db
    .select({ id: orderItems.id, vendorStatus: orderItems.vendorStatus })
    .from(orderItems)
    .where(and(eq(orderItems.shipmentId, shipmentId), inArray(orderItems.vendorStatus, PTT_DELIVERABLE_ITEM_STATUSES), pttPackageItemFilter()))
    .orderBy(asc(orderItems.id));
  if (items.some((item) => item.vendorStatus !== "shipped")) {
    const handedOverAt = pttHandoverDate(pttEvents, now);
    const shippedAt = handedOverAt && handedOverAt.getTime() <= deliveredAt.getTime() ? handedOverAt : deliveredAt;
    await markPttHandedOverItemsShipped(shipmentId, shipment.orderId, shippedAt, shipment.trackingNumber);
  }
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

// PTT "teslim edildi" yazılmış ama kalemi hâlâ teslim edilmemiş (kargoda ya
// da satıcının hiç kargoya vermediği) gönderiler: takip anında kalem
// işaretlemesi yarıda kaldıysa. Takip worker'ı teslim edilmiş gönderiyi bir
// daha sorgulamadığı için bu tarama saklanan PTT hareketleriyle
// (providerEvents) tamamlar; PTT'ye istek atmaz.
export async function syncPttDeliveredShipments(now = new Date(), limit = 50): Promise<{ delivered: number; failed: number }> {
  const candidates = await db
    .selectDistinct({ id: shipments.id })
    .from(shipments)
    .innerJoin(orderItems, eq(orderItems.shipmentId, shipments.id))
    .where(and(
      eq(shipments.provider, "ptt"),
      eq(shipments.providerStatus, "delivered"),
      inArray(orderItems.vendorStatus, PTT_DELIVERABLE_ITEM_STATUSES),
      pttPackageItemFilter(),
    ))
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
// kalemler PTT teslim kaydını bekler ve burada hiç seçilmez - PTT ön kaydı
// kabul edilmeden (registered) başka kargoyla gönderilen kalem hariç
// (bkz. delivery-rules.ts isPttTrackedShipment; aynı kural SQL'de). PTT
// paketine girmemiş kalem (in_ptt_package = false) de PTT beklemez.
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
      eq(orderItems.inPttPackage, false),
      and(
        eq(shipments.providerStatus, "registered"),
        isNotNull(orderItems.trackingCarrier),
        sql`btrim(${orderItems.trackingCarrier}) <> ''`,
        sql`${orderItems.trackingCarrier} NOT ILIKE '%ptt%'`,
      ),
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

// Takılan PTT gönderisi (eşikler ve satıcı metni: ptt-rules.ts
// pttAttentionReason). PTT kalemleri kanıtsız otomatik teslim EDİLMEZ; bunun
// yerine yönetici listesinde işaretlenir ("PTT takibi takılanlar" filtresi,
// admin rozeti) ve satıcıya bir kez bildirim gider. Sorgu "shipments"
// tablosunu takma adsız kullanan sorgulara eklenir.
export function pttAttentionSql(now: Date, noDeliveryDays = env.DELIVERY_AUTO_CONFIRM_DAYS): SQL<boolean> {
  const noDeliveryCutoff = autoConfirmCutoff(now, noDeliveryDays);
  const staleCutoff = new Date(now.getTime() - PTT_TRACKING_STALE_MS);
  return sql<boolean>`(
    ${outer(shipments.provider)} = 'ptt'
    AND ${outer(shipments.status)} NOT IN ('cancelled', 'delivered')
    AND EXISTS (
      SELECT 1 FROM "order_items" pa
      WHERE pa.shipment_id = ${outer(shipments.id)} AND pa.in_ptt_package
        AND pa.vendor_status IN ('pending', 'processing', 'shipped')
    )
    AND (
      (${outer(shipments.providerStatus)} = 'registration_pending' AND ${outer(shipments.providerLastError)} IS NOT NULL)
      OR (
        ${outer(shipments.providerStatus)} IN ('registered', 'tracking')
        AND (
          ${outer(shipments.providerStatus)} = 'tracking'
          OR EXISTS (
            SELECT 1 FROM "order_items" ps
            WHERE ps.shipment_id = ${outer(shipments.id)} AND ps.in_ptt_package AND ps.vendor_status = 'shipped'
          )
        )
        AND (
          ${outer(shipments.providerLastError)} IS NOT NULL
          OR COALESCE(${outer(shipments.shippedAt)}, ${outer(shipments.providerRegisteredAt)}) <= ${noDeliveryCutoff}
          OR COALESCE(${outer(shipments.providerLastCheckedAt)}, ${outer(shipments.providerRegisteredAt)}, ${outer(shipments.updatedAt)}) <= ${staleCutoff}
        )
      )
    )
  )`;
}

// Yeni takılan PTT gönderileri için satıcıya bir kez site içi bildirim
// (shipments.attention_notified_at). Hakediş turunda çalışır; bildirim
// hatası turu durdurmaz.
export async function notifyStuckPttShipments(
  now = new Date(),
  options: { days?: number; limit?: number; log?: Pick<FastifyBaseLogger, "warn"> } = {},
): Promise<{ notified: number }> {
  const { days = env.DELIVERY_AUTO_CONFIRM_DAYS, limit = 50, log } = options;
  const rows = await db
    .select({
      id: shipments.id,
      vendorId: shipments.vendorId,
      orderNumber: orders.orderNumber,
      providerStatus: shipments.providerStatus,
      providerLastError: shipments.providerLastError,
      providerLastCheckedAt: shipments.providerLastCheckedAt,
      providerRegisteredAt: shipments.providerRegisteredAt,
      shippedAt: shipments.shippedAt,
    })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(and(eq(orders.paymentStatus, "paid"), isNull(shipments.attentionNotifiedAt), pttAttentionSql(now, days)))
    .orderBy(asc(shipments.id))
    .limit(limit);
  let notified = 0;
  for (const row of rows) {
    const [claimed] = await db
      .update(shipments)
      .set({ attentionNotifiedAt: now })
      .where(and(eq(shipments.id, row.id), isNull(shipments.attentionNotifiedAt)))
      .returning({ id: shipments.id });
    if (!claimed) continue;
    const reason = pttAttentionReason({
      provider: "ptt",
      providerStatus: row.providerStatus,
      providerLastError: row.providerLastError,
      providerLastCheckedAt: row.providerLastCheckedAt,
      providerRegisteredAt: row.providerRegisteredAt,
      shipmentShippedAt: row.shippedAt,
      itemInOpenPackage: true,
      itemShipped: true,
    }, now, days) ?? "error";
    try {
      await createNotification(
        row.vendorId,
        "ptt_shipment_attention",
        "PTT Gönderisi İnceleniyor",
        `#${row.orderNumber} siparişinin PTT gönderisi: ${pttAttentionMessageForSeller(reason, days)}`,
        "/satici/panel/siparisler?status=shipped",
      );
      notified += 1;
    } catch (err) {
      log?.warn({ err, shipmentId: row.id }, "Takılan PTT gönderisi satıcıya bildirilemedi");
    }
  }
  return { notified };
}
