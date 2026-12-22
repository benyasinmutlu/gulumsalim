import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { customers, orderItems, orders, products, productVariants, shipments, vendorAdjustments, vendors } from "../../db/schema/index";
import { lockOrderRowForItem, resolveOrderItemVariantLabel, syncProductsToIndexAfterCommit } from "../orders/order.repository";
import { finalizeOrderItemCancellationTx, findShipmentProviderStatus, isPttLocked } from "../vendors/vendor-orders.repository";
import { pttAttentionSql } from "../vendors/delivery-confirmation";
import { pttErrorForSeller } from "../shipping/ptt-rules";

// bkz. satıcı denetimi I4 (2026-12-22): PTT ile takip edilen kalem kanıtsız
// otomatik teslim edilmez; teslim kaydı gelmeyen / takibi bozulan / iade
// görünen PTT gönderileri yönetici listesinde işaretlenir ve sayılır
// (admin rozeti). Yönetici siparişi açıp gerekçeyle "teslim edildi" yapabilir.
export async function countPttAttentionShipments(now = new Date()): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(and(eq(orders.paymentStatus, "paid"), pttAttentionSql(now)));
  return Number(row?.count ?? 0);
}

function orderPttAttentionSql(now: Date) {
  return sql<boolean>`EXISTS (SELECT 1 FROM "shipments" WHERE "shipments"."order_id" = "orders"."id" AND ${pttAttentionSql(now)})`;
}

export class OrderNotFoundError extends Error {}
export class AdminOrderItemNotFoundError extends Error {}
export class AdminItemCancelNotAllowedError extends Error {}

const CANCELLABLE_ITEM_STATUSES = ["pending", "processing"] as const;

// bkz. satıcı denetimi VB-1: satıcı askıya alınmış/kapanmış ya da yanıt
// vermiyorsa ödenmiş kalemi iptal edecek kimse yoktu. Admin, yalnız
// hazırlanmayı bekleyen/hazırlanan (pending/processing) ve ödemesi alınmış
// bir kalemi iptal edebilir. Satıcı iptaliyle AYNI paylaşılan fonksiyon
// (finalizeOrderItemCancellationTx) AYNI transaction'da çalışır: stok geri
// yüklenir, iade yükümlülüğü (order_refunds source='admin', item_received)
// + muhasebe olayı açılır, sipariş durumu ve Shipment senkronlanır. Para
// iadesi yine admin "İadeler" ekranından ayrıca tetiklenir.
// PTT ön kabulü oluşmuşsa iptal YİNE yapılır (admin son çaredir) ama yanıt,
// ön kabulün PTT tarafında elle iptal edilmesi gerektiği uyarısını taşır.
export async function cancelOrderItemByAdmin(orderItemId: number, reason: string) {
  let reindex: number[] = [];
  const outcome = await db.transaction(async (tx) => {
    // bkz. satıcı denetimi VB-9: önce sipariş satırı kilitlenir.
    const lockedOrder = await lockOrderRowForItem(tx, orderItemId);
    if (!lockedOrder) throw new AdminOrderItemNotFoundError();
    if (lockedOrder.paymentStatus !== "paid") {
      throw new AdminItemCancelNotAllowedError("Yalnız ödemesi alınmış siparişlerin kalemleri iptal edilebilir");
    }
    const [current] = await tx
      .select({ vendorStatus: orderItems.vendorStatus, shipmentId: orderItems.shipmentId })
      .from(orderItems)
      .where(eq(orderItems.id, orderItemId))
      .limit(1)
      .for("update");
    if (!current) throw new AdminOrderItemNotFoundError();
    if (!(CANCELLABLE_ITEM_STATUSES as readonly string[]).includes(current.vendorStatus)) {
      throw new AdminItemCancelNotAllowedError("Yalnız hazırlanmayı bekleyen veya hazırlanan kalemler iptal edilebilir");
    }
    const providerStatus = await findShipmentProviderStatus(tx, current.shipmentId);

    const changedAt = new Date();
    const [row] = await tx
      .update(orderItems)
      .set({ vendorStatus: "cancelled", cancelledAt: changedAt })
      .where(and(eq(orderItems.id, orderItemId), inArray(orderItems.vendorStatus, [...CANCELLABLE_ITEM_STATUSES])))
      .returning();
    if (!row) throw new AdminItemCancelNotAllowedError("Kalem başka bir işlem tarafından güncellendi, sayfayı yenileyin");
    const cancellation = await finalizeOrderItemCancellationTx(tx, row, changedAt, { source: "admin", reason: `Yönetici iptali: ${reason}` });
    reindex = cancellation.reindex;

    const [order] = await tx
      .select({ orderNumber: orders.orderNumber, customerId: orders.customerId })
      .from(orders)
      .where(eq(orders.id, row.orderId))
      .limit(1);
    return {
      item: row,
      orderNumber: order?.orderNumber ?? "",
      customerId: order?.customerId ?? null,
      pttProviderStatus: isPttLocked(providerStatus) ? providerStatus : null,
      // PTT ön kaydı boşa çıkmış olabilir: commit sonrası PTT'den silinmeyi dener.
      pttReleaseShipmentId: providerStatus === "registered" ? row.shipmentId : null,
      // Müşteriye söylenecek iade tutarları (kalem + satıcının son kalemiyse kargo).
      refundAmount: cancellation.itemRefundAmount,
      shippingRefundAmount: cancellation.shippingRefundAmount,
    };
  });
  syncProductsToIndexAfterCommit(reindex);
  return outcome;
}

// bkz. kullanıcı isteği: "ürünü hazırlama kargolama iptal ve iade
// işlemleri satıcıda olmalı" - admin artık orders.status'u veya
// order_items.vendorStatus'u ELLE DEĞİŞTİREMEZ (önceki denetimde tespit
// edilen mantık hatası: admin panel satıcının işini tekrarlıyordu).
// Genel sipariş durumu satıcıların kendi kalem durumlarından otomatik
// hesaplanır (bkz. order.repository.ts recomputeOrderStatus). Bu modül
// artık sadece SALT OKUNUR bir genel bakış sunar - tek istisna, satıcı
// iptal edemiyorken ödenmiş kalemin son çare iptalidir (cancelOrderItemByAdmin, VB-1).
export async function listAllOrders(status?: string, attention?: "ptt", now = new Date()) {
  const pttAttention = orderPttAttentionSql(now);
  const base = db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      total: orders.total,
      createdAt: orders.createdAt,
      customerName: customers.fullName,
      customerEmail: customers.email,
      // Takılan PTT gönderisi var mı (liste işareti).
      pttAttention: pttAttention,
    })
    .from(orders)
    .innerJoin(customers, eq(orders.customerId, customers.id))
    .orderBy(desc(orders.createdAt))
    .limit(200);

  const conditions = [
    status ? eq(orders.status, status as never) : undefined,
    attention === "ptt" ? and(eq(orders.paymentStatus, "paid"), pttAttention) : undefined,
  ].filter((condition) => condition !== undefined);
  if (conditions.length > 0) return base.where(and(...conditions));
  return base;
}

export async function findOrderDetail(id: number) {
  const [order] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      paymentProvider: orders.paymentProvider,
      subtotal: orders.subtotal,
      // bkz. satın alma denetimi PF-6: toplamlar indirim satırıyla tutsun.
      discountAmount: orders.discountAmount,
      shippingFee: orders.shippingFee,
      total: orders.total,
      shippingAddress: orders.shippingAddress,
      orderNote: orders.orderNote,
      createdAt: orders.createdAt,
      customerName: customers.fullName,
      customerEmail: customers.email,
    })
    .from(orders)
    .innerJoin(customers, eq(orders.customerId, customers.id))
    .where(eq(orders.id, id))
    .limit(1);
  if (!order) return null;

  // trackingCarrier/trackingNumber satıcı tarafından girilir (bkz.
  // vendor-orders.service.ts) - admin burada sadece görüntüler, değiştiremez.
  const rows = await db
    .select({
      id: orderItems.id,
      productNameSnapshot: orderItems.productNameSnapshot,
      unitPrice: orderItems.unitPrice,
      quantity: orderItems.quantity,
      total: orderItems.total,
      vendorStatus: orderItems.vendorStatus,
      vendorStoreName: vendors.storeName,
      productId: products.id,
      trackingCarrier: orderItems.trackingCarrier,
      trackingNumber: orderItems.trackingNumber,
      shippedAt: orderItems.shippedAt,
      // bkz. satın alma denetimi PF-12 ve satıcı denetimi VB-1: beden/renk ve
      // PTT kayıt durumu (admin iptalinde elle PTT iptali uyarısı için).
      variantLabelSnapshot: orderItems.variantLabel,
      variantSize: productVariants.size,
      variantColor: productVariants.color,
      shipmentProviderStatus: shipments.providerStatus,
      // PTT iade tespiti / silinemeyen ön kayıt gibi durumlar admin'e görünsün.
      shipmentProviderLastError: shipments.providerLastError,
      shipmentProviderLastCheckedAt: shipments.providerLastCheckedAt,
      shipmentShippedAt: shipments.shippedAt,
      inPttPackage: orderItems.inPttPackage,
      // Kalemin gönderisi takılı PTT gönderisi mi (yönetici elle teslim edebilir).
      pttAttention: sql<boolean>`COALESCE(${pttAttentionSql(new Date())}, false)`,
      paidAmount: orderItems.paidAmount,
      campaignDiscount: orderItems.campaignDiscount,
    })
    .from(orderItems)
    .innerJoin(vendors, eq(orderItems.vendorId, vendors.id))
    .innerJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
    .leftJoin(shipments, eq(shipments.id, orderItems.shipmentId))
    .where(eq(orderItems.orderId, id));

  // Kalemlere yazılmış satıcı kesintileri (ceza vb.) - admin iptal edebilir.
  const itemIds = rows.map((row) => row.id);
  const adjustmentRows = itemIds.length === 0 ? [] : await db
    .select({
      id: vendorAdjustments.id,
      orderItemId: vendorAdjustments.orderItemId,
      kind: vendorAdjustments.kind,
      amount: vendorAdjustments.amount,
      status: vendorAdjustments.status,
      reason: vendorAdjustments.reason,
      createdAt: vendorAdjustments.createdAt,
    })
    .from(vendorAdjustments)
    .where(inArray(vendorAdjustments.orderItemId, itemIds));
  const items = rows.map(({ variantLabelSnapshot, variantSize, variantColor, ...item }) => ({
    ...item,
    // Ham kodun yanında okunur metin (ör. "PTT_RETURNED: ..." -> iade açıklaması).
    shipmentProviderLastErrorText: pttErrorForSeller(item.shipmentProviderLastError),
    variantLabel: resolveOrderItemVariantLabel(variantLabelSnapshot, variantSize, variantColor),
    adjustments: adjustmentRows.filter((adjustment) => adjustment.orderItemId === item.id),
  }));
  return { ...order, items };
}
