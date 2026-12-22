import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orders } from "../../db/schema/index";
import { lockOrderRowForItem, syncProductsToIndexAfterCommit } from "./order.repository";
import { finalizeOrderItemCancellationTx, findShipmentProviderStatus, isPttLocked } from "../vendors/vendor-orders.repository";

// bkz. satın alma denetimi PF-9: müşteri, ödemesi alınmış ama henüz
// kargoya verilmemiş (ve PTT ön kabulü oluşmamış) bir kalemi kendisi iptal
// edebilir. Satıcı/admin iptaliyle AYNI paylaşılan akış çalışır
// (finalizeOrderItemCancellationTx): stok geri yüklenir, iade yükümlülüğü
// (order_refunds source='customer_cancel', item_received: iade kargosu yok)
// ve muhasebe olayı (cancelledBy='customer') açılır, sipariş durumu ve
// Shipment senkronlanır. Para iadesi admin "İadeler" ekranından tetiklenir.
export const CUSTOMER_CANCELLABLE_ITEM_STATUSES = ["pending", "processing"] as const;
export const CUSTOMER_CANCEL_REFUND_REASON = "Müşteri, ödemesi alınmış kalemi kargoya verilmeden önce iptal etti";

export class CustomerCancelItemNotFoundError extends Error {}
export class CustomerCancelNotAllowedError extends Error {}

export function isCustomerCancellable(input: {
  paymentStatus: string;
  vendorStatus: string;
  shipmentProviderStatus: string | null;
}): boolean {
  return input.paymentStatus === "paid"
    && (CUSTOMER_CANCELLABLE_ITEM_STATUSES as readonly string[]).includes(input.vendorStatus)
    && !isPttLocked(input.shipmentProviderStatus);
}

// Yetki (oturumdaki müşteri ya da imzalı sipariş erişim anahtarı) route'ta
// çözülür; burada kalemin GERÇEKTEN o siparişe ait olduğu denetlenir.
export async function cancelOrderItemByCustomer(orderNumber: string, orderItemId: number) {
  let reindex: number[] = [];
  const outcome = await db.transaction(async (tx) => {
    // bkz. satıcı denetimi VB-9: önce sipariş satırı kilitlenir.
    const lockedOrder = await lockOrderRowForItem(tx, orderItemId);
    if (!lockedOrder) throw new CustomerCancelItemNotFoundError();
    const [current] = await tx
      .select({
        orderNumber: orders.orderNumber,
        customerId: orders.customerId,
        vendorStatus: orderItems.vendorStatus,
        shipmentId: orderItems.shipmentId,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(eq(orderItems.id, orderItemId))
      .limit(1)
      .for("update", { of: orderItems });
    if (!current || current.orderNumber !== orderNumber) throw new CustomerCancelItemNotFoundError();
    if (lockedOrder.paymentStatus !== "paid") {
      throw new CustomerCancelNotAllowedError("Yalnız ödemesi tamamlanmış siparişlerin ürünleri iptal edilebilir");
    }
    if (!(CUSTOMER_CANCELLABLE_ITEM_STATUSES as readonly string[]).includes(current.vendorStatus)) {
      throw new CustomerCancelNotAllowedError("Kargoya verilmiş, teslim edilmiş veya iptal edilmiş bir ürün iptal edilemez; teslimattan sonra iade talebi oluşturabilirsiniz");
    }
    if (isPttLocked(await findShipmentProviderStatus(tx, current.shipmentId))) {
      throw new CustomerCancelNotAllowedError("Ürün kargo firmasına kaydedildiği için artık iptal edilemiyor; teslimattan sonra iade talebi oluşturabilirsiniz");
    }

    const changedAt = new Date();
    const [row] = await tx
      .update(orderItems)
      .set({ vendorStatus: "cancelled", cancelledAt: changedAt })
      .where(and(eq(orderItems.id, orderItemId), inArray(orderItems.vendorStatus, [...CUSTOMER_CANCELLABLE_ITEM_STATUSES])))
      .returning();
    if (!row) throw new CustomerCancelNotAllowedError("Ürün başka bir işlem tarafından güncellendi, sayfayı yenileyin");
    const cancellation = await finalizeOrderItemCancellationTx(tx, row, changedAt, {
      source: "customer_cancel",
      reason: CUSTOMER_CANCEL_REFUND_REASON,
    });
    reindex = cancellation.reindex;
    return {
      item: row,
      orderNumber: current.orderNumber,
      customerId: current.customerId,
      // Müşteriye söylenecek iade tutarları (kalem + satıcının son kalemiyse kargo).
      refundAmount: cancellation.itemRefundAmount,
      shippingRefundAmount: cancellation.shippingRefundAmount,
    };
  });
  syncProductsToIndexAfterCommit(reindex);
  return outcome;
}
