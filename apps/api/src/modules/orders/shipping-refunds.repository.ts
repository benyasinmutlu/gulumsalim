// =============================================================================
// Kargo ücreti iadesi (ödeme sepeti v2, bkz. order_shipping_charges).
// =============================================================================
// Mesafeli Sözleşmeler Yönetmeliği md.15: cayma/iptalde satıcı teslim
// masrafları dahil tüm ödemeleri iade eder. Kargo ücreti satıcı başına ayrı
// bir iyzico sepet kalemi olarak tahsil edilir; bir satıcının siparişteki SON
// canlı kalemi (müşteri, satıcı, yönetici ya da sistem iptaliyle veya iade
// edilerek) kapanınca o satıcının kargo ücreti iade borcu açılır
// (refund_status: none -> pending). Kısmi iptal/iadede kargo iade edilmez
// (kalan kalemler yine o kargoyla gider/gitti).
//
// Para iadesi kalem iadeleriyle AYNI akıştır (bkz. admin-refunds.*): önce
// claim (pending -> refunding, istenen tutar + conversationId yazılır), DB
// transaction'ı DIŞINDA iyzico kalem iadesi (kargo kaleminin
// paymentTransactionId'si), sonra imzalı yanıtla commit (refunded + muhasebe
// olayı). Sonuç belirsizse kayıt "refunding" kalır; otomatik tekrar YOK, admin
// iyzico panelinden kontrol edip mutabakat yapar.
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "../../db/client";
import { customers, orderItems, orderShippingCharges, orders, vendors } from "../../db/schema/index";
import { resolveShippingRefundAmount } from "../accounting/accounting-money";
import { shippingRefundCompletedEvent, type RefundAmountSource } from "../accounting/accounting-events";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class ShippingRefundNotFoundError extends Error {}
export class InvalidShippingRefundStateError extends Error {}
export class MissingShippingPaymentInfoError extends Error {}

const CLOSED_ITEM_STATUSES = new Set(["cancelled", "refunded"]);

// SAF: satıcının bu siparişteki kalemlerinin hepsi kapandı mı (iptal/iade)?
export function isVendorShippingRefundDue(vendorItemStatuses: readonly string[]): boolean {
  return vendorItemStatuses.length > 0 && vendorItemStatuses.every((status) => CLOSED_ITEM_STATUSES.has(status));
}

export interface ShippingRefundDue {
  shippingChargeId: number;
  // Müşteriye iade edilecek kargo ücreti (tahsil edilenle sınırlı).
  amount: string;
}

// Kalem iptal/iade transaction'ı İÇİNDE çağrılır (sipariş satırı kilitli
// olmalı - eşzamanlı iki "son kalem" geçişi birbirini görmeden kargoyu
// atlamasın). Satıcının son kalemi kapandıysa ve kargo kalemi gerçekten
// tahsil edildiyse iade borcu açar; idempotenttir (yalnız none -> pending).
export async function markVendorShippingRefundDueTx(
  tx: Tx,
  orderId: number,
  vendorId: number,
  at: Date = new Date(),
): Promise<ShippingRefundDue | null> {
  const [order] = await tx
    .select({ paymentStatus: orders.paymentStatus })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  if (order?.paymentStatus !== "paid") return null;
  const items = await tx
    .select({ vendorStatus: orderItems.vendorStatus })
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), eq(orderItems.vendorId, vendorId)));
  if (!isVendorShippingRefundDue(items.map((item) => item.vendorStatus))) return null;
  const [charge] = await tx
    .update(orderShippingCharges)
    .set({ refundStatus: "pending", refundRequestedAt: at })
    .where(and(
      eq(orderShippingCharges.orderId, orderId),
      eq(orderShippingCharges.vendorId, vendorId),
      eq(orderShippingCharges.refundStatus, "none"),
      isNotNull(orderShippingCharges.paymentTransactionId),
    ))
    .returning({ id: orderShippingCharges.id, amount: orderShippingCharges.amount, paidAmount: orderShippingCharges.paidAmount });
  if (!charge) return null;
  return { shippingChargeId: charge.id, amount: resolveShippingRefundAmount(charge.amount, charge.paidAmount) };
}

// Kalem iadesi tamamlandıktan sonra aynı satıcının bekleyen kargo iadesi.
export async function findPendingShippingRefund(orderId: number, vendorId: number) {
  const [row] = await db
    .select({ id: orderShippingCharges.id })
    .from(orderShippingCharges)
    .where(and(
      eq(orderShippingCharges.orderId, orderId),
      eq(orderShippingCharges.vendorId, vendorId),
      eq(orderShippingCharges.refundStatus, "pending"),
    ))
    .limit(1);
  return row ?? null;
}

export type ShippingRefundStatus = "pending" | "refunding" | "refunded";

export async function listShippingRefunds(status?: ShippingRefundStatus) {
  const rows = await db
    .select({
      id: orderShippingCharges.id,
      orderNumber: orders.orderNumber,
      vendorStoreName: vendors.storeName,
      customerName: customers.fullName,
      amount: orderShippingCharges.amount,
      paidAmount: orderShippingCharges.paidAmount,
      refundStatus: orderShippingCharges.refundStatus,
      refundRequestedAt: orderShippingCharges.refundRequestedAt,
      refundedAmount: orderShippingCharges.refundedAmount,
      providerRefundRef: orderShippingCharges.providerRefundRef,
      refundedAt: orderShippingCharges.refundedAt,
    })
    .from(orderShippingCharges)
    .innerJoin(orders, eq(orders.id, orderShippingCharges.orderId))
    .innerJoin(vendors, eq(vendors.id, orderShippingCharges.vendorId))
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(status ? eq(orderShippingCharges.refundStatus, status) : inArray(orderShippingCharges.refundStatus, ["pending", "refunding", "refunded"]))
    .orderBy(desc(orderShippingCharges.refundRequestedAt))
    .limit(200);
  return rows.map((row) => ({
    ...row,
    refundAmount: row.refundedAmount ?? resolveShippingRefundAmount(row.amount, row.paidAmount),
  }));
}

export interface ShippingRefundClaim {
  shippingChargeId: number;
  orderId: number;
  orderNumber: string;
  vendorId: number;
  customerId: number;
  paymentTransactionId: string;
  refundAmount: string;
  conversationId: string;
}

// pending -> refunding. İstenen tutar ve conversationId claim ile yazılır
// (sonuç belirsiz kalırsa admin iyzico panelinde bu referansla arar).
export async function claimShippingRefundForRelease(shippingChargeId: number): Promise<ShippingRefundClaim> {
  return db.transaction(async (tx) => {
    const [charge] = await tx
      .update(orderShippingCharges)
      .set({ refundStatus: "refunding" })
      .where(and(eq(orderShippingCharges.id, shippingChargeId), eq(orderShippingCharges.refundStatus, "pending")))
      .returning({
        id: orderShippingCharges.id,
        orderId: orderShippingCharges.orderId,
        vendorId: orderShippingCharges.vendorId,
        amount: orderShippingCharges.amount,
        paidAmount: orderShippingCharges.paidAmount,
        paymentTransactionId: orderShippingCharges.paymentTransactionId,
      });
    if (!charge) {
      const [existing] = await tx.select({ id: orderShippingCharges.id }).from(orderShippingCharges).where(eq(orderShippingCharges.id, shippingChargeId)).limit(1);
      if (!existing) throw new ShippingRefundNotFoundError();
      throw new InvalidShippingRefundStateError();
    }
    // Hata transaction'ı geri alır: kayıt "pending" kalır.
    if (!charge.paymentTransactionId) throw new MissingShippingPaymentInfoError();
    const refundAmount = resolveShippingRefundAmount(charge.amount, charge.paidAmount);
    const conversationId = randomUUID();
    await tx
      .update(orderShippingCharges)
      .set({ refundedAmount: refundAmount, providerRefundRef: conversationId })
      .where(eq(orderShippingCharges.id, charge.id));
    const [order] = await tx
      .select({ orderNumber: orders.orderNumber, customerId: orders.customerId })
      .from(orders)
      .where(eq(orders.id, charge.orderId))
      .limit(1);
    if (!order) throw new Error("Sipariş bulunamadı");
    return {
      shippingChargeId: charge.id,
      orderId: charge.orderId,
      orderNumber: order.orderNumber,
      vendorId: charge.vendorId,
      customerId: order.customerId,
      paymentTransactionId: charge.paymentTransactionId,
      refundAmount,
      conversationId,
    };
  });
}

export interface ShippingRefundConfirmation {
  refundedAmount: string;
  amountSource: RefundAmountSource;
  providerRefundRef: string | null;
  providerPaymentId: string | null;
}

// iyzico çağrısı başarılı olduktan SONRA: refunding -> refunded + muhasebe
// olayı tek transaction'da.
export async function commitShippingRefundRelease(shippingChargeId: number, confirmation: ShippingRefundConfirmation) {
  return db.transaction(async (tx) => {
    const refundedAt = new Date();
    const [charge] = await tx
      .update(orderShippingCharges)
      .set({
        refundStatus: "refunded",
        refundedAt,
        refundedAmount: confirmation.refundedAmount,
        providerRefundRef: confirmation.providerRefundRef,
      })
      .where(and(eq(orderShippingCharges.id, shippingChargeId), eq(orderShippingCharges.refundStatus, "refunding")))
      .returning();
    if (!charge) throw new InvalidShippingRefundStateError();
    const [order] = await tx.select({ customerId: orders.customerId }).from(orders).where(eq(orders.id, charge.orderId)).limit(1);
    await enqueueAccountingEventTx(tx, shippingRefundCompletedEvent({
      shippingChargeId: charge.id,
      orderId: charge.orderId,
      vendorId: charge.vendorId,
      customerId: order?.customerId ?? 0,
      refundedAmount: confirmation.refundedAmount,
      amountSource: confirmation.amountSource,
      providerRefundRef: confirmation.providerRefundRef,
      providerPaymentId: confirmation.providerPaymentId,
      confirmation: "provider_response",
      refundedAt,
    }));
    return charge;
  });
}

export async function resetShippingRefundClaim(shippingChargeId: number): Promise<boolean> {
  const rows = await db
    .update(orderShippingCharges)
    .set({ refundStatus: "pending", refundedAmount: null, providerRefundRef: null })
    .where(and(eq(orderShippingCharges.id, shippingChargeId), eq(orderShippingCharges.refundStatus, "refunding")))
    .returning({ id: orderShippingCharges.id });
  return rows.length === 1;
}

// Admin iyzico panelinde iadenin yapıldığını doğruladı: sağlayıcıya ikinci
// istek GÖNDERİLMEZ, claim'de istenen tutar kaydedilir.
export async function confirmShippingRefundAfterProviderCheck(shippingChargeId: number) {
  return db.transaction(async (tx) => {
    const refundedAt = new Date();
    const [current] = await tx
      .select({ refundedAmount: orderShippingCharges.refundedAmount, amount: orderShippingCharges.amount, paidAmount: orderShippingCharges.paidAmount })
      .from(orderShippingCharges)
      .where(and(eq(orderShippingCharges.id, shippingChargeId), eq(orderShippingCharges.refundStatus, "refunding")))
      .limit(1);
    if (!current) throw new InvalidShippingRefundStateError();
    const refundedAmount = current.refundedAmount ?? resolveShippingRefundAmount(current.amount, current.paidAmount);
    const [charge] = await tx
      .update(orderShippingCharges)
      .set({ refundStatus: "refunded", refundedAt, refundedAmount })
      .where(and(eq(orderShippingCharges.id, shippingChargeId), eq(orderShippingCharges.refundStatus, "refunding")))
      .returning();
    if (!charge) throw new InvalidShippingRefundStateError();
    const [order] = await tx.select({ customerId: orders.customerId }).from(orders).where(eq(orders.id, charge.orderId)).limit(1);
    await enqueueAccountingEventTx(tx, shippingRefundCompletedEvent({
      shippingChargeId: charge.id,
      orderId: charge.orderId,
      vendorId: charge.vendorId,
      customerId: order?.customerId ?? 0,
      refundedAmount,
      amountSource: "requested_amount",
      providerRefundRef: charge.providerRefundRef,
      providerPaymentId: null,
      confirmation: "manual_provider_check",
      refundedAt,
    }));
    return charge;
  });
}
