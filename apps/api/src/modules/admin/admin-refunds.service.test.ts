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

import { refundItemPayment, refundPayment } from "../orders/iyzico.client";
import { claimRefundForRelease, commitRefundRelease, resetRefundReleaseClaim } from "./admin-refunds.repository";
import { confirmedRefund, RefundApiError, releaseRefund } from "./admin-refunds.service";

// Sipariş geneli indirim yüzünden iyzico bu kalem için 45.00 tahsil etti;
// kalem toplamı 50.00 (bkz. muhasebe denetim raporu B4).
const info = {
  refundId: 1, orderItemId: 2, vendorId: 3, itemTotal: "50.00",
  refundAmount: "45.00", refundAmountBasis: "paid_amount" as const, conversationId: "conv-1",
  refundTarget: { mode: "item" as const, id: "item-tx" }, vendorNetEarning: "40.00",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(claimRefundForRelease).mockResolvedValue(info);
  vi.mocked(commitRefundRelease).mockResolvedValue({ id: 1 } as never);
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
