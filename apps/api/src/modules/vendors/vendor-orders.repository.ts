import { and, asc, desc, count, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { customers, orderItems, orderRefunds, orders, productImages, products, productVariants, shipments, vendors } from "../../db/schema/index";
import {
  lockOrderRowForItem,
  recomputeOrderStatus,
  restoreOrderItemStockSingle,
  syncProductsToIndexAfterCommit,
} from "../orders/order.repository";
import { syncShipmentAfterItemStatusChange } from "../orders/shipment.repository";
import { createCustomerNotification } from "../notifications/customer-notifications.repository";
import { orderItemCancelledAfterPaymentEvent } from "../accounting/accounting-events";
import { resolveItemRefundAmount } from "../accounting/accounting-money";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";
import { markVendorShippingRefundDueTx } from "../orders/shipping-refunds.repository";
import { CONTACT_VISIBLE_ITEM_STATUSES, redactClosedOrderContact } from "./vendor-orders.privacy";
import { shipByDeadline } from "./late-shipment-penalty";
import { autoDeliveryDueAt, deliveryModeOf, isPttTrackedShipment } from "../orders/delivery-rules";
import { env } from "../../config/env";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Sidebar'daki "Siparişler" rozeti için - eski sitede bu sayaç vardı,
// yeni panelde hiç kullanılmıyordu (bkz. re-audit bulgusu). Aşağıdaki
// listVendorOrderItems ile AYNI paymentStatus='paid' filtresini kullanır -
// aksi halde rozet hiç ödenmemiş siparişleri de sayıp satıcıya "2 bekleyen
// sipariş" gösterirken tıklayınca liste boş çıkıyordu (bkz. kullanıcı
// geri bildirimi: "hep 2 diyor tıklıyorum bir şey yok").
export async function countPendingVendorOrders(vendorId: number) {
  const [row] = await db
    .select({ count: count() })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(and(eq(orderItems.vendorId, vendorId), eq(orderItems.vendorStatus, "pending"), eq(orders.paymentStatus, "paid")));
  return row?.count ?? 0;
}

// Sadece ödemesi tamamlanmış siparişler satıcıya gösterilir - henüz
// ödenmemiş/başarısız bir sipariş için kargolama beklentisi oluşmamalı.
// vendor/order-detail.php'nin karşılığı - ayrı bir sayfa yerine, satıcı
// paneli listesindeki her satırın açılıp kapanan detay bölümünde
// gösterilecek teslimat adresi/müşteri iletişim/sipariş notu bilgileri.
// bkz. kullanıcı isteği: "ürün resmi ve daha çok detay ekle satıcı ne
// hazırlayacağını direkt görsün" - satıcının hangi ürünü/bedeni/rengi
// hazırlaması gerektiğini listede AÇMADAN görebilmesi için varyant
// (beden/renk) ve ürün görseli eklendi. Görsel N+1 alt sorgu yerine
// catalog.repository.ts attachPrimaryImages ile AYNI toplu-sorgu deseniyle
// çekiliyor (o yardımcı productId'yi "id" bekliyor, burada satır id'si
// sipariş kalemi olduğu için doğrudan kullanılamıyor, aynı desen elle tekrarlanır).
export async function listVendorOrderItems(vendorId: number) {
  const rows = await db
    .select({
      id: orderItems.id,
      orderId: orderItems.orderId,
      orderNumber: orders.orderNumber,
      productId: orderItems.productId,
      productNameSnapshot: orderItems.productNameSnapshot,
      // bkz. satın alma denetimi PF-12: satın alma anındaki beden/renk
      // (0078 öncesi kalemlerde null; panel o zaman canlı varyanta düşer).
      variantLabel: orderItems.variantLabel,
      variantSize: productVariants.size,
      variantColor: productVariants.color,
      unitPrice: orderItems.unitPrice,
      quantity: orderItems.quantity,
      total: orderItems.total,
      vendorStatus: orderItems.vendorStatus,
      trackingCarrier: orderItems.trackingCarrier,
      trackingNumber: orderItems.trackingNumber,
      shippedAt: orderItems.shippedAt,
      shipmentId: orderItems.shipmentId,
      shipmentProvider: shipments.provider,
      shipmentProviderStatus: shipments.providerStatus,
      shipmentProviderReference: shipments.providerReference,
      shipmentProviderLastError: shipments.providerLastError,
      shipmentProviderEvents: shipments.providerEvents,
      orderCreatedAt: orders.createdAt,
      paidAt: orders.paidAt,
      // Geç kargo cezası yazıldıysa (iptal edilmemiş) tutarı.
      latePenaltyAmount: sql<string | null>`(SELECT va.amount FROM "vendor_adjustments" va WHERE va.order_item_id = "order_items"."id" AND va.kind = 'late_shipment_penalty' AND va.status <> 'reversed' LIMIT 1)`,
      // bkz. mağaza denetimi VB-11: adres/telefon/not yalnız açık kalemlerde
      // döner (redactClosedOrderContact); müşteri e-postası satıcıya hiç
      // gönderilmez (kargo için gerekmez, PTT'ye sunucu tarafında gider).
      canViewBilling: sql<boolean>`exists (select 1 from vendors v where v.id=${orderItems.vendorId} and v.vendor_type='business') and ${orders.billingAddress} is not null and ${orderItems.vendorStatus} in ('pending','processing','shipped')`,
      shippingAddress: orders.shippingAddress,
      orderNote: orders.orderNote,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .leftJoin(productVariants, eq(orderItems.variantId, productVariants.id))
    .leftJoin(shipments, eq(orderItems.shipmentId, shipments.id))
    .where(and(eq(orderItems.vendorId, vendorId), eq(orders.paymentStatus, "paid")))
    .orderBy(desc(orders.createdAt));

  if (rows.length === 0) return [];
  const productIds = [...new Set(rows.map((r) => r.productId))];
  const images = await db
    .select({ productId: productImages.productId, url: productImages.url })
    .from(productImages)
    .where(inArray(productImages.productId, productIds))
    .orderBy(desc(productImages.isPrimary), asc(productImages.sortOrder));
  const imageByProductId = new Map<number, string>();
  for (const img of images) {
    if (!imageByProductId.has(img.productId)) imageByProductId.set(img.productId, img.url);
  }
  return rows.map((row) => ({
    ...redactClosedOrderContact(row),
    productImageUrl: imageByProductId.get(row.productId) ?? null,
    // 48 iş saati son kargolama tarihi (bkz. late-shipment-penalty.ts).
    shipByDeadline: shipByDeadline(row.paidAt),
    // Owner kararı (2026-12-15): teslimi satıcı işaretlemez. PTT gönderisi PTT
    // teslim kaydıyla, diğerleri müşteri onayıyla ya da bu tarihte otomatik
    // teslim sayılır (bkz. orders/delivery-rules.ts).
    deliveryMode: deliveryModeOf(row.shipmentProvider, row.shipmentProviderStatus, row.trackingCarrier),
    autoDeliveryAt: autoDeliveryDueAt({
      vendorStatus: row.vendorStatus,
      shippedAt: row.shippedAt,
      pttTracked: isPttTrackedShipment(row.shipmentProvider, row.shipmentProviderStatus, row.trackingCarrier),
      days: env.DELIVERY_AUTO_CONFIRM_DAYS,
    })?.toISOString() ?? null,
  }));
}

// listVendorOrderItems ile AYNI paymentStatus='paid' şartı - önceki
// denetimde bu fonksiyonun ödeme durumunu HİÇ kontrol etmediği, bu yüzden
// satıcının (ya da orderItemId'yi bilen herhangi birinin) hiç ödenmemiş bir
// siparişin kalemini "shipped"/"delivered"a geçirebildiği tespit edildi -
// gerçekte bu, eski (artık kaldırılan) admin panelin doğrudan durum
// değiştirme özelliğiyle oluşmuş, orders.status ile order_items.vendorStatus
// tutarsız kalmış siparişlere yol açmıştı (bkz. re-audit bulgusu).
// Teslim kuralı (bkz. orders/delivery-rules.ts) için kalemin bağlı olduğu
// gönderinin PTT durumu da döner.
const orderItemActionSelect = {
  id: orderItems.id,
  orderId: orderItems.orderId,
  orderNumber: orders.orderNumber,
  customerId: orders.customerId,
  vendorId: orderItems.vendorId,
  productId: orderItems.productId,
  variantId: orderItems.variantId,
  productNameSnapshot: orderItems.productNameSnapshot,
  unitPrice: orderItems.unitPrice,
  quantity: orderItems.quantity,
  total: orderItems.total,
  vendorStatus: orderItems.vendorStatus,
  trackingCarrier: orderItems.trackingCarrier,
  trackingNumber: orderItems.trackingNumber,
  shippedAt: orderItems.shippedAt,
  shipmentId: orderItems.shipmentId,
  // bkz. kullanıcı isteği: "ürünlerin resimleri de olsun" - kargo
  // durumu e-postalarında da ürün görseli gösterilir.
  productSlug: products.slug,
  productImage: productImages.url,
  shipmentProvider: shipments.provider,
  shipmentProviderStatus: shipments.providerStatus,
};

function selectOrderItemForAction() {
  return db
    .select(orderItemActionSelect)
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .leftJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(productImages, and(eq(productImages.productId, orderItems.productId), eq(productImages.isPrimary, true)))
    .leftJoin(shipments, eq(shipments.id, orderItems.shipmentId));
}

export async function findVendorOrderItem(vendorId: number, orderItemId: number) {
  const [row] = await selectOrderItemForAction()
    .where(and(eq(orderItems.id, orderItemId), eq(orderItems.vendorId, vendorId), eq(orders.paymentStatus, "paid")))
    .limit(1);
  return row ?? null;
}

// Satıcı kapsamı olmadan (PTT takibi, müşteri onayı, otomatik onay, admin):
// yetki çağıranda çözülür; yine yalnız ödemesi alınmış siparişin kalemi döner.
export async function findPaidOrderItemForAction(orderItemId: number) {
  const [row] = await selectOrderItemForAction()
    .where(and(eq(orderItems.id, orderItemId), eq(orders.paymentStatus, "paid")))
    .limit(1);
  return row ?? null;
}

export type OrderItemForAction = NonNullable<Awaited<ReturnType<typeof findPaidOrderItemForAction>>>;

export async function getShippedItemNotificationData(orderItemId: number) {
  const [row] = await db
    .select({
      customerEmail: customers.email,
      orderNumber: orders.orderNumber,
      productNameSnapshot: orderItems.productNameSnapshot,
      quantity: orderItems.quantity,
      trackingCarrier: orderItems.trackingCarrier,
      trackingNumber: orderItems.trackingNumber,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(customers, eq(orders.customerId, customers.id))
    .where(and(eq(orderItems.id, orderItemId), eq(orders.paymentStatus, "paid"), eq(orderItems.vendorStatus, "shipped")))
    .limit(1);
  return row ?? null;
}

export class RefundNotFoundError extends Error {}
export class InvalidRefundStateError extends Error {}

export async function listVendorRefunds(vendorId: number) {
  return db
    .select({
      id: orderRefunds.id,
      orderItemId: orderRefunds.orderItemId,
      reason: orderRefunds.reason,
      photos: orderRefunds.photos,
      status: orderRefunds.status,
      vendorNote: orderRefunds.vendorNote,
      returnTrackingCarrier: orderRefunds.returnTrackingCarrier,
      returnTrackingNumber: orderRefunds.returnTrackingNumber,
      returnShippedAt: orderRefunds.returnShippedAt,
      receivedByVendorAt: orderRefunds.receivedByVendorAt,
      refundedAt: orderRefunds.refundedAt,
      requestedAt: orderRefunds.requestedAt,
      // customer: müşteri iade talebi; vendor_cancel: satıcının ödenmiş kalemi
      // iptal etmesiyle açılan iade yükümlülüğü (bkz. recordPaidItemCancellation).
      source: orderRefunds.source,
      productNameSnapshot: orderItems.productNameSnapshot,
      orderNumber: orders.orderNumber,
      // bkz. mağaza denetimi VB-11: müşteri e-postası satıcı DTO'sundan çıkarıldı.
    })
    .from(orderRefunds)
    .innerJoin(orderItems, eq(orderRefunds.orderItemId, orderItems.id))
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(eq(orderRefunds.vendorId, vendorId))
    .orderBy(desc(orderRefunds.requestedAt));
}

// bkz. kullanıcı isteği: "iadeyi onaylarsa satıcı" - onay/red kararı
// satıcıya ait, admin'in rolü sadece nihai parasal iadeyi yapmak
// (bkz. admin-refunds.repository.ts releaseRefund).
export async function decideVendorRefund(
  vendorId: number,
  refundId: number,
  decision: "approved" | "rejected",
  vendorNote?: string,
) {
  const [row] = await db
    .update(orderRefunds)
    .set({ status: decision, vendorNote, processedAt: new Date() })
    .where(and(
      eq(orderRefunds.id, refundId),
      eq(orderRefunds.vendorId, vendorId),
      eq(orderRefunds.status, "pending"),
    ))
    .returning();
  if (!row) {
    const [existing] = await db.select({ id: orderRefunds.id }).from(orderRefunds)
      .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.vendorId, vendorId))).limit(1);
    if (!existing) throw new RefundNotFoundError();
    throw new InvalidRefundStateError();
  }
  {
    await createCustomerNotification(
      row.customerId,
      decision === "approved" ? "refund_approved" : "refund_rejected",
      decision === "approved" ? "İade Talebiniz Onaylandı" : "İade Talebiniz Reddedildi",
      decision === "approved"
        ? "Satıcı iade talebinizi onayladı. Ürünü kargolayıp takip numarasını girmeyi unutmayın."
        : vendorNote || "Satıcı iade talebinizi reddetti.",
      "/hesabim/siparisler",
    );
  }
  return row;
}

// bkz. kullanıcı isteği: "ürün satıcının eline geçtiğinde satıcı panelden
// ürününü aldığını belirtiyor" - müşterinin girdiği kargo takip kodunu
// (bkz. customer-refunds.repository.ts submitReturnTracking) zorunlu
// KILMAZ: satıcı elindeki ürünü fiziksel olarak görüp onaylayan taraf,
// takip kodu girilmemiş olsa bile teslim aldığını işaretleyebilmeli.
export async function markRefundReceivedByVendor(vendorId: number, refundId: number) {
  const [row] = await db
    .update(orderRefunds)
    .set({ status: "item_received", receivedByVendorAt: new Date() })
    .where(and(
      eq(orderRefunds.id, refundId),
      eq(orderRefunds.vendorId, vendorId),
      eq(orderRefunds.status, "approved"),
    ))
    .returning();
  if (row) return row;
  const [existing] = await db.select({ id: orderRefunds.id }).from(orderRefunds)
    .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.vendorId, vendorId))).limit(1);
  if (!existing) throw new RefundNotFoundError();
  throw new InvalidRefundStateError();
}

const VENDOR_CANCEL_REFUND_REASON = "Satıcı, ödemesi alınmış kalemi kargoya vermeden iptal etti";

// bkz. muhasebe denetim raporu B3: satıcı ÖDENMİŞ bir kalemi iptal ettiğinde
// stok geri yükleniyordu ama müşteriye iade ne yapılıyor ne de kaydediliyordu.
// Artık aynı transaction'da bir iade yükümlülüğü açılır: iade kargosu olmadığı
// için (ürün hiç gönderilmedi) talep doğrudan admin'in para iadesi kuyruğuna
// ("item_received" = satıcı ürünü elinde tutuyor) source='vendor_cancel' ile
// düşer. Para iadesi OTOMATİK YAPILMAZ; admin mevcut "Parayı İade Et" akışıyla
// (tutar tavanı ve belirsiz-sonuç korumasıyla) tetikler.
// bkz. satıcı denetimi VB-1: admin iptali de aynı yükümlülüğü açar; kaynak
// ('admin') ve gerekçe çağırana göre değişir.
// bkz. PF-9: müşteri de kargodan önce iptal edebilir ('customer_cancel').
export interface ItemCancellationRefund {
  source: "vendor_cancel" | "admin" | "customer_cancel";
  reason: string;
}

export function cancelledByForRefundSource(source: ItemCancellationRefund["source"]): "vendor" | "admin" | "customer" {
  if (source === "admin") return "admin";
  if (source === "customer_cancel") return "customer";
  return "vendor";
}

const VENDOR_CANCEL_REFUND: ItemCancellationRefund = { source: "vendor_cancel", reason: VENDOR_CANCEL_REFUND_REASON };

// Dönüş: müşteriye iade edilecek kalem tutarı (bkz. accounting-money.ts
// resolveItemRefundAmount - sepet v2'de net tutar, v1'de mevcut kural);
// sipariş ödenmemişse null.
async function recordPaidItemCancellation(
  tx: Tx,
  item: typeof orderItems.$inferSelect,
  cancelledAt: Date,
  refundInfo: ItemCancellationRefund = VENDOR_CANCEL_REFUND,
): Promise<string | null> {
  const [order] = await tx
    .select({ customerId: orders.customerId, paymentStatus: orders.paymentStatus, paymentBasketVersion: orders.paymentBasketVersion })
    .from(orders)
    .where(eq(orders.id, item.orderId))
    .limit(1);
  if (order?.paymentStatus !== "paid") return null;
  // Aynı kalem için aktif bir iade zaten varsa (uniq_active_refund_per_order_item)
  // ikinci yükümlülük açılmaz; olay yine yazılır.
  const [refund] = await tx
    .insert(orderRefunds)
    .values({
      orderItemId: item.id,
      customerId: order.customerId,
      vendorId: item.vendorId,
      reason: refundInfo.reason,
      source: refundInfo.source,
      status: "item_received",
      processedAt: cancelledAt,
    })
    .onConflictDoNothing()
    .returning({ id: orderRefunds.id });
  await enqueueAccountingEventTx(tx, orderItemCancelledAfterPaymentEvent({
    orderItemId: item.id,
    orderId: item.orderId,
    vendorId: item.vendorId,
    quantity: item.quantity,
    total: item.total,
    paidAmount: item.paidAmount,
    cancelledAt,
    refundId: refund?.id ?? null,
    cancelledBy: cancelledByForRefundSource(refundInfo.source),
  }));
  return resolveItemRefundAmount({
    total: item.total,
    paidAmount: item.paidAmount,
    campaignDiscount: item.campaignDiscount,
    platformDiscount: item.platformDiscount,
    paymentBasketVersion: order.paymentBasketVersion,
  }).amount;
}

// İptalin para sonuçları (müşteri bildiriminde söylenen tutarlar).
export interface ItemCancellationOutcome {
  // Commit sonrası arama indeksi güncellenecek ürünler (PL-7).
  reindex: number[];
  // Ödenmiş kalemde müşteriye iade edilecek kalem tutarı; ödenmemişse null.
  itemRefundAmount: string | null;
  // Bu iptal satıcının siparişteki SON canlı kalemiyse iade edilecek kargo
  // ücreti (sepet v2, bkz. shipping-refunds.repository.ts); yoksa null.
  shippingRefundAmount: string | null;
}

// bkz. satıcı denetimi VB-5: PTT ön kabulü oluşmuş (ya da oluşma sonucu
// belirsiz) bir gönderinin kalemi satıcı tarafından iptal edilemez - aksi
// halde canlı barkod kalır, paket yine teslim edilir ve admin ayrıca para
// iadesi yapar (referansVeriSil çağrılmıyor).
export const PTT_LOCKED_PROVIDER_STATUSES = ["registering", "registration_pending", "registered", "tracking", "delivered"] as const;

export class ShipmentProviderRegisteredError extends Error {}

export async function findShipmentProviderStatus(tx: Tx, shipmentId: number | null): Promise<string | null> {
  if (!shipmentId) return null;
  const [row] = await tx
    .select({ providerStatus: shipments.providerStatus })
    .from(shipments)
    .where(eq(shipments.id, shipmentId))
    .limit(1);
  return row?.providerStatus ?? null;
}

export function isPttLocked(providerStatus: string | null): boolean {
  return providerStatus !== null && (PTT_LOCKED_PROVIDER_STATUSES as readonly string[]).includes(providerStatus);
}

// bkz. satıcı denetimi VB-1: iptal edilmiş (vendorStatus='cancelled' yazılmış)
// bir kalemin ortak sonuçları - satıcı iptali ve admin iptali AYNI fonksiyonu,
// AYNI transaction içinde çağırır: kalem stoğu geri yüklenir, ödenmiş kalem
// için iade yükümlülüğü + muhasebe olayı açılır (recordPaidItemCancellation),
// genel sipariş durumu yeniden hesaplanır ve bağlı Shipment senkronlanır.
// Çağıran, sipariş satırını önceden kilitlemiş olmalıdır (VB-9, lockOrderRow).
// Satıcının siparişteki son canlı kalemi iptal edildiyse o satıcının kargo
// ücreti iade borcu da aynı transaction'da açılır (Mesafeli Sözleşmeler
// Yönetmeliği md.15; kısmi iptalde kargo iade edilmez).
export async function finalizeOrderItemCancellationTx(
  tx: Tx,
  row: typeof orderItems.$inferSelect,
  cancelledAt: Date,
  refundInfo: ItemCancellationRefund = VENDOR_CANCEL_REFUND,
): Promise<ItemCancellationOutcome> {
  // bkz. kullanıcı isteği: "iptal ederse ... satıcının ürününü koruyoruz" -
  // satıcı stok fazlasını elinde tutmasın diye, ürün hiç kargolanmadan
  // iptal edildiğinde stok o an geri yüklenir (bkz. restoreOrderItemStockSingle
  // yorumu - sadece BU kalem, siparişteki diğer satıcı kalemleri etkilenmez).
  const reindex = await restoreOrderItemStockSingle(tx, row.id);
  const itemRefundAmount = await recordPaidItemCancellation(tx, row, cancelledAt, refundInfo);
  const shippingRefund = await markVendorShippingRefundDueTx(tx, row.orderId, row.vendorId, cancelledAt);
  await recomputeOrderStatus(tx, row.orderId);
  await syncShipmentAfterItemStatusChange(tx, row.shipmentId, "cancelled");
  return { reindex, itemRefundAmount, shippingRefundAmount: shippingRefund?.amount ?? null };
}

// İptalde müşteriye söylenecek iade tutarları da döner (bkz.
// ItemCancellationOutcome); diğer geçişlerde bu alanlar yoktur.
export type UpdatedVendorOrderItem = typeof orderItems.$inferSelect & {
  refundAmount?: string | null;
  shippingRefundAmount?: string | null;
};

// bkz. kullanıcı isteği: "satıcı takip kodunu sisteme girecek hem müşteri
// hem de admin görebilecek" - kalem güncellemesi + genel sipariş
// durumunun yeniden hesaplanması (bkz. order.repository.ts
// recomputeOrderStatus) tek transaction'da, ya hep ya hiç.
export async function updateVendorOrderItemStatus(
  vendorId: number,
  orderItemId: number,
  expectedStatus: "pending" | "processing",
  status: "processing" | "shipped" | "delivered" | "cancelled",
  tracking?: { carrier: string; number: string },
) {
  let reindex: number[] = [];
  const result = await db.transaction(async (tx): Promise<UpdatedVendorOrderItem | null> => {
    const changedAt = new Date();
    // bkz. satıcı denetimi VB-9: aynı siparişin kalem geçişleri sıraya girer.
    if (!(await lockOrderRowForItem(tx, orderItemId))) return null;
    if (status === "cancelled") {
      const [current] = await tx
        .select({ shipmentId: orderItems.shipmentId })
        .from(orderItems)
        .where(and(eq(orderItems.id, orderItemId), eq(orderItems.vendorId, vendorId)))
        .limit(1);
      if (current && isPttLocked(await findShipmentProviderStatus(tx, current.shipmentId))) {
        throw new ShipmentProviderRegisteredError();
      }
    }
    const [row] = await tx
      .update(orderItems)
      .set({
        vendorStatus: status,
        ...(status === "shipped" && tracking
          ? { trackingCarrier: tracking.carrier, trackingNumber: tracking.number, shippedAt: changedAt }
          : {}),
        ...(status === "cancelled" ? { cancelledAt: changedAt } : {}),
      })
      .where(and(
        eq(orderItems.id, orderItemId),
        eq(orderItems.vendorId, vendorId),
        eq(orderItems.vendorStatus, expectedStatus),
      ))
      .returning();
    if (!row) return null;
    if (status === "cancelled") {
      const outcome = await finalizeOrderItemCancellationTx(tx, row, changedAt, VENDOR_CANCEL_REFUND);
      reindex = outcome.reindex;
      return { ...row, refundAmount: outcome.itemRefundAmount, shippingRefundAmount: outcome.shippingRefundAmount };
    }
    await recomputeOrderStatus(tx, row.orderId);
    // bkz. kargo/PTT denetim raporu Faz 2 (2026-09-10) bölüm 11: satıcı
    // "shipped" işaretlerken, bağlı Shipment'ı da senkronize et (iptal için
    // bkz. finalizeOrderItemCancellationTx). Eski trackingCarrier/
    // trackingNumber/shippedAt davranışı YUKARIDA DEĞİŞMEDEN duruyor.
    if (status === "shipped") {
      await syncShipmentAfterItemStatusChange(tx, row.shipmentId, status, tracking);
    }
    return row;
  });
  // bkz. PL-7: stok geri gelip yeniden aktifleşen bireysel ürün aramaya dönsün.
  syncProductsToIndexAfterCommit(reindex);
  return result;
}

export async function getInvoiceRecipient(vendorId:number, itemId:number) {
  const [row] = await db.select({recipient: sql`case when ${orders.billingAddress} is not null then jsonb_build_object(
      'company', ${orders.billingAddress}->'company',
      'fullName', ${orders.billingAddress}->'fullName',
      'addressLine', ${orders.billingAddress}->'addressLine',
      'district', ${orders.billingAddress}->'district',
      'city', ${orders.billingAddress}->'city',
      'zipCode', ${orders.billingAddress}->'zipCode') end`})
    .from(orderItems).innerJoin(orders,eq(orderItems.orderId,orders.id))
    .innerJoin(vendors,eq(orderItems.vendorId,vendors.id))
    .where(and(eq(orderItems.id,itemId),eq(orderItems.vendorId,vendorId),
      eq(vendors.vendorType,"business"),eq(orders.paymentStatus,"paid"),
      inArray(orderItems.vendorStatus,[...CONTACT_VISIBLE_ITEM_STATUSES]))).limit(1);
  return row?.recipient;
}
