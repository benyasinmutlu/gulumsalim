import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../orders/iyzico.client", () => ({
  refundItemPayment: vi.fn(),
  refundPayment: vi.fn(),
  verifyRefundSignature: vi.fn(() => true),
}));
vi.mock("./admin-refunds.repository", () => ({
  claimRefundForRelease: vi.fn(),
  commitRefundRelease: vi.fn(),
  resetRefundReleaseClaim: vi.fn(),
  MissingPaymentInfoError: class extends Error {},
}));
vi.mock("../orders/shipping-refunds.repository", () => ({
  claimShippingRefundForRelease: vi.fn(),
  commitShippingRefundRelease: vi.fn(),
  findPendingShippingRefund: vi.fn(),
  resetShippingRefundClaim: vi.fn(),
}));
vi.mock("../orders/cancellation-notifications", () => ({ notifyCustomerRefundCompleted: vi.fn().mockResolvedValue(undefined) }));

import { refundItemPayment, refundPayment } from "../orders/iyzico.client";
import { claimRefundForRelease, commitRefundRelease, resetRefundReleaseClaim } from "./admin-refunds.repository";
import {
  claimShippingRefundForRelease,
  commitShippingRefundRelease,
  findPendingShippingRefund,
  resetShippingRefundClaim,
} from "../orders/shipping-refunds.repository";
import { notifyCustomerRefundCompleted } from "../orders/cancellation-notifications";
import { confirmedRefund, RefundApiError, releaseRefund, releaseShippingRefund, ShippingRefundUncertainError } from "./admin-refunds.service";

// Sipariş geneli indirim yüzünden iyzico bu kalem için 45.00 tahsil etti;
// kalem toplamı 50.00 (bkz. muhasebe denetim raporu B4).
const info = {
  refundId: 1, orderItemId: 2, orderId: 9, orderNumber: "GS9", customerId: 11, productNameSnapshot: "Şal", vendorId: 3, itemTotal: "50.00",
  refundAmount: "45.00", refundAmountBasis: "paid_amount" as const, conversationId: "conv-1",
  refundTarget: { mode: "item" as const, id: "item-tx" }, vendorNetEarning: "40.00",
};

const shippingClaim = {
  shippingChargeId: 70, orderId: 9, orderNumber: "GS9", vendorId: 3, customerId: 11,
  paymentTransactionId: "ship-tx", refundAmount: "59.90", conversationId: "conv-ship",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(claimRefundForRelease).mockResolvedValue(info);
  vi.mocked(commitRefundRelease).mockResolvedValue({ id: 1 } as never);
  vi.mocked(findPendingShippingRefund).mockResolvedValue(null);
  vi.mocked(claimShippingRefundForRelease).mockResolvedValue(shippingClaim);
  vi.mocked(commitShippingRefundRelease).mockResolvedValue({ id: 70 } as never);
});

describe("releaseRefund", () => {
  it("refunds the capped amount item-level and commits the signed provider values", async () => {
    vi.mocked(refundItemPayment).mockResolvedValue({ status: "success", price: "45.0", paymentId: "pay-1", conversationId: "conv-1" } as never);
    await expect(releaseRefund(1, "1.2.3.4")).resolves.toEqual({ id: 1 });
    expect(refundItemPayment).toHaveBeenCalledWith({ paymentTransactionId: "item-tx", price: "45.00", ip: "1.2.3.4", conversationId: "conv-1" });
    expect(refundPayment).not.toHaveBeenCalled();
    expect(commitRefundRelease).toHaveBeenCalledWith(1, 2, 3, "40.00", {
      refundedAmount: "45.00",
      amountSource: "provider_response",
      providerRefundRef: "conv-1",
      providerPaymentId: "pay-1",
    });
  });

  it("uses the legacy payment-level refund with the same amount for single-item legacy orders", async () => {
    vi.mocked(claimRefundForRelease).mockResolvedValue({ ...info, refundTarget: { mode: "payment" as const, id: "pay-legacy" } });
    vi.mocked(refundPayment).mockResolvedValue({ status: "success", price: "45.00", paymentId: "pay-legacy", conversationId: "conv-1" } as never);
    await releaseRefund(1, "1.2.3.4");
    expect(refundPayment).toHaveBeenCalledWith({ paymentId: "pay-legacy", price: "45.00", ip: "1.2.3.4", conversationId: "conv-1" });
  });

  it("does not automatically retry or unlock an ambiguous network result", async () => {
    vi.mocked(refundItemPayment).mockRejectedValue(new Error("timeout"));
    await expect(releaseRefund(1, "1.2.3.4")).rejects.toBeInstanceOf(RefundApiError);
    expect(resetRefundReleaseClaim).not.toHaveBeenCalled();
    expect(commitRefundRelease).not.toHaveBeenCalled();
  });

  it("unlocks only an explicitly retryable provider failure", async () => {
    vi.mocked(refundItemPayment).mockResolvedValue({ status: "failure", retryable: true, errorMessage: "retry" });
    await expect(releaseRefund(1, "1.2.3.4")).rejects.toBeInstanceOf(RefundApiError);
    expect(resetRefundReleaseClaim).toHaveBeenCalledWith(1);
  });

  it("tells the customer the amount actually refunded when no shipping refund is due", async () => {
    vi.mocked(refundItemPayment).mockResolvedValue({ status: "success", price: "45.00", paymentId: "pay-1", conversationId: "conv-1" } as never);
    await expect(releaseRefund(1, "1.2.3.4")).resolves.toEqual({ id: 1 });
    expect(findPendingShippingRefund).toHaveBeenCalledWith(9, 3);
    expect(claimShippingRefundForRelease).not.toHaveBeenCalled();
    expect(notifyCustomerRefundCompleted).toHaveBeenCalledWith({
      customerId: 11, orderNumber: "GS9", productNameSnapshot: "Şal", itemAmount: "45.00", shippingAmount: null,
    });
  });

  // Satıcının son kalemi: kalem iadesinin hemen ardından aynı satıcının kargo
  // ücreti, kargo kaleminin kendi iyzico işlem kimliğiyle iade edilir.
  it("refunds the vendor's shipping charge right after the last item and reports both amounts", async () => {
    vi.mocked(findPendingShippingRefund).mockResolvedValue({ id: 70 });
    vi.mocked(refundItemPayment)
      .mockResolvedValueOnce({ status: "success", price: "45.00", paymentId: "pay-1", conversationId: "conv-1" } as never)
      .mockResolvedValueOnce({ status: "success", price: "59.9", paymentId: "pay-1", conversationId: "conv-ship" } as never);
    const out = await releaseRefund(1, "1.2.3.4");
    expect(out).toEqual({ id: 1, shippingRefund: { shippingChargeId: 70, status: "refunded", amount: "59.90" } });
    expect(refundItemPayment).toHaveBeenNthCalledWith(2, { paymentTransactionId: "ship-tx", price: "59.90", ip: "1.2.3.4", conversationId: "conv-ship" });
    expect(commitShippingRefundRelease).toHaveBeenCalledWith(70, {
      refundedAmount: "59.90", amountSource: "provider_response", providerRefundRef: "conv-ship", providerPaymentId: "pay-1",
    });
    expect(notifyCustomerRefundCompleted).toHaveBeenCalledTimes(1);
    expect(notifyCustomerRefundCompleted).toHaveBeenCalledWith(expect.objectContaining({ itemAmount: "45.00", shippingAmount: "59.90" }));
  });

  it("keeps the item refund when the shipping refund outcome is uncertain", async () => {
    vi.mocked(findPendingShippingRefund).mockResolvedValue({ id: 70 });
    vi.mocked(refundItemPayment)
      .mockResolvedValueOnce({ status: "success", price: "45.00", paymentId: "pay-1", conversationId: "conv-1" } as never)
      .mockRejectedValueOnce(new Error("timeout"));
    const out = await releaseRefund(1, "1.2.3.4");
    expect(out).toMatchObject({ id: 1, shippingRefund: { shippingChargeId: 70, status: "needs_check", amount: null } });
    expect(commitShippingRefundRelease).not.toHaveBeenCalled();
    expect(resetShippingRefundClaim).not.toHaveBeenCalled();
    expect(notifyCustomerRefundCompleted).toHaveBeenCalledWith(expect.objectContaining({ itemAmount: "45.00", shippingAmount: null }));
  });
});

describe("releaseShippingRefund", () => {
  it("refunds the shipping basket item and notifies the customer with the shipping amount", async () => {
    vi.mocked(refundItemPayment).mockResolvedValue({ status: "success", price: "59.90", paymentId: "pay-1", conversationId: "conv-ship" } as never);
    await expect(releaseShippingRefund(70, "1.2.3.4")).resolves.toMatchObject({ refundedAmount: "59.90" });
    expect(notifyCustomerRefundCompleted).toHaveBeenCalledWith({ customerId: 11, orderNumber: "GS9", shippingAmount: "59.90" });
  });

  it("never retries an ambiguous result and reopens only an explicit retryable failure", async () => {
    vi.mocked(refundItemPayment).mockRejectedValueOnce(new Error("timeout"));
    await expect(releaseShippingRefund(70, "1.2.3.4")).rejects.toBeInstanceOf(ShippingRefundUncertainError);
    expect(resetShippingRefundClaim).not.toHaveBeenCalled();
    vi.mocked(refundItemPayment).mockResolvedValueOnce({ status: "failure", retryable: true, errorMessage: "retry" });
    await expect(releaseShippingRefund(70, "1.2.3.4")).rejects.toBeInstanceOf(RefundApiError);
    expect(resetShippingRefundClaim).toHaveBeenCalledWith(70);
    expect(commitShippingRefundRelease).not.toHaveBeenCalled();
  });
});

describe("confirmedRefund", () => {
  it("falls back to the requested amount and our conversation ref when the response lacks them", () => {
    expect(confirmedRefund({ status: "success" }, { refundAmount: "45.00", conversationId: "conv-1" })).toEqual({
      refundedAmount: "45.00",
      amountSource: "requested_amount",
      providerRefundRef: "conv-1",
      providerPaymentId: null,
    });
    expect(confirmedRefund({ status: "success", price: "0" }, { refundAmount: "45.00", conversationId: "conv-1" }).amountSource).toBe("requested_amount");
  });
});
