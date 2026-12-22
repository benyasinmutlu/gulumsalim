import { syncProductToIndexInBackground } from "../catalog/search-index.service";
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { customers, orderItems, orderRefunds, orders, vendorEarnings, vendors } from "../../db/schema/index";
import { refundCompletedEvent, type RefundAmountSource } from "../accounting/accounting-events";
import { resolveItemRefundAmount } from "../accounting/accounting-money";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";
import { debitRefundedEarningTx } from "../vendors/vendor-adjustments";
import { lockOrderRowForItem } from "../orders/order.repository";
import { markVendorShippingRefundDueTx } from "../orders/shipping-refunds.repository";

export class RefundNotFoundError extends Error {}
export class InvalidRefundStateError extends Error {}
export class MissingPaymentInfoError extends Error {}
export class InvalidRefundAmountError extends Error {}

export async function listRefunds(status?: "pending" | "approved" | "rejected" | "item_received" | "refunding" | "refunded") {
  const base = db
    .select({
      id: orderRefunds.id,
      reason: orderRefunds.reason,
      photos: orderRefunds.photos,
      status: orderRefunds.status,
      vendorNote: orderRefunds.vendorNote,
      adminNote: orderRefunds.adminNote,
      returnTrackingCarrier: orderRefunds.returnTrackingCarrier,
      returnTrackingNumber: orderRefunds.returnTrackingNumber,
      returnShippedAt: orderRefunds.returnShippedAt,
      receivedByVendorAt: orderRefunds.receivedByVendorAt,
      refundedAt: orderRefunds.refundedAt,
      requestedAt: orderRefunds.requestedAt,
      vendorStoreName: vendors.storeName,
      customerName: customers.fullName,
      orderNumber: orders.orderNumber,
      productNameSnapshot: orderItems.productNameSnapshot,
      total: orderItems.total,
      paidAmount: orderItems.paidAmount,
      campaignDiscount: orderItems.campaignDiscount,
      platformDiscount: orderItems.platformDiscount,
      paymentBasketVersion: orders.paymentBasketVersion,
      source: orderRefunds.source,
      refundedAmount: orderRefunds.refundedAmount,
      providerRefundRef: orderRefunds.providerRefundRef,
    })
    .from(orderRefunds)
    .innerJoin(vendors, eq(orderRefunds.vendorId, vendors.id))
    .innerJoin(customers, eq(orderRefunds.customerId, customers.id))
    .innerJoin(orderItems, eq(orderRefunds.orderItemId, orderItems.id))
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .orderBy(desc(orderRefunds.requestedAt));

  const rows = await (status ? base.where(eq(orderRefunds.status, status)) : base);
  // refundAmount: admin'in "Parayı İade Et" ile göndereceği (ya da gönderilmiş)
  // tutar - claimRefundForRelease ile aynı kural (bkz. resolveItemRefundAmount).
  return rows.map(({ campaignDiscount, platformDiscount, paymentBasketVersion, ...row }) => ({
    ...row,
    refundAmount: row.refundedAmount ?? resolveItemRefundAmount({
      total: row.total,
      paidAmount: row.paidAmount,
      campaignDiscount,
      platformDiscount,
      paymentBasketVersion,
    }).amount,
  }));
}

export async function countRefundsByStatus() {
  const rows = await db.select({ status: orderRefunds.status, count: sql<number>`COUNT(*)` }).from(orderRefunds).groupBy(orderRefunds.status);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.count)]));
}

// Satıcının bu kadar gündür yanıtlamadığı müşteri iade talebi yöneticiye
// "satıcı yanıt vermiyor" olarak gösterilir (admin rozeti + liste vurgusu).
export const STALE_VENDOR_REFUND_DAYS = 3;

export function staleVendorRefundCutoff(now = new Date()): Date {
  return new Date(now.getTime() - STALE_VENDOR_REFUND_DAYS * 24 * 60 * 60 * 1000);
}

export class RefundDecisionNotAllowedError extends Error {}

// bkz. satıcı denetimi C1 (2026-12-22): satıcı askıda/yanıt vermiyorsa müşteri
// iade talebi sonsuza dek "beklemede" kalıyordu. Yönetici, karar bekleyen
// (pending) bir MÜŞTERİ talebini satıcı adına gerekçeyle onaylar/reddeder;
// gerekçe admin_note'a, kim yaptığı denetim günlüğüne yazılır (route).
// Sonraki adımlar (müşteri iade kargosu, satıcının teslim alması, para iadesi)
// değişmez.
export async function decideRefundOnVendorBehalf(refundId: number, decision: "approved" | "rejected", reason: string) {
  const [row] = await db
    .update(orderRefunds)
    .set({ status: decision, adminNote: reason, processedAt: new Date() })
    .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.status, "pending"), eq(orderRefunds.source, "customer")))
    .returning();
  if (row) return row;
  const [existing] = await db
    .select({ status: orderRefunds.status, source: orderRefunds.source })
    .from(orderRefunds)
    .where(eq(orderRefunds.id, refundId))
    .limit(1);
  if (!existing) throw new RefundNotFoundError();
  throw new RefundDecisionNotAllowedError(
    existing.source !== "customer"
      ? "Bu kayıt bir iptal iadesidir; onay/red kararı gerekmez."
      : "Bu talep için zaten karar verilmiş.",
  );
}

// releaseRefund'ın (bkz. admin-refunds.service.ts) iyzico çağrısından ÖNCE
// ihtiyaç duyduğu bilgiler - dış API isteği bir DB transaction'ının İÇİNDE
// yapılmamalı (bağlantıyı ağ round-trip'i boyunca kilitli tutar, bkz.
// checkout.service.ts startCheckout'taki aynı prensip). Bu yüzden okuma ve
// nihai yazma (commitRefundRelease) iki ayrı adım.
export async function claimRefundForRelease(refundId: number) {
  return db.transaction(async (tx) => {
    const [refund] = await tx
      .update(orderRefunds)
      .set({ status: "refunding" })
      .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.status, "item_received")))
      .returning({ id: orderRefunds.id, orderItemId: orderRefunds.orderItemId, vendorId: orderRefunds.vendorId });
    if (!refund) {
      const [existing] = await tx.select({ id: orderRefunds.id }).from(orderRefunds).where(eq(orderRefunds.id, refundId)).limit(1);
      if (!existing) throw new RefundNotFoundError();
      throw new InvalidRefundStateError();
    }

    const [item] = await tx
      .select({
        orderId: orderItems.orderId,
        total: orderItems.total,
        paidAmount: orderItems.paidAmount,
        campaignDiscount: orderItems.campaignDiscount,
        platformDiscount: orderItems.platformDiscount,
        paymentTransactionId: orderItems.paymentTransactionId,
        productNameSnapshot: orderItems.productNameSnapshot,
      })
      .from(orderItems)
      .where(eq(orderItems.id, refund.orderItemId))
      .limit(1);
    if (!item) throw new Error("Sipariş kalemi bulunamadı");

    const [order] = await tx
      .select({
        paymentId: orders.paymentTransactionId,
        paymentBasketVersion: orders.paymentBasketVersion,
        orderNumber: orders.orderNumber,
        customerId: orders.customerId,
      })
      .from(orders)
      .where(eq(orders.id, item.orderId))
      .limit(1);
    const [orderItemCount] = await tx
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(orderItems)
      .where(eq(orderItems.orderId, item.orderId));

    // Yeni siparislerde guvenli kalem-bazli Refund kullanilir. Eski kayitlarda
    // kalem transaction id yoksa Refund V2 yalniz tek kalemli sipariste
    // kullanilabilir; cok kalemde hangi urunun iade edilecegi belirsizdir.
    const refundTarget = item.paymentTransactionId
      ? { mode: "item" as const, id: item.paymentTransactionId }
      : (order?.paymentId && orderItemCount?.count === 1
          ? { mode: "payment" as const, id: order.paymentId }
          : null);
    if (!refundTarget) throw new MissingPaymentInfoError();

    // bkz. muhasebe denetim raporu B4: iade, iyzico'nun bu kalem için tahsil
    // ettiği tutarı (paid_amount) aşamaz; bilinmiyorsa eski davranış (kalem
    // toplamı). Sepet v2'de kalem net tutarla tahsil edildiği için iade net
    // tutardır (kargo ayrı kalemdir, bkz. shipping-refunds.repository.ts).
    // İstenen tutar ve bu isteğin conversationId'si claim ile birlikte
    // yazılır: sonuç belirsiz kalırsa admin iyzico panelinde bu referansla arar
    // ve elle onay (confirmRefundReleaseAfterProviderCheck) aynı tutarı kaydeder.
    const { amount: refundAmount, basis: refundAmountBasis } = resolveItemRefundAmount({
      total: item.total,
      paidAmount: item.paidAmount,
      campaignDiscount: item.campaignDiscount,
      platformDiscount: item.platformDiscount,
      paymentBasketVersion: order?.paymentBasketVersion,
    });
    if (refundAmount === "0.00") throw new InvalidRefundAmountError();
    const conversationId: string = randomUUID();
    await tx
      .update(orderRefunds)
      .set({ refundedAmount: refundAmount, providerRefundRef: conversationId })
      .where(eq(orderRefunds.id, refund.id));

    const [earning] = await tx
      .select({ netAmount: vendorEarnings.netAmount })
      .from(vendorEarnings)
      .where(eq(vendorEarnings.orderItemId, refund.orderItemId))
      .limit(1);

    return {
      refundId: refund.id,
      orderItemId: refund.orderItemId,
      orderId: item.orderId,
      // Müşteriye "iadeniz yapıldı" bildirimi için.
      orderNumber: order?.orderNumber ?? null,
      customerId: order?.customerId ?? null,
      productNameSnapshot: item.productNameSnapshot,
      vendorId: refund.vendorId,
      itemTotal: item.total,
      refundAmount,
      refundAmountBasis,
      conversationId,
      refundTarget,
      vendorNetEarning: earning?.netAmount ?? null,
    };
  });
}

// bkz. kullanıcı isteği: "ürün satıcıya teslim edildiğinden emin
// olduğumuzda müşteriye parasını iade edeceğiz" - iyzico çağrısı zaten
// BAŞARILI olduktan sonra (bkz. admin-refunds.service.ts releaseRefund)
// çağrılır: iade kaydı + sipariş kalemi durumu + satıcı cüzdanından
// düşülen kazanç tek transaction'da, ya hep ya hiç. Satıcının cüzdanından
// düşülen tutar GREATEST(0, ...) ile taban sınırlanır - kazancını zaten
// harcamış/çekmiş bir satıcının bakiyesi negatife düşmesin diye (bunun
// muhasebe kaydı zaten vendor_earnings/order_refunds tablolarında kalıcı).
export interface RefundProviderConfirmation {
  refundedAmount: string;
  amountSource: RefundAmountSource;
  providerRefundRef: string | null;
  providerPaymentId: string | null;
}

export async function commitRefundRelease(
  refundId: number,
  orderItemId: number,
  vendorId: number,
  netEarningToDeduct: string | null,
  confirmation: RefundProviderConfirmation,
) {
  const committed = await db.transaction(async (tx) => {
    const refundedAt = new Date();
    // Sipariş satırı önce kilitlenir (VB-9 kilit sırası): aynı satıcının son
    // iki kalemi eşzamanlı iade/iptal edilirse kargo iadesi kaçmasın.
    await lockOrderRowForItem(tx, orderItemId);
    const [refund] = await tx
      .update(orderRefunds)
      .set({
        status: "refunded",
        refundedAt,
        refundedAmount: confirmation.refundedAmount,
        providerRefundRef: confirmation.providerRefundRef,
      })
      .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.status, "refunding")))
      .returning();
    if (!refund) throw new Error("İade kaydı güncellenemedi");

    const [item] = await tx
      .update(orderItems)
      .set({ vendorStatus: "refunded" })
      .where(eq(orderItems.id, orderItemId))
      .returning({ orderId: orderItems.orderId, productId: orderItems.productId });
    if (!item) throw new Error("Sipariş kalemi bulunamadı");
    // Satıcının son canlı kalemi iade edildiyse kargo ücreti iade borcu açılır
    // (sepet v2; idempotent - iptalde zaten açılmışsa no-op).
    await markVendorShippingRefundDueTx(tx, item.orderId, vendorId, refundedAt);

    // Escrow: kazanç serbest bırakılmadıysa bakiyede yoktur (düşülecek bir şey
    // yok); bırakılmışsa bakiyeden düşülür, yetmeyen kısım refund_clawback
    // kesintisine yazılır (bkz. vendors/vendor-adjustments.ts).
    const debit = netEarningToDeduct
      ? await debitRefundedEarningTx(tx, { vendorId, orderItemId, refundId: refund.id })
      : null;

    // bkz. muhasebe denetim raporu §8.5: iade olayı, iade kaydıyla AYNI
    // transaction'da outbox'a yazılır (iade faturası / cari düzeltme için).
    await enqueueAccountingEventTx(tx, refundCompletedEvent({
      refundId: refund.id,
      orderItemId,
      orderId: item.orderId,
      vendorId,
      customerId: refund.customerId,
      source: refund.source,
      refundedAmount: confirmation.refundedAmount,
      amountSource: confirmation.amountSource,
      providerRefundRef: confirmation.providerRefundRef,
      providerPaymentId: confirmation.providerPaymentId,
      confirmation: "provider_response",
      refundedAt,
      vendorWalletDebit: debit?.walletDebit ?? null,
    }));

    return { refund: refund, productId: item.productId };
  });
  syncProductToIndexInBackground(committed.productId, "iade sonrası satış");
  return committed.refund;
}

export async function resetRefundReleaseClaim(refundId: number): Promise<boolean> {
  const rows = await db
    .update(orderRefunds)
    .set({ status: "item_received", refundedAmount: null, providerRefundRef: null })
    .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.status, "refunding")))
    .returning({ id: orderRefunds.id });
  return rows.length === 1;
}

// Ag hatasi/imza uyusmazligi sonrasi 'refunding' kalan kaydi admin iyzico
// panelinden dogruladiktan sonra yerel muhasebeye guvenle yansitir. Provider'a
// ikinci bir para iadesi istegi GONDERMEZ.
export async function confirmRefundReleaseAfterProviderCheck(refundId: number) {
  const committed = await db.transaction(async (tx) => {
    const [claimed] = await tx.select({ orderItemId: orderRefunds.orderItemId }).from(orderRefunds).where(eq(orderRefunds.id, refundId)).limit(1);
    if (claimed) await lockOrderRowForItem(tx, claimed.orderItemId);
    const [refund] = await tx
      .select({
        orderItemId: orderRefunds.orderItemId,
        vendorId: orderRefunds.vendorId,
        refundedAmount: orderRefunds.refundedAmount,
        providerRefundRef: orderRefunds.providerRefundRef,
      })
      .from(orderRefunds)
      .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.status, "refunding")))
      .limit(1);
    if (!refund) throw new InvalidRefundStateError();
    const [item] = await tx
      .select({ orderId: orderItems.orderId, productId: orderItems.productId, total: orderItems.total })
      .from(orderItems)
      .where(eq(orderItems.id, refund.orderItemId))
      .limit(1);
    if (!item) throw new Error("Sipariş kalemi bulunamadı");
    // Claim sırasında istenen tutar yazılır; bu alanın olmadığı (bu sürümden
    // önce claim edilmiş) kayıtlarda eski kod iyzico'ya kalem toplamını gönderdi.
    const refundedAmount = refund.refundedAmount ?? item.total;
    const amountSource: RefundAmountSource = refund.refundedAmount ? "requested_amount" : "legacy_item_total";
    const refundedAt = new Date();
    const [earning] = await tx
      .select({ netAmount: vendorEarnings.netAmount })
      .from(vendorEarnings)
      .where(eq(vendorEarnings.orderItemId, refund.orderItemId))
      .limit(1);
    const [updated] = await tx
      .update(orderRefunds)
      .set({ status: "refunded", refundedAt, refundedAmount })
      .where(and(eq(orderRefunds.id, refundId), eq(orderRefunds.status, "refunding")))
      .returning();
    if (!updated) throw new InvalidRefundStateError();
    await tx.update(orderItems).set({ vendorStatus: "refunded" }).where(eq(orderItems.id, refund.orderItemId));
    await markVendorShippingRefundDueTx(tx, item.orderId, refund.vendorId, refundedAt);
    const debit = earning?.netAmount
      ? await debitRefundedEarningTx(tx, { vendorId: refund.vendorId, orderItemId: refund.orderItemId, refundId })
      : null;
    await enqueueAccountingEventTx(tx, refundCompletedEvent({
      refundId,
      orderItemId: refund.orderItemId,
      orderId: item.orderId,
      vendorId: refund.vendorId,
      customerId: updated.customerId,
      source: updated.source,
      refundedAmount,
      amountSource,
      providerRefundRef: refund.providerRefundRef,
      providerPaymentId: null,
      confirmation: "manual_provider_check",
      refundedAt,
      vendorWalletDebit: debit?.walletDebit ?? null,
    }));
    return { refund: updated, productId: item.productId };
  });
  syncProductToIndexInBackground(committed.productId, "iade sonrası satış");
  return committed.refund;
}
