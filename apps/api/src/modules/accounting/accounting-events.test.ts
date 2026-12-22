import { describe, expect, it } from "vitest";
import { ACCOUNTING_EVENT_TYPES } from "../../db/schema/accounting";
import {
  accountingIdempotencyKey,
  orderItemCancelledAfterPaymentEvent,
  orderItemDeliveredEvent,
  orderPaidEvent,
  paymentOrphanedEvent,
  vendorAdjustmentRecordedEvent,
  vendorAdjustmentReversedEvent,
  aiUsageChargedEvent,
  payoutPaidEvent,
  refundCompletedEvent,
  shippingRefundCompletedEvent,
} from "./accounting-events";

const paidAt = new Date("2026-11-27T21:30:00.000Z");

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("accounting event builders", () => {
  it("builds order.paid with deterministic key, exact money strings and sorted items", () => {
    const event = orderPaidEvent({
      orderId: 42,
      orderNumber: "GS1",
      customerId: 7,
      paidAt,
      paymentProvider: "iyzico",
      paymentId: "pay-1",
      subtotal: "200.00",
      discountAmount: "20.00",
      shippingFee: "49.90",
      total: "229.90",
      couponId: 3,
      campaignId: null,
      items: [
        { id: 12, vendorId: 2, productId: 20, variantId: null, quantity: 1, unitPrice: "100.00", total: "100.00", paidAmount: "114.95", paymentTransactionId: "tx-12" },
        { id: 11, vendorId: 1, productId: 10, variantId: 5, quantity: 2, unitPrice: "50.00", total: "100.00", paidAmount: null, paymentTransactionId: null },
      ],
    });
    expect(event.idempotencyKey).toBe("order.paid:42");
    expect(event).toMatchObject({ eventType: "order.paid", aggregateType: "order", aggregateId: 42, orderId: 42, vendorId: null, initialStatus: "pending" });
    expect(event.payload.paidAt).toBe("2026-11-27T21:30:00.000Z");
    expect(event.payload.items.map((item) => item.orderItemId)).toEqual([11, 12]);
    expect(event.payload.items[1]!.paidAmount).toBe("114.95");
    expect(event.payload.items[0]!.paidAmount).toBeNull();
    // JSON'a yazılabilir olmalı (BigInt/Date/undefined sızmaz).
    expect(roundTrip(event.payload)).toEqual(event.payload);
  });

  it("builds item, refund and payout events with their own aggregate and ordering scope", () => {
    const cancelled = orderItemCancelledAfterPaymentEvent({
      orderItemId: 11, orderId: 42, vendorId: 1, quantity: 1, total: "100.00", paidAmount: "90", cancelledAt: paidAt, refundId: 9,
    });
    expect(cancelled.idempotencyKey).toBe("order_item.cancelled_after_payment:11");
    expect(cancelled).toMatchObject({ aggregateType: "order_item", aggregateId: 11, orderId: 42, vendorId: 1 });
    expect(cancelled.payload).toMatchObject({ paidAmount: "90.00", refundId: 9, cancelledBy: "vendor" });

    const delivered = orderItemDeliveredEvent({
      orderItemId: 11, orderId: 42, vendorId: 1, deliveredAt: paidAt, total: "149.90", paidAmount: null,
      commissionRatePercent: "12.5", grossAmount: "149.90", commissionAmount: "18.74", netAmount: "131.16",
    });
    expect(delivered.idempotencyKey).toBe("order_item.delivered:11");
    expect(delivered.payload.commissionRate).toBe("12.50");
    expect(orderItemDeliveredEvent({ ...delivered.payload, deliveredAt: paidAt, commissionRatePercent: 10 }).payload.commissionRate).toBe("10.00");

    const refund = refundCompletedEvent({
      refundId: 9, orderItemId: 11, orderId: 42, vendorId: 1, customerId: 7, source: "vendor_cancel", refundedAmount: "90",
      amountSource: "provider_response", providerRefundRef: "conv-1", providerPaymentId: "pay-1", confirmation: "provider_response",
      refundedAt: paidAt, vendorWalletDebit: null,
    });
    expect(refund.idempotencyKey).toBe("refund.completed:9");
    expect(refund).toMatchObject({ aggregateType: "refund", aggregateId: 9, orderId: 42 });
    expect(refund.payload.refundedAmount).toBe("90.00");

    const payout = payoutPaidEvent({
      payoutId: 5, vendorId: 1, amount: "500.00", transferReference: "DEKONT-1", requestedAt: paidAt, paidAt, processedBy: 2,
    });
    expect(payout.idempotencyKey).toBe("payout.paid:5");
    expect(payout).toMatchObject({ aggregateType: "payout", aggregateId: 5, orderId: null, vendorId: 1 });
  });

  it("builds payment.orphaned as needs_review so no worker processes it automatically", () => {
    const event = paymentOrphanedEvent({
      orderId: 42, orderNumber: "GS1", paymentId: "pay-9", paidPrice: 149.9, price: "100", orderPaymentStatus: "failed", detectedAt: paidAt,
    });
    expect(event.initialStatus).toBe("needs_review");
    expect(event.idempotencyKey).toBe("payment.orphaned:42:pay-9");
    expect(event.payload).toMatchObject({ paidPrice: "149.90", price: "100.00", orderPaymentStatus: "failed" });
    expect(accountingIdempotencyKey.paymentOrphaned(42, null)).toBe("payment.orphaned:42:unknown");
  });

  it("keeps every builder's event type inside the DB CHECK list", () => {
    const builtTypes = [
      orderPaidEvent({ orderId: 1, orderNumber: "x", customerId: 1, paidAt, paymentProvider: "iyzico", paymentId: undefined, subtotal: "1.00", discountAmount: "0.00", shippingFee: "0.00", total: "1.00", couponId: null, campaignId: null, items: [] }).eventType,
      orderItemCancelledAfterPaymentEvent({ orderItemId: 1, orderId: 1, vendorId: 1, quantity: 1, total: "1.00", paidAmount: null, cancelledAt: paidAt, refundId: null }).eventType,
      orderItemDeliveredEvent({ orderItemId: 1, orderId: 1, vendorId: 1, deliveredAt: paidAt, total: "1.00", paidAmount: null, commissionRatePercent: 10, grossAmount: "1.00", commissionAmount: "0.10", netAmount: "0.90" }).eventType,
      refundCompletedEvent({ refundId: 1, orderItemId: 1, orderId: 1, vendorId: 1, customerId: 1, source: "customer", refundedAmount: "1.00", amountSource: "requested_amount", providerRefundRef: null, providerPaymentId: null, confirmation: "manual_provider_check", refundedAt: paidAt, vendorWalletDebit: "0.90" }).eventType,
      payoutPaidEvent({ payoutId: 1, vendorId: 1, amount: "50.00", transferReference: null, requestedAt: paidAt, paidAt, processedBy: null }).eventType,
      paymentOrphanedEvent({ orderId: 1, orderNumber: "x", paymentId: null, paidPrice: null, price: null, orderPaymentStatus: "failed", detectedAt: paidAt }).eventType,
      vendorAdjustmentRecordedEvent({ adjustmentId: 1, vendorId: 1, kind: "late_shipment_penalty", amount: "25.00", orderItemId: 1, orderId: 1, refType: null, refId: null, reason: "x", createdByAdminId: null, recordedAt: paidAt }).eventType,
      vendorAdjustmentReversedEvent({ adjustmentId: 1, vendorId: 1, kind: "late_shipment_penalty", amount: "25.00", settledAmountRefunded: "0.00", orderId: 1, reversedByAdminId: 1, reason: "x", reversedAt: paidAt }).eventType,
      aiUsageChargedEvent({ jobId: 1, vendorId: 1, productId: 1, model: "fal-ai/magi-2/image-to-video", costUsd: "0.500000", fxRate: "40.0000", costTry: "20.00", chargeTry: "30.00", chargedAt: paidAt }).eventType,
      shippingRefundCompletedEvent({ shippingChargeId: 1, orderId: 1, vendorId: 1, customerId: 1, refundedAmount: "59.90", amountSource: "provider_response", providerRefundRef: null, providerPaymentId: null, confirmation: "provider_response", refundedAt: paidAt }).eventType,
    ];
    expect([...builtTypes].sort()).toEqual([...ACCOUNTING_EVENT_TYPES].sort());
  });

  // Ödeme sepeti v2: kargo satıcı başına ayrı tahsil edilir ve ayrı iade edilir.
  it("represents v2 shipping charges on order.paid and shipping refunds as their own event", () => {
    const paid = orderPaidEvent({
      orderId: 44, orderNumber: "GS44", customerId: 7, paidAt, paymentProvider: "iyzico", paymentId: "pay-44",
      subtotal: "200.00", discountAmount: "0.00", shippingFee: "59.90", total: "259.90", couponId: null, campaignId: null,
      items: [{ id: 1, vendorId: 3, productId: 10, variantId: null, quantity: 1, unitPrice: "200.00", total: "200.00", paidAmount: "200.00", paymentTransactionId: "tx-1" }],
      shippingCharges: [{ id: 70, vendorId: 3, amount: "59.9", paidAmount: "59.90", paymentTransactionId: "tx-ship" }],
    });
    expect(paid.payload.shippingCharges).toEqual([{ shippingChargeId: 70, vendorId: 3, amount: "59.90", paidAmount: "59.90", paymentTransactionId: "tx-ship" }]);
    expect(orderPaidEvent({ ...paid.payload, paidAt, items: [], shippingCharges: undefined }).payload.shippingCharges).toEqual([]);

    const refund = shippingRefundCompletedEvent({
      shippingChargeId: 70, orderId: 44, vendorId: 3, customerId: 7, refundedAmount: "59.9", amountSource: "provider_response",
      providerRefundRef: "conv-ship", providerPaymentId: "pay-44", confirmation: "provider_response", refundedAt: paidAt,
    });
    expect(refund.idempotencyKey).toBe("shipping_refund.completed:70");
    expect(refund).toMatchObject({ eventType: "shipping_refund.completed", aggregateType: "order_shipping_charge", aggregateId: 70, orderId: 44, vendorId: 3 });
    expect(refund.payload.refundedAmount).toBe("59.90");
    expect(roundTrip(refund.payload)).toEqual(refund.payload);
  });
});
