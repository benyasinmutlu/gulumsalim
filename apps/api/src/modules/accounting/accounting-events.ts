// =============================================================================
// Muhasebe olay kataloğu (SAF: DB/ağ yok).
// =============================================================================
// Her finansal durum değişikliği, iş transaction'ı içinde bu dosyadaki
// builder'larla üretilen TEK bir outbox olayı yazar. Payload yalnız kimlik,
// tutar, tarih ve satıcı bilgisi taşır; belge (fatura/iade faturası/komisyon
// faturası) eşlemesini sağlayıcı seçildiğinde mapper/adapter kurar. Tutarlar
// kesin ondalık string ("149.90"), tarihler ISO-8601 UTC'dir. Anahtarlar
// deterministiktir: geriye dönük doldurma (backfill) aynı anahtarları üretir.
import type {
  ACCOUNTING_AGGREGATE_TYPES,
  ACCOUNTING_EVENT_TYPES,
  ACCOUNTING_OUTBOX_STATUSES,
} from "../../db/schema/accounting";
import { exactMoney, normalizeMoney } from "./accounting-money";

export type AccountingEventType = (typeof ACCOUNTING_EVENT_TYPES)[number];
export type AccountingAggregateType = (typeof ACCOUNTING_AGGREGATE_TYPES)[number];
export type AccountingOutboxStatus = (typeof ACCOUNTING_OUTBOX_STATUSES)[number];

// Para birimi bugün yalnız TRY (bkz. checkout.service.ts iyzico çağrıları).
type Currency = "TRY";

export interface OrderPaidItemPayload {
  orderItemId: number;
  vendorId: number;
  productId: number;
  variantId: number | null;
  quantity: number;
  unitPrice: string;
  total: string;
  // iyzico itemTransactions[].paidPrice (indirim düşülmüş/kargo payı eklenmiş
  // olabilir); sağlayıcıdan okunamadıysa null.
  paidAmount: string | null;
  paymentTransactionId: string | null;
}

export interface OrderPaidPayload {
  orderId: number;
  orderNumber: string;
  customerId: number;
  paidAt: string;
  paymentProvider: string;
  paymentId: string | null;
  currency: Currency;
  subtotal: string;
  discountAmount: string;
  shippingFee: string;
  total: string;
  couponId: number | null;
  campaignId: number | null;
  items: OrderPaidItemPayload[];
  // Ödeme sepeti v2: satıcı başına ayrı tahsil edilen kargo kalemleri (kalem
  // paidAmount'ları artık kargo payı taşımaz). v1 siparişlerde boş dizi.
  shippingCharges: OrderPaidShippingChargePayload[];
}

export interface OrderPaidShippingChargePayload {
  shippingChargeId: number;
  vendorId: number;
  amount: string;
  paidAmount: string | null;
  paymentTransactionId: string | null;
}

// Satıcının siparişteki son kalemi iptal/iade olunca müşteriye iade edilen
// kargo ücreti (Mesafeli Sözleşmeler Yönetmeliği md.15). Kargo ücreti
// platformundur: satıcı carisine/hakedişine dokunmaz.
export interface ShippingRefundCompletedPayload {
  shippingChargeId: number;
  orderId: number;
  vendorId: number;
  customerId: number;
  refundedAmount: string;
  amountSource: RefundAmountSource;
  providerRefundRef: string | null;
  providerPaymentId: string | null;
  confirmation: "provider_response" | "manual_provider_check";
  refundedAt: string;
  currency: Currency;
}

export interface OrderItemCancelledAfterPaymentPayload {
  orderItemId: number;
  orderId: number;
  vendorId: number;
  quantity: number;
  total: string;
  paidAmount: string | null;
  cancelledAt: string;
  // bkz. satıcı denetimi VB-1: admin de ödenmiş kalemi iptal edebilir.
  // bkz. PF-9: müşteri kargodan önce iptal edebilir.
  cancelledBy: "vendor" | "admin" | "customer";
  // Aynı transaction'da açılan iade yükümlülüğü (order_refunds.source=
  // 'vendor_cancel'). Para iadesi admin onayıyla ayrıca yapılır.
  refundId: number | null;
  currency: Currency;
}

export interface OrderItemDeliveredPayload {
  orderItemId: number;
  orderId: number;
  vendorId: number;
  deliveredAt: string;
  total: string;
  paidAmount: string | null;
  // vendor_earnings satırına yazılan hakediş/komisyon (bugünkü kod: brüt =
  // kalem toplamı, oran teslim anındaki satıcı oranı).
  commissionRate: string;
  grossAmount: string;
  commissionAmount: string;
  netAmount: string;
  currency: Currency;
}

export type RefundAmountSource = "provider_response" | "requested_amount" | "legacy_item_total";

export interface RefundCompletedPayload {
  refundId: number;
  orderItemId: number;
  orderId: number;
  vendorId: number;
  customerId: number;
  source: string;
  refundedAmount: string;
  amountSource: RefundAmountSource;
  providerRefundRef: string | null;
  providerPaymentId: string | null;
  // provider_response: imzalı iyzico yanıtı; manual_provider_check: sonuç
  // belirsiz kaldıktan sonra admin iyzico panelinden doğruladı.
  confirmation: "provider_response" | "manual_provider_check";
  refundedAt: string;
  // Satıcı cüzdanından düşülmek istenen net hakediş (GREATEST(0, ...) ile
  // tabanlandığı için gerçekte düşülen daha az olabilir - denetim H3).
  vendorWalletDebit: string | null;
  currency: Currency;
}

export interface PayoutPaidPayload {
  payoutId: number;
  vendorId: number;
  amount: string;
  transferReference: string | null;
  requestedAt: string;
  paidAt: string;
  processedBy: number | null;
  currency: Currency;
}

export interface PaymentOrphanedPayload {
  orderId: number;
  orderNumber: string;
  paymentId: string | null;
  paidPrice: string | null;
  price: string | null;
  // Geç gelen başarılı ödemeyi bulan siparişin o anki durumu (ör. failed).
  orderPaymentStatus: string;
  detectedAt: string;
  currency: Currency;
  // bkz. satın alma denetimi PF-1 takibi: callback (geç gelen dönüş) ya da
  // postmortem (kapanmış siparişi iyzico'ya yeniden soran periyodik iş).
  // Eski kayıtlarda yok = callback.
  detectedBy?: "callback" | "postmortem";
  // false: iyzico SUCCESS dedi ama imza/tutar/kalem doğrulaması geçmedi.
  verified?: boolean;
}

// Satıcı kesinti defteri kaydı (bkz. vendor-adjustments.ts). Satıcı carisine
// borç: geç kargo/aldatıcı satış cezası, AI kullanım bedeli, iade geri alımı.
export interface VendorAdjustmentRecordedPayload {
  adjustmentId: number;
  vendorId: number;
  kind: string;
  amount: string;
  orderItemId: number | null;
  refType: string | null;
  refId: string | null;
  reason: string;
  createdByAdminId: number | null;
  recordedAt: string;
  currency: Currency;
}

export interface VendorAdjustmentReversedPayload {
  adjustmentId: number;
  vendorId: number;
  kind: string;
  amount: string;
  // İptal anında zaten mahsup edilmiş (satıcıya geri yazılan) tutar.
  settledAmountRefunded: string;
  reversedByAdminId: number | null;
  reason: string;
  reversedAt: string;
  currency: Currency;
}

// Satıcıya kesilen kullandıkça öde yapay zekâ ücreti (bkz. modules/ai-media).
// chargeTry satıcının ödemesinden düşülür; costTry platformun fal.ai maliyeti
// (TL karşılığı), fark platform hizmet geliridir.
export interface AiUsageChargedPayload {
  jobId: number;
  vendorId: number;
  productId: number | null;
  model: string;
  costUsd: string;
  fxRate: string;
  costTry: string;
  chargeTry: string;
  chargedAt: string;
  currency: Currency;
}

export interface AccountingEventPayloadMap {
  "order.paid": OrderPaidPayload;
  "order_item.cancelled_after_payment": OrderItemCancelledAfterPaymentPayload;
  "order_item.delivered": OrderItemDeliveredPayload;
  "refund.completed": RefundCompletedPayload;
  "payout.paid": PayoutPaidPayload;
  "payment.orphaned": PaymentOrphanedPayload;
  "vendor_adjustment.recorded": VendorAdjustmentRecordedPayload;
  "vendor_adjustment.reversed": VendorAdjustmentReversedPayload;
  "ai_usage.charged": AiUsageChargedPayload;
  "shipping_refund.completed": ShippingRefundCompletedPayload;
}

export interface AccountingEventInput<T extends AccountingEventType = AccountingEventType> {
  eventType: T;
  aggregateType: AccountingAggregateType;
  aggregateId: number;
  orderId: number | null;
  vendorId: number | null;
  idempotencyKey: string;
  payload: AccountingEventPayloadMap[T];
  // Varsayılan pending. needs_review: worker otomatik işlemez (insan kararı).
  initialStatus: Extract<AccountingOutboxStatus, "pending" | "needs_review">;
}

export const accountingIdempotencyKey = {
  orderPaid: (orderId: number) => `order.paid:${orderId}`,
  orderItemCancelledAfterPayment: (orderItemId: number) => `order_item.cancelled_after_payment:${orderItemId}`,
  orderItemDelivered: (orderItemId: number) => `order_item.delivered:${orderItemId}`,
  refundCompleted: (refundId: number) => `refund.completed:${refundId}`,
  payoutPaid: (payoutId: number) => `payout.paid:${payoutId}`,
  paymentOrphaned: (orderId: number, paymentId: string | null) => `payment.orphaned:${orderId}:${paymentId ?? "unknown"}`,
  vendorAdjustmentRecorded: (adjustmentId: number) => `vendor_adjustment.recorded:${adjustmentId}`,
  vendorAdjustmentReversed: (adjustmentId: number) => `vendor_adjustment.reversed:${adjustmentId}`,
  aiUsageCharged: (jobId: number) => `ai_usage.charged:${jobId}`,
  shippingRefundCompleted: (shippingChargeId: number) => `shipping_refund.completed:${shippingChargeId}`,
};

export function shippingRefundCompletedEvent(input: {
  shippingChargeId: number;
  orderId: number;
  vendorId: number;
  customerId: number;
  refundedAmount: string;
  amountSource: RefundAmountSource;
  providerRefundRef: string | null;
  providerPaymentId: string | null;
  confirmation: ShippingRefundCompletedPayload["confirmation"];
  refundedAt: Date;
}): AccountingEventInput<"shipping_refund.completed"> {
  return {
    eventType: "shipping_refund.completed",
    aggregateType: "order_shipping_charge",
    aggregateId: input.shippingChargeId,
    orderId: input.orderId,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.shippingRefundCompleted(input.shippingChargeId),
    initialStatus: "pending",
    payload: {
      shippingChargeId: input.shippingChargeId,
      orderId: input.orderId,
      vendorId: input.vendorId,
      customerId: input.customerId,
      refundedAmount: exactMoney(input.refundedAmount),
      amountSource: input.amountSource,
      providerRefundRef: input.providerRefundRef,
      providerPaymentId: input.providerPaymentId,
      confirmation: input.confirmation,
      refundedAt: input.refundedAt.toISOString(),
      currency: "TRY",
    },
  };
}

export function vendorAdjustmentRecordedEvent(input: {
  adjustmentId: number;
  vendorId: number;
  kind: string;
  amount: string;
  orderItemId: number | null;
  orderId: number | null;
  refType: string | null;
  refId: string | null;
  reason: string;
  createdByAdminId: number | null;
  recordedAt: Date;
}): AccountingEventInput<"vendor_adjustment.recorded"> {
  return {
    eventType: "vendor_adjustment.recorded",
    aggregateType: "vendor_adjustment",
    aggregateId: input.adjustmentId,
    orderId: input.orderId,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.vendorAdjustmentRecorded(input.adjustmentId),
    initialStatus: "pending",
    payload: {
      adjustmentId: input.adjustmentId,
      vendorId: input.vendorId,
      kind: input.kind,
      amount: exactMoney(input.amount),
      orderItemId: input.orderItemId,
      refType: input.refType,
      refId: input.refId,
      reason: input.reason,
      createdByAdminId: input.createdByAdminId,
      recordedAt: iso(input.recordedAt),
      currency: "TRY",
    },
  };
}

export function vendorAdjustmentReversedEvent(input: {
  adjustmentId: number;
  vendorId: number;
  kind: string;
  amount: string;
  settledAmountRefunded: string;
  orderId: number | null;
  reversedByAdminId: number | null;
  reason: string;
  reversedAt: Date;
}): AccountingEventInput<"vendor_adjustment.reversed"> {
  return {
    eventType: "vendor_adjustment.reversed",
    aggregateType: "vendor_adjustment",
    aggregateId: input.adjustmentId,
    orderId: input.orderId,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.vendorAdjustmentReversed(input.adjustmentId),
    initialStatus: "pending",
    payload: {
      adjustmentId: input.adjustmentId,
      vendorId: input.vendorId,
      kind: input.kind,
      amount: exactMoney(input.amount),
      settledAmountRefunded: exactMoney(input.settledAmountRefunded),
      reversedByAdminId: input.reversedByAdminId,
      reason: input.reason,
      reversedAt: iso(input.reversedAt),
      currency: "TRY",
    },
  };
}

export function aiUsageChargedEvent(input: {
  jobId: number;
  vendorId: number;
  productId: number | null;
  model: string;
  costUsd: string;
  fxRate: string;
  costTry: string;
  chargeTry: string;
  chargedAt: Date;
}): AccountingEventInput<"ai_usage.charged"> {
  return {
    eventType: "ai_usage.charged",
    aggregateType: "ai_generation_job",
    aggregateId: input.jobId,
    orderId: null,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.aiUsageCharged(input.jobId),
    initialStatus: "pending",
    payload: {
      jobId: input.jobId,
      vendorId: input.vendorId,
      productId: input.productId,
      model: input.model,
      costUsd: input.costUsd,
      fxRate: input.fxRate,
      costTry: exactMoney(input.costTry),
      chargeTry: exactMoney(input.chargeTry),
      chargedAt: input.chargedAt.toISOString(),
      currency: "TRY",
    },
  };
}

function iso(value: Date): string {
  return value.toISOString();
}

function optionalMoney(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : exactMoney(value);
}

export function orderPaidEvent(input: {
  orderId: number;
  orderNumber: string;
  customerId: number;
  paidAt: Date;
  paymentProvider: string;
  paymentId: string | null | undefined;
  subtotal: string;
  discountAmount: string;
  shippingFee: string;
  total: string;
  couponId: number | null;
  campaignId: number | null;
  items: Array<{
    id: number;
    vendorId: number;
    productId: number;
    variantId: number | null;
    quantity: number;
    unitPrice: string;
    total: string;
    paidAmount: string | null;
    paymentTransactionId: string | null;
  }>;
  shippingCharges?: Array<{
    id: number;
    vendorId: number;
    amount: string;
    paidAmount: string | null;
    paymentTransactionId: string | null;
  }>;
}): AccountingEventInput<"order.paid"> {
  return {
    eventType: "order.paid",
    aggregateType: "order",
    aggregateId: input.orderId,
    orderId: input.orderId,
    vendorId: null,
    idempotencyKey: accountingIdempotencyKey.orderPaid(input.orderId),
    initialStatus: "pending",
    payload: {
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      customerId: input.customerId,
      paidAt: iso(input.paidAt),
      paymentProvider: input.paymentProvider,
      paymentId: input.paymentId ?? null,
      currency: "TRY",
      subtotal: exactMoney(input.subtotal),
      discountAmount: exactMoney(input.discountAmount),
      shippingFee: exactMoney(input.shippingFee),
      total: exactMoney(input.total),
      couponId: input.couponId,
      campaignId: input.campaignId,
      items: [...input.items]
        .sort((a, b) => a.id - b.id)
        .map((item) => ({
          orderItemId: item.id,
          vendorId: item.vendorId,
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          unitPrice: exactMoney(item.unitPrice),
          total: exactMoney(item.total),
          paidAmount: optionalMoney(item.paidAmount),
          paymentTransactionId: item.paymentTransactionId,
        })),
      shippingCharges: [...(input.shippingCharges ?? [])]
        .sort((a, b) => a.id - b.id)
        .map((charge) => ({
          shippingChargeId: charge.id,
          vendorId: charge.vendorId,
          amount: exactMoney(charge.amount),
          paidAmount: optionalMoney(charge.paidAmount),
          paymentTransactionId: charge.paymentTransactionId,
        })),
    },
  };
}

export function orderItemCancelledAfterPaymentEvent(input: {
  orderItemId: number;
  orderId: number;
  vendorId: number;
  quantity: number;
  total: string;
  paidAmount: string | null;
  cancelledAt: Date;
  refundId: number | null;
  cancelledBy?: "vendor" | "admin" | "customer";
}): AccountingEventInput<"order_item.cancelled_after_payment"> {
  return {
    eventType: "order_item.cancelled_after_payment",
    aggregateType: "order_item",
    aggregateId: input.orderItemId,
    orderId: input.orderId,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.orderItemCancelledAfterPayment(input.orderItemId),
    initialStatus: "pending",
    payload: {
      orderItemId: input.orderItemId,
      orderId: input.orderId,
      vendorId: input.vendorId,
      quantity: input.quantity,
      total: exactMoney(input.total),
      paidAmount: optionalMoney(input.paidAmount),
      cancelledAt: iso(input.cancelledAt),
      cancelledBy: input.cancelledBy ?? "vendor",
      refundId: input.refundId,
      currency: "TRY",
    },
  };
}

export function orderItemDeliveredEvent(input: {
  orderItemId: number;
  orderId: number;
  vendorId: number;
  deliveredAt: Date;
  total: string;
  paidAmount: string | null;
  commissionRatePercent: string | number;
  grossAmount: string;
  commissionAmount: string;
  netAmount: string;
}): AccountingEventInput<"order_item.delivered"> {
  return {
    eventType: "order_item.delivered",
    aggregateType: "order_item",
    aggregateId: input.orderItemId,
    orderId: input.orderId,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.orderItemDelivered(input.orderItemId),
    initialStatus: "pending",
    payload: {
      orderItemId: input.orderItemId,
      orderId: input.orderId,
      vendorId: input.vendorId,
      deliveredAt: iso(input.deliveredAt),
      total: exactMoney(input.total),
      paidAmount: optionalMoney(input.paidAmount),
      // Oran numeric(5,2) kolonundan (string) ya da varsayılan sabitten
      // (number) gelir; 2 haneli kesin string'e döndürülür.
      commissionRate: normalizeMoney(input.commissionRatePercent) ?? String(input.commissionRatePercent),
      grossAmount: exactMoney(input.grossAmount),
      commissionAmount: exactMoney(input.commissionAmount),
      netAmount: exactMoney(input.netAmount),
      currency: "TRY",
    },
  };
}

export function refundCompletedEvent(input: {
  refundId: number;
  orderItemId: number;
  orderId: number;
  vendorId: number;
  customerId: number;
  source: string;
  refundedAmount: string;
  amountSource: RefundAmountSource;
  providerRefundRef: string | null;
  providerPaymentId: string | null;
  confirmation: RefundCompletedPayload["confirmation"];
  refundedAt: Date;
  vendorWalletDebit: string | null;
}): AccountingEventInput<"refund.completed"> {
  return {
    eventType: "refund.completed",
    aggregateType: "refund",
    aggregateId: input.refundId,
    orderId: input.orderId,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.refundCompleted(input.refundId),
    initialStatus: "pending",
    payload: {
      refundId: input.refundId,
      orderItemId: input.orderItemId,
      orderId: input.orderId,
      vendorId: input.vendorId,
      customerId: input.customerId,
      source: input.source,
      refundedAmount: exactMoney(input.refundedAmount),
      amountSource: input.amountSource,
      providerRefundRef: input.providerRefundRef,
      providerPaymentId: input.providerPaymentId,
      confirmation: input.confirmation,
      refundedAt: iso(input.refundedAt),
      vendorWalletDebit: optionalMoney(input.vendorWalletDebit),
      currency: "TRY",
    },
  };
}

export function payoutPaidEvent(input: {
  payoutId: number;
  vendorId: number;
  amount: string;
  transferReference: string | null;
  requestedAt: Date;
  paidAt: Date;
  processedBy: number | null;
}): AccountingEventInput<"payout.paid"> {
  return {
    eventType: "payout.paid",
    aggregateType: "payout",
    aggregateId: input.payoutId,
    orderId: null,
    vendorId: input.vendorId,
    idempotencyKey: accountingIdempotencyKey.payoutPaid(input.payoutId),
    initialStatus: "pending",
    payload: {
      payoutId: input.payoutId,
      vendorId: input.vendorId,
      amount: exactMoney(input.amount),
      transferReference: input.transferReference,
      requestedAt: iso(input.requestedAt),
      paidAt: iso(input.paidAt),
      processedBy: input.processedBy,
      currency: "TRY",
    },
  };
}

// bkz. muhasebe denetim raporu H1: mutabakat siparişi "failed" yaptıktan sonra
// gelen doğrulanmış başarılı ödeme. Para çekildi ama sipariş iptal/stok
// serbest; otomatik iade veya failed->paid YAPILMAZ. Olay needs_review ile
// yazılır: worker işlemez, admin iyzico panelinden karar verir.
export function paymentOrphanedEvent(input: {
  orderId: number;
  orderNumber: string;
  paymentId: string | null | undefined;
  paidPrice: string | number | null | undefined;
  price: string | number | null | undefined;
  orderPaymentStatus: string;
  detectedAt: Date;
  detectedBy?: PaymentOrphanedPayload["detectedBy"];
  verified?: boolean;
}): AccountingEventInput<"payment.orphaned"> {
  const paymentId = input.paymentId ?? null;
  return {
    eventType: "payment.orphaned",
    aggregateType: "order",
    aggregateId: input.orderId,
    orderId: input.orderId,
    vendorId: null,
    idempotencyKey: accountingIdempotencyKey.paymentOrphaned(input.orderId, paymentId),
    initialStatus: "needs_review",
    payload: {
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      paymentId,
      paidPrice: normalizeMoney(input.paidPrice),
      price: normalizeMoney(input.price),
      orderPaymentStatus: input.orderPaymentStatus,
      detectedAt: iso(input.detectedAt),
      currency: "TRY",
      ...(input.detectedBy ? { detectedBy: input.detectedBy } : {}),
      ...(input.verified !== undefined ? { verified: input.verified } : {}),
    },
  };
}
