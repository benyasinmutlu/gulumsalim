import { beforeEach, describe, expect, it, vi } from "vitest";

// handlePaymentCallback yolundaki bağımlılıklar mock'lanır; GERÇEK
// isVerifiedSuccessfulPayment (order-security.ts) test edilir — ödeme
// doğrulamasının service entegrasyonu (yalnız helper değil) regresyonu.
vi.mock("./order.repository", () => ({
  findOrderByPaymentRef: vi.fn(),
  markOrderPaid: vi.fn(),
  markOrderPaymentFailed: vi.fn(),
  findOrderItemsWithProductInfo: vi.fn(),
  findOrderItemsForDetail: vi.fn(),
  findOrderItemsForPayment: vi.fn(),
  findShippingChargesForPayment: vi.fn(),
  createOrder: vi.fn(),
  fetchProductsForCheckout: vi.fn(),
  fetchVendorsForCheckout: vi.fn(),
  findOrderByCheckoutIdempotencyKey: vi.fn(),
  setOrderCheckoutPaymentData: vi.fn(),
  InsufficientStockError: class extends Error {},
}));
// classifyCheckoutFormResult GERÇEK kalır (bkz. satın alma denetimi PF-1:
// üç durumlu sınıflandırma bu testlerin konusu).
vi.mock("./iyzico.client", async (importActual) => ({
  ...(await importActual<typeof import("./iyzico.client")>()),
  retrieveCheckoutForm: vi.fn(),
  initializeCheckoutForm: vi.fn(),
  refundPayment: vi.fn(),
  verifyCheckoutFormSignature: vi.fn(() => true),
}));
vi.mock("../analytics/events.client", () => ({ emitBehavioralEvent: vi.fn() }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn() }));
vi.mock("../cart/cart.service", () => ({ hydrateCart: vi.fn() }));
vi.mock("./checkout-totals", () => ({ resolveCheckoutTotals: vi.fn() }));
vi.mock("../auth/auth.repository", () => ({
  findCustomerById: vi.fn(),
  createGuestCustomer: vi.fn(),
  findCustomerByEmail: vi.fn(),
  updateGuestCustomerContact: vi.fn(),
}));
vi.mock("../../lib/mailer", async (importActual) => ({
  ...(await importActual<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn(),
}));
vi.mock("../accounting/accounting-outbox.repository", () => ({ recordOrphanedPayment: vi.fn() }));

import {
  CheckoutAttemptClosedError,
  handlePaymentCallback,
  InvalidContractAcceptanceError,
  maskIdentityNumber,
  normalizeAcceptanceUserAgent,
  paymentResultQueryState,
  previewContract,
  startCheckout,
  UnpayableBasketItemError,
  ZeroTotalCheckoutError,
} from "./checkout.service";
import {
  createOrder,
  fetchProductsForCheckout,
  fetchVendorsForCheckout,
  findOrderByCheckoutIdempotencyKey,
  findOrderByPaymentRef,
  findOrderItemsForDetail,
  findOrderItemsForPayment,
  findOrderItemsWithProductInfo,
  findShippingChargesForPayment,
  markOrderPaid,
  markOrderPaymentFailed,
} from "./order.repository";
import { initializeCheckoutForm, retrieveCheckoutForm } from "./iyzico.client";
import { emitBehavioralEvent } from "../analytics/events.client";
import { createGuestCustomer, findCustomerByEmail, findCustomerById } from "../auth/auth.repository";
import { hydrateCart } from "../cart/cart.service";
import { resolveCheckoutTotals } from "./checkout-totals";
import { checkoutPayloadDigest, createContractAcceptanceToken } from "./checkout-security";
import { recordOrphanedPayment } from "../accounting/accounting-outbox.repository";
import { createNotification } from "../notifications/notifications.repository";
import { sendMail } from "../../lib/mailer";

const fakeApp = { log: { warn: vi.fn(), error: vi.fn() } } as unknown as Parameters<typeof handlePaymentCallback>[0];

const baseOrder = {
  id: 1,
  customerId: 7,
  orderNumber: "GS17000000001",
  paymentRef: "provider-token",
  subtotal: "100.00",
  total: "149.90",
  paymentStatus: "pending",
};

const matchingResult = {
  status: "success",
  paymentStatus: "SUCCESS",
  fraudStatus: 1,
  token: "provider-token",
  basketId: baseOrder.orderNumber,
  price: "100",
  paidPrice: "149.9",
  paymentId: "pay-1",
  currency: "TRY",
  conversationId: "conv-1",
  signature: "a".repeat(64),
  itemTransactions: [{ itemId: "item-ref-1", paymentTransactionId: "tx-1" }],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findOrderItemsForPayment).mockResolvedValue([{ id: 21, productId: 11, paymentItemRef: "item-ref-1" }] as never);
  // v1 (eski sepet) siparişlerde kargo kalemi yoktur.
  vi.mocked(findShippingChargesForPayment).mockResolvedValue([] as never);
});

const pendingOut = { orderNumber: baseOrder.orderNumber, success: false, outcome: "pending", pending: true };
const failedOut = { orderNumber: baseOrder.orderNumber, success: false, outcome: "failed" };
const orphanedOut = { orderNumber: baseOrder.orderNumber, success: false, outcome: "orphaned" };

describe("handlePaymentCallback (app/ canonical)", () => {
  it("returns null for an unknown provider token without calling iyzico", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(null as never);
    expect(await handlePaymentCallback(fakeApp, "unknown")).toBeNull();
    expect(markOrderPaid).not.toHaveBeenCalled();
    // bkz. güvenlik denetimi L1 / PF-4: sipariş önce bulunur.
    expect(retrieveCheckoutForm).not.toHaveBeenCalled();
  });

  it("is idempotent for an already-paid order (no re-emit, no provider call)", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue({ ...baseOrder, paymentStatus: "paid" } as never);
    vi.mocked(findOrderItemsWithProductInfo).mockResolvedValue([{ productId: 11, variantId: null, vendorId: 3, categoryId: 9 }] as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(out).toEqual({ orderNumber: baseOrder.orderNumber, success: true, outcome: "paid", purchasedLines: [{ productId: 11, variantId: undefined }] });
    expect(markOrderPaid).not.toHaveBeenCalled();
    expect(emitBehavioralEvent).not.toHaveBeenCalled();
    expect(retrieveCheckoutForm).not.toHaveBeenCalled();
  });

  // bkz. satın alma denetimi PF-1/PF-4: doğrulanamayan "SUCCESS" ne paid ne
  // failed - para çekilmiş olabilir, sipariş bekletilir.
  it("keeps the order pending when the provider amount does not match", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue({ ...matchingResult, paidPrice: "1.00" } as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(markOrderPaid).not.toHaveBeenCalled();
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
    // Sağlayıcı SUCCESS dedi: mutabakat bunu yaş eşiğinde de kapatmamalı.
    expect(out).toEqual({ ...pendingOut, providerReportedSuccess: true });
    expect(fakeApp.log.error).toHaveBeenCalledWith(expect.objectContaining({ orderId: baseOrder.id }), expect.any(String));
  });

  it("keeps a payment under fraud review (fraudStatus 0) pending instead of failing it", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue({ ...matchingResult, fraudStatus: 0 } as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(markOrderPaid).not.toHaveBeenCalled();
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
    expect(out).toEqual({ ...pendingOut, providerReportedSuccess: true });
  });

  it("rejects a callback whose token does not belong to the order", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue({ ...matchingResult, token: "attacker-token" } as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(markOrderPaid).not.toHaveBeenCalled();
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
    expect(out).toEqual(pendingOut);
  });

  it("marks failed only on a valid provider answer with paymentStatus FAILURE", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue({ status: "success", paymentStatus: "FAILURE", token: "provider-token", basketId: baseOrder.orderNumber } as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(markOrderPaymentFailed).toHaveBeenCalledWith(baseOrder.id);
    expect(out).toEqual(failedOut);
  });

  it("leaves closing a definitive FAILURE to the caller when asked (reconciler)", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue({ status: "success", paymentStatus: "FAILURE", token: "provider-token" } as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token", { closeOnDefinitiveFailure: false });
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
    expect(out).toEqual(failedOut);
  });

  it.each([
    ["an iyzico error body", { status: "failure", errorCode: "10000", errorMessage: "Sistem hatası" }],
    ["an HTML 502 page", "<html><body>502 Bad Gateway</body></html>"],
    ["a response without paymentStatus", { status: "success", token: "provider-token" }],
    ["a 3-D Secure step still running", { status: "success", paymentStatus: "INIT_THREEDS", token: "provider-token" }],
    ["FAILURE without a successful provider status", { status: "failure", paymentStatus: "FAILURE" }],
    ["FAILURE for a different basket", { status: "success", paymentStatus: "FAILURE", basketId: "GS-OTHER" }],
  ])("does not mark the order failed on %s (outcome pending)", async (_label, providerResult) => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(providerResult as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
    expect(markOrderPaid).not.toHaveBeenCalled();
    expect(out).toEqual(pendingOut);
    expect(fakeApp.log.error).toHaveBeenCalledWith(expect.objectContaining({ orderId: baseOrder.id }), expect.any(String));
  });

  it("propagates a provider timeout so the route can show the pending page", async () => {
    vi.mocked(retrieveCheckoutForm).mockRejectedValue(Object.assign(new Error("timeout"), { code: "IYZICO_TIMEOUT" }));
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    await expect(handlePaymentCallback(fakeApp, "provider-token")).rejects.toThrow("timeout");
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
  });

  it("marks paid and emits one purchase event per item on a verified success", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(baseOrder as never);
    vi.mocked(markOrderPaid).mockResolvedValue(true);
    vi.mocked(findOrderItemsWithProductInfo).mockResolvedValue([
      { productId: 11, variantId: 101, vendorId: 3, categoryId: 9 },
      { productId: 12, variantId: null, vendorId: 3, categoryId: 9 },
    ] as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(markOrderPaid).toHaveBeenCalledWith(baseOrder.id, "pay-1", [{ orderItemId: 21, paymentTransactionId: "tx-1" }], []);
    expect(emitBehavioralEvent).toHaveBeenCalledTimes(2);
    expect(out).toEqual({
      orderNumber: baseOrder.orderNumber,
      success: true,
      outcome: "paid",
      purchasedLines: [
        { productId: 11, variantId: 101 },
        { productId: 12, variantId: undefined },
      ],
    });
  });

  // Ödeme sepeti v2: price = paidPrice = toplam, kalemler net + satıcı başına
  // kargo kalemi. Kargo kaleminin işlem kimliği kargo satırına eşlenir.
  describe("basket v2 orders", () => {
    const v2Order = { ...baseOrder, subtotal: "200.00", total: "259.90", paymentBasketVersion: 2 };
    const v2Result = {
      ...matchingResult,
      price: "259.9",
      paidPrice: "259.9",
      itemTransactions: [
        { itemId: "item-ref-1", paymentTransactionId: "tx-1", paidPrice: "200.0" },
        { itemId: "kargo-GS17000000001-3", paymentTransactionId: "tx-ship", paidPrice: "59.9" },
      ],
    };

    beforeEach(() => {
      vi.mocked(findShippingChargesForPayment).mockResolvedValue([{ id: 70, vendorId: 3, paymentItemRef: "kargo-GS17000000001-3" }] as never);
      vi.mocked(findOrderItemsWithProductInfo).mockResolvedValue([{ productId: 11, variantId: null, vendorId: 3, categoryId: 9 }] as never);
    });

    it("marks a v2 order paid and maps the shipping item to its shipping charge", async () => {
      vi.mocked(retrieveCheckoutForm).mockResolvedValue(v2Result as never);
      vi.mocked(findOrderByPaymentRef).mockResolvedValue(v2Order as never);
      vi.mocked(markOrderPaid).mockResolvedValue(true);
      const out = await handlePaymentCallback(fakeApp, "provider-token");
      expect(out?.outcome).toBe("paid");
      expect(markOrderPaid).toHaveBeenCalledWith(
        baseOrder.id,
        "pay-1",
        [{ orderItemId: 21, paymentTransactionId: "tx-1", paidPrice: "200.00" }],
        [{ shippingChargeId: 70, paymentTransactionId: "tx-ship", paidPrice: "59.90" }],
      );
    });

    it("keeps a v2 order pending when the provider reports the legacy price (subtotal)", async () => {
      vi.mocked(retrieveCheckoutForm).mockResolvedValue({ ...v2Result, price: "200" } as never);
      vi.mocked(findOrderByPaymentRef).mockResolvedValue(v2Order as never);
      expect(await handlePaymentCallback(fakeApp, "provider-token")).toEqual({ ...pendingOut, providerReportedSuccess: true });
      expect(markOrderPaid).not.toHaveBeenCalled();
    });

    it("keeps a v2 order pending when the shipping item transaction is missing", async () => {
      vi.mocked(retrieveCheckoutForm).mockResolvedValue({ ...v2Result, itemTransactions: [v2Result.itemTransactions[0]] } as never);
      vi.mocked(findOrderByPaymentRef).mockResolvedValue(v2Order as never);
      expect(await handlePaymentCallback(fakeApp, "provider-token")).toEqual({ ...pendingOut, providerReportedSuccess: true });
      expect(markOrderPaid).not.toHaveBeenCalled();
    });

    it("still verifies a pending legacy (v1) order created before the deploy", async () => {
      vi.mocked(findShippingChargesForPayment).mockResolvedValue([] as never);
      vi.mocked(retrieveCheckoutForm).mockResolvedValue({ ...matchingResult, price: "200", paidPrice: "259.9" } as never);
      vi.mocked(findOrderByPaymentRef).mockResolvedValue({ ...v2Order, paymentBasketVersion: 1 } as never);
      vi.mocked(markOrderPaid).mockResolvedValue(true);
      expect((await handlePaymentCallback(fakeApp, "provider-token"))?.outcome).toBe("paid");
      expect(markOrderPaid).toHaveBeenCalledWith(baseOrder.id, "pay-1", [{ orderItemId: 21, paymentTransactionId: "tx-1" }], []);
    });
  });

  // bkz. satın alma denetimi PF-4: commit sonrası e-posta/bildirim yanıtı bekletmez.
  it("answers a verified success without waiting for the e-mail or vendor notifications", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue({ ...baseOrder, discountAmount: "20.00", shippingFee: "0.00", couponId: null } as never);
    vi.mocked(markOrderPaid).mockResolvedValue(true);
    vi.mocked(findOrderItemsWithProductInfo).mockResolvedValue([{ productId: 11, variantId: null, vendorId: 3, categoryId: 9 }] as never);
    vi.mocked(findCustomerById).mockResolvedValue({ id: 7, email: "a@example.com", fullName: "A", isGuest: false } as never);
    vi.mocked(findOrderItemsForDetail).mockResolvedValue([] as never);
    vi.mocked(sendMail).mockReturnValue(new Promise(() => {}));
    vi.mocked(createNotification).mockRejectedValue(new Error("db down"));

    const out = await handlePaymentCallback(fakeApp, "provider-token");

    expect(out).toMatchObject({ success: true, outcome: "paid" });
  });

  it("does not re-emit when the conditional transition is lost (race)", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef)
      .mockResolvedValueOnce(baseOrder as never)
      .mockResolvedValueOnce({ ...baseOrder, paymentStatus: "paid" } as never);
    vi.mocked(markOrderPaid).mockResolvedValue(false); // eşzamanlı callback geçişi kazandı
    vi.mocked(findOrderItemsWithProductInfo).mockResolvedValue([{ productId: 11, variantId: null, vendorId: 3, categoryId: 9 }] as never);
    const out = await handlePaymentCallback(fakeApp, "provider-token");
    expect(emitBehavioralEvent).not.toHaveBeenCalled();
    expect(out).toEqual({ orderNumber: baseOrder.orderNumber, success: true, outcome: "paid", purchasedLines: [{ productId: 11, variantId: undefined }] });
  });

  it("does not report success when a failed state wins the payment race, but records the captured payment", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef)
      .mockResolvedValueOnce(baseOrder as never)
      .mockResolvedValueOnce({ ...baseOrder, paymentStatus: "failed" } as never);
    vi.mocked(markOrderPaid).mockResolvedValue(false);
    vi.mocked(recordOrphanedPayment).mockResolvedValue(true);

    const out = await handlePaymentCallback(fakeApp, "provider-token");

    // Para çekildi: "başarısız, tekrar deneyin" değil, "inceleniyor" sonucu.
    expect(out).toEqual(orphanedOut);
    expect(emitBehavioralEvent).not.toHaveBeenCalled();
    // bkz. muhasebe denetim raporu H1: para çekildi, sipariş failed - kayıt +
    // error log; otomatik iade veya failed->paid yok.
    expect(recordOrphanedPayment).toHaveBeenCalledWith(expect.objectContaining({
      orderId: baseOrder.id,
      orderNumber: baseOrder.orderNumber,
      paymentId: "pay-1",
      paidPrice: "149.9",
      price: "100",
      orderPaymentStatus: "failed",
    }));
    expect(fakeApp.log.error).toHaveBeenCalled();
  });

  it("does not record an orphaned payment when the order lost the race to another state", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef)
      .mockResolvedValueOnce(baseOrder as never)
      .mockResolvedValueOnce({ ...baseOrder, paymentStatus: "pending" } as never);
    vi.mocked(markOrderPaid).mockResolvedValue(false);

    const out = await handlePaymentCallback(fakeApp, "provider-token");

    expect(out).toEqual(pendingOut);
    expect(recordOrphanedPayment).not.toHaveBeenCalled();
  });

  it("keeps the callback answer stable even if the orphaned payment cannot be recorded", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef)
      .mockResolvedValueOnce(baseOrder as never)
      .mockResolvedValueOnce({ ...baseOrder, paymentStatus: "failed" } as never);
    vi.mocked(markOrderPaid).mockResolvedValue(false);
    vi.mocked(recordOrphanedPayment).mockRejectedValue(new Error("db down"));

    const out = await handlePaymentCallback(fakeApp, "provider-token");

    expect(out).toEqual(orphanedOut);
    expect(fakeApp.log.error).toHaveBeenCalledTimes(2);
  });

  // Asıl senaryo: mutabakat siparişi zaman aşımıyla (PAYMENT_ABANDON_MS)
  // "failed" kapattıktan sonra iyzico'dan doğrulanmış SUCCESS geliyor.
  it("reports a late verified success on a timed-out order as orphaned and records it once", async () => {
    const timedOut = { ...baseOrder, paymentStatus: "failed" };
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(timedOut as never);
    vi.mocked(markOrderPaid).mockResolvedValue(false); // koşullu pending->paid geçişi tutmaz
    vi.mocked(recordOrphanedPayment).mockResolvedValue(true);

    const out = await handlePaymentCallback(fakeApp, "provider-token");

    expect(out).toEqual(orphanedOut);
    expect(out?.success).toBe(false);
    expect(recordOrphanedPayment).toHaveBeenCalledTimes(1);
    expect(recordOrphanedPayment).toHaveBeenCalledWith(expect.objectContaining({
      orderId: baseOrder.id,
      paymentId: "pay-1",
      orderPaymentStatus: "failed",
    }));
    // Sipariş yeniden açılmaz, stok/kupon/satış event'lerine dokunulmaz.
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
    expect(emitBehavioralEvent).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("keeps the orphaned outcome stable when the same late callback is replayed", async () => {
    const timedOut = { ...baseOrder, paymentStatus: "failed" };
    vi.mocked(retrieveCheckoutForm).mockResolvedValue(matchingResult as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue(timedOut as never);
    vi.mocked(markOrderPaid).mockResolvedValue(false);
    // Outbox idempotencyKey (payment.orphaned:<orderId>:<paymentId>): ilk
    // kayıt yazılır, tekrarı onConflictDoNothing ile false döner.
    vi.mocked(recordOrphanedPayment).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const first = await handlePaymentCallback(fakeApp, "provider-token");
    const replay = await handlePaymentCallback(fakeApp, "provider-token");

    expect(first).toEqual(orphanedOut);
    expect(replay).toEqual(orphanedOut);
    const [firstInput, replayInput] = vi.mocked(recordOrphanedPayment).mock.calls.map(([input]) => input);
    expect(replayInput).toMatchObject({ orderId: firstInput!.orderId, paymentId: firstInput!.paymentId });
    expect(markOrderPaymentFailed).not.toHaveBeenCalled();
    expect(emitBehavioralEvent).not.toHaveBeenCalled();
  });

  it("still reports an ordinary failure on an already-failed order as failed", async () => {
    vi.mocked(retrieveCheckoutForm).mockResolvedValue({ status: "success", paymentStatus: "FAILURE", token: "provider-token", basketId: baseOrder.orderNumber } as never);
    vi.mocked(findOrderByPaymentRef).mockResolvedValue({ ...baseOrder, paymentStatus: "failed" } as never);

    const out = await handlePaymentCallback(fakeApp, "provider-token");

    expect(out).toEqual(failedOut);
    expect(recordOrphanedPayment).not.toHaveBeenCalled();
  });
});

describe("paymentResultQueryState (/siparis-sonucu success= değeri)", () => {
  it("keeps the legacy true/false/pending values and maps orphaned to review", () => {
    expect(paymentResultQueryState("paid")).toBe("true");
    expect(paymentResultQueryState("failed")).toBe("false");
    expect(paymentResultQueryState("pending")).toBe("pending");
    expect(paymentResultQueryState("orphaned")).toBe("review");
  });
});

describe("maskIdentityNumber (PF-2 önizleme)", () => {
  it("keeps only the first 3 and last 2 digits of a TCKN", () => {
    expect(maskIdentityNumber("12345678901")).toBe("123******01");
    expect(maskIdentityNumber("1234")).toBe("****");
    expect(maskIdentityNumber(null)).toBeNull();
  });
});

describe("startCheckout contract gate", () => {
  const address = {
    fullName: "Test Müşteri",
    phone: "05550000000",
    city: "İstanbul",
    district: "Beyoğlu",
    addressLine: "Test Mahallesi No: 1",
  };

  function prepareCheckoutMocks() {
    vi.mocked(findCustomerByEmail).mockResolvedValue(null as never);
    vi.mocked(hydrateCart).mockResolvedValue({
      items: [{
        productId: 11,
        productName: "Test Ürün",
        productSlug: "test-urun",
        image: null,
        unitPrice: "100.00",
        quantity: 1,
        lineTotal: "100.00",
      }],
    } as never);
    vi.mocked(fetchProductsForCheckout).mockResolvedValue([
      { id: 11, vendorId: 3, categoryId: 9, status: "active", vendorStatus: "approved", freeShipping: false, storeName: "Test Mağaza" },
    ] as never);
    vi.mocked(fetchVendorsForCheckout).mockResolvedValue([
      { id: 3, storeName: "Test Mağaza", fullName: "Test Satıcı", vendorType: "individual", taxId: null, legalAddress: null },
    ] as never);
    vi.mocked(resolveCheckoutTotals).mockResolvedValue({
      subtotal: 100,
      shippingFee: 0,
      shippingBreakdown: [],
      freeShippingThreshold: 500,
      discountAmount: 0,
      total: 100,
      couponId: null,
      couponCode: null,
      campaignId: null,
    });
  }

  it("does not create a guest account when contract acceptance is invalid", async () => {
    prepareCheckoutMocks();

    await expect(
      startCheckout(
        undefined,
        [{ productId: 11, quantity: 1 }],
        address,
        "guest@example.com",
        undefined,
        true,
        undefined,
        "12345678901",
        "127.0.0.1",
        "invalid-token",
        "session-binding",
        "checkout-key-123456789",
      ),
    ).rejects.toBeInstanceOf(InvalidContractAcceptanceError);

    expect(createGuestCustomer).not.toHaveBeenCalled();
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("rejects an acceptance token issued for a different product variant", async () => {
    prepareCheckoutMocks();
    const token = createContractAcceptanceToken({
      version: 1,
      sessionBinding: "session-binding",
      identityNumber: "12345678901",
      cartLines: [{ productId: 11, variantId: 101, quantity: 1 }],
      buyer: { ...address, email: "guest@example.com" },
      vendorBlocks: [{
        vendorId: 3,
        storeName: "Test Mağaza",
        legalName: "Test Satıcı",
        taxId: null,
        legalAddress: null,
        items: [{ productNameSnapshot: "Test Ürün", unitPrice: "100.00", quantity: 1, total: "100.00" }],
        lineTotal: "100.00",
      }],
      subtotal: "100.00",
      shippingFee: "0.00",
      couponCode: null,
      discountAmount: "0.00",
      total: "100.00",
    });

    await expect(
      startCheckout(
        undefined,
        [{ productId: 11, variantId: 202, quantity: 1 }],
        address,
        "guest@example.com",
        undefined,
        true,
        undefined,
        "12345678901",
        "127.0.0.1",
        token,
        "session-binding",
        "checkout-key-123456789",
      ),
    ).rejects.toBeInstanceOf(InvalidContractAcceptanceError);

    expect(createGuestCustomer).not.toHaveBeenCalled();
    expect(createOrder).not.toHaveBeenCalled();
  });

  // bkz. güvenlik denetimi H2: açık bekleyen sipariş sınırı, stok
  // rezervasyonu (createOrder) yapılmadan önce uygulanır; aynı idempotency
  // anahtarıyla gelen tekrar sınıra takılmaz.
  describe("pending order slot", () => {
    const acceptanceState = {
      version: 1,
      sessionBinding: "session-binding",
      identityNumber: "12345678901",
      cartLines: [{ productId: 11, variantId: null, quantity: 1 }],
      buyer: { ...address, email: "guest@example.com" },
      vendorBlocks: [{
        vendorId: 3,
        storeName: "Test Mağaza",
        legalName: "Test Satıcı",
        taxId: null,
        legalAddress: null,
        items: [{ productNameSnapshot: "Test Ürün", unitPrice: "100.00", quantity: 1, total: "100.00" }],
        lineTotal: "100.00",
      }],
      subtotal: "100.00",
      shippingFee: "0.00",
      couponCode: null,
      discountAmount: "0.00",
      total: "100.00",
    };

    function runCheckout(reserve: (customerId: number, orderNumber: string) => Promise<void>) {
      return startCheckout(
        undefined,
        [{ productId: 11, quantity: 1 }],
        address,
        "guest@example.com",
        undefined,
        true,
        undefined,
        "12345678901",
        "127.0.0.1",
        createContractAcceptanceToken(acceptanceState),
        "session-binding",
        "checkout-key-123456789",
        reserve,
      );
    }

    it("refuses to reserve stock when the pending order cap is reached", async () => {
      prepareCheckoutMocks();
      vi.mocked(createGuestCustomer).mockResolvedValue({ id: 77 } as never);
      vi.mocked(findCustomerById).mockResolvedValue({ id: 77, email: "guest@example.com" } as never);
      const capReached = new Error("cap");
      const reserve = vi.fn(async () => {
        throw capReached;
      });

      await expect(runCheckout(reserve)).rejects.toBe(capReached);
      expect(reserve).toHaveBeenCalledWith(77, expect.stringMatching(/^GS\d+$/));
      expect(createOrder).not.toHaveBeenCalled();
    });

    // bkz. satın alma denetimi PF-3: istek özeti sözleşme durumunun özetine bağlı.
    const storedRequestHash = () =>
      checkoutPayloadDigest({ version: 2, acceptanceDigest: checkoutPayloadDigest(acceptanceState), orderNote: null });

    function existingAttempt(overrides: Record<string, unknown> = {}) {
      return {
        id: 5,
        customerId: 77,
        orderNumber: "GS1",
        paymentStatus: "pending",
        checkoutRequestHash: storedRequestHash(),
        paymentRef: "tok", checkoutFormContent: JSON.stringify({ paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" }),
        createdAt: new Date(),
        ...overrides,
      };
    }

    it("does not consume a slot for an idempotent replay", async () => {
      prepareCheckoutMocks();
      vi.mocked(createGuestCustomer).mockResolvedValue({ id: 77 } as never);
      vi.mocked(findCustomerById).mockResolvedValue({ id: 77, email: "guest@example.com" } as never);
      vi.mocked(findOrderByCheckoutIdempotencyKey).mockResolvedValue(existingAttempt() as never);
      const reserve = vi.fn(async () => undefined);

      await expect(runCheckout(reserve)).resolves.toEqual({ orderNumber: "GS1", paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" });
      expect(reserve).not.toHaveBeenCalled();
      expect(createOrder).not.toHaveBeenCalled();
    });

    // Sayfa yenilendiğinde: ilk denemenin rezervasyonu stok-1 ürünü pasif
    // yaptığı için sepet artık hydrate edilemez; tekrar yine aynı formu döner.
    it("replays the stored form after a reload even though the reserved item no longer hydrates", async () => {
      prepareCheckoutMocks();
      vi.mocked(findCustomerByEmail).mockResolvedValue({ id: 77, email: "guest@example.com", isGuest: true } as never);
      vi.mocked(hydrateCart).mockResolvedValue({ items: [] } as never);
      vi.mocked(findOrderByCheckoutIdempotencyKey).mockResolvedValue(existingAttempt() as never);
      const reserve = vi.fn(async () => undefined);

      await expect(runCheckout(reserve)).resolves.toEqual({ orderNumber: "GS1", paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" });
      expect(hydrateCart).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(createOrder).not.toHaveBeenCalled();
    });

    it("does not hand out the form of a closed or expired attempt", async () => {
      prepareCheckoutMocks();
      vi.mocked(findCustomerByEmail).mockResolvedValue({ id: 77, email: "guest@example.com", isGuest: true } as never);
      vi.mocked(findOrderByCheckoutIdempotencyKey).mockResolvedValueOnce(existingAttempt({ paymentStatus: "failed" }) as never);
      await expect(runCheckout(vi.fn(async () => undefined))).rejects.toBeInstanceOf(CheckoutAttemptClosedError);

      vi.mocked(findOrderByCheckoutIdempotencyKey).mockResolvedValueOnce(
        existingAttempt({ createdAt: new Date(Date.now() - 40 * 60 * 1000) }) as never,
      );
      await expect(runCheckout(vi.fn(async () => undefined))).rejects.toBeInstanceOf(CheckoutAttemptClosedError);
      expect(createOrder).not.toHaveBeenCalled();
    });
  });

  // bkz. satın alma denetimi PF-12 / PF-8.
  it("stores the variant label snapshot and contract acceptance evidence on the order", async () => {
    prepareCheckoutMocks();
    vi.mocked(hydrateCart).mockResolvedValue({
      items: [{
        productId: 11,
        variantId: 101,
        variantLabel: "M / Siyah",
        productName: "Test Ürün",
        productSlug: "test-urun",
        image: null,
        unitPrice: "100.00",
        quantity: 1,
        lineTotal: "100.00",
      }],
    } as never);
    vi.mocked(createGuestCustomer).mockResolvedValue({ id: 77 } as never);
    vi.mocked(findCustomerById).mockResolvedValue({ id: 77, email: "guest@example.com" } as never);
    vi.mocked(findOrderByCheckoutIdempotencyKey).mockResolvedValue(null as never);
    vi.mocked(createOrder).mockResolvedValue({ order: { id: 9, orderNumber: "GS9" }, items: [] } as never);
    vi.mocked(initializeCheckoutForm).mockResolvedValue({ status: "success", token: "tok", paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" } as never);
    const token = createContractAcceptanceToken({
      version: 1,
      sessionBinding: "session-binding",
      identityNumber: "12345678901",
      cartLines: [{ productId: 11, variantId: 101, quantity: 1 }],
      buyer: { ...address, email: "guest@example.com" },
      vendorBlocks: [{
        vendorId: 3,
        storeName: "Test Mağaza",
        legalName: "Test Satıcı",
        taxId: null,
        legalAddress: null,
        items: [{ productNameSnapshot: "Test Ürün", variantLabel: "M / Siyah", unitPrice: "100.00", quantity: 1, total: "100.00" }],
        lineTotal: "100.00",
      }],
      subtotal: "100.00",
      shippingFee: "0.00",
      couponCode: null,
      discountAmount: "0.00",
      total: "100.00",
    });

    await expect(startCheckout(
      undefined,
      [{ productId: 11, variantId: 101, quantity: 1 }],
      address,
      "guest@example.com",
      undefined,
      true,
      undefined,
      "12345678901",
      "203.0.113.7",
      token,
      "session-binding",
      "checkout-key-123456789",
      async () => undefined,
      { acceptanceUserAgent: "Mozilla/5.0\r\nX-Test: 1" },
    )).resolves.toEqual({ orderNumber: "GS9", paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" });

    expect(createOrder).toHaveBeenCalledWith(expect.objectContaining({
      contractAcceptedIp: "203.0.113.7",
      contractAcceptedUserAgent: "Mozilla/5.0  X-Test: 1",
      items: [expect.objectContaining({ variantId: 101, variantLabel: "M / Siyah" })],
    }));
  });

  it("accepts the preview of a three-piece package without changing quantity or price", async () => {
    prepareCheckoutMocks();
    vi.mocked(hydrateCart).mockResolvedValue({
      items: [{
        productId: 11,
        variantId: 101,
        variantLabel: "M / Siyah", packageUnits: 3,
        productName: "Test Ürün",
        productSlug: "test-urun",
        image: null,
        unitPrice: "100.00",
        quantity: 1,
        lineTotal: "100.00",
      }],
    } as never);
    vi.mocked(createGuestCustomer).mockResolvedValue({ id: 77 } as never);
    vi.mocked(findCustomerById).mockResolvedValue({ id: 77, email: "guest@example.com" } as never);
    vi.mocked(findOrderByCheckoutIdempotencyKey).mockResolvedValue(null as never);
    vi.mocked(createOrder).mockResolvedValue({ order: { id: 9, orderNumber: "GS9" }, items: [] } as never);
    vi.mocked(initializeCheckoutForm).mockResolvedValue({ status: "success", token: "tok", paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" } as never);
    const { contractAcceptanceToken: token } = await previewContract(
      undefined, [{ productId: 11, variantId: 101, quantity: 1 }], address,
      "12345678901", "session-binding", "guest@example.com",
    );
    await expect(startCheckout(
      undefined,
      [{ productId: 11, variantId: 101, quantity: 1 }],
      address,
      "guest@example.com",
      undefined,
      true,
      undefined,
      "12345678901",
      "203.0.113.7",
      token,
      "session-binding",
      "checkout-key-123456789",
      async () => undefined,
      { acceptanceUserAgent: "Mozilla/5.0\r\nX-Test: 1" },
    )).resolves.toEqual({ orderNumber: "GS9", paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" });

    expect(createOrder).toHaveBeenCalledWith(expect.objectContaining({
      contractAcceptedIp: "203.0.113.7",
      contractAcceptedUserAgent: "Mozilla/5.0  X-Test: 1",
      items: [expect.objectContaining({ variantId: 101, variantLabel: "M / Siyah · 3 parçalı paket", quantity: 1, total: "100.00" })],
    }));
  });

  it("normalises the acceptance User-Agent", () => {
    expect(normalizeAcceptanceUserAgent(undefined)).toBeUndefined();
    expect(normalizeAcceptanceUserAgent("   ")).toBeUndefined();
    expect(normalizeAcceptanceUserAgent("a".repeat(600))).toHaveLength(512);
  });

  // bkz. satın alma denetimi PF-19.
  it("rejects a zero total before reserving stock or calling iyzico", async () => {
    prepareCheckoutMocks();
    vi.mocked(resolveCheckoutTotals).mockResolvedValue({
      subtotal: 100,
      shippingFee: 0,
      shippingBreakdown: [],
      freeShippingThreshold: 500,
      discountAmount: 100,
      total: 0,
      couponId: 4,
      couponCode: "HEPSI",
      campaignId: null,
    });

    await expect(
      startCheckout(
        undefined,
        [{ productId: 11, quantity: 1 }],
        address,
        "guest@example.com",
        undefined,
        true,
        "HEPSI",
        "12345678901",
        "127.0.0.1",
        "any-token",
        "session-binding",
        "checkout-key-123456789",
      ),
    ).rejects.toBeInstanceOf(ZeroTotalCheckoutError);
    expect(createOrder).not.toHaveBeenCalled();
    expect(createGuestCustomer).not.toHaveBeenCalled();
  });

  describe("payment basket v2", () => {
    function prepareTwoItemCart(totals: Partial<Awaited<ReturnType<typeof resolveCheckoutTotals>>>) {
      prepareCheckoutMocks();
      vi.mocked(hydrateCart).mockResolvedValue({
        items: [
          { productId: 11, productName: "Şal A", productSlug: "sal-a", image: null, unitPrice: "100.00", quantity: 1, lineTotal: "100.00" },
          { productId: 12, productName: "Şal B", productSlug: "sal-b", image: null, unitPrice: "100.00", quantity: 2, lineTotal: "200.00" },
        ],
      } as never);
      vi.mocked(fetchProductsForCheckout).mockResolvedValue([
        { id: 11, vendorId: 3, categoryId: 9, status: "active", vendorStatus: "approved", freeShipping: false, storeName: "Test Mağaza" },
        { id: 12, vendorId: 3, categoryId: 9, status: "active", vendorStatus: "approved", freeShipping: false, storeName: "Test Mağaza" },
      ] as never);
      vi.mocked(resolveCheckoutTotals).mockResolvedValue({
        subtotal: 300,
        shippingFee: 59.9,
        shippingBreakdown: [{ storeName: "Test Mağaza", fee: "59.90", free: false }],
        freeShippingThreshold: 0,
        discountAmount: 15,
        total: 344.9,
        couponId: 4,
        couponCode: "IND5",
        campaignId: null,
        vendorFundedItemDiscounts: [0, 0],
        platformFundedItemDiscounts: [5, 10],
        vendorShipping: [{ vendorId: 3, storeName: "Test Mağaza", fee: 59.9 }],
        ...totals,
      });
      vi.mocked(createGuestCustomer).mockResolvedValue({ id: 77 } as never);
      vi.mocked(findCustomerById).mockResolvedValue({ id: 77, email: "guest@example.com" } as never);
      vi.mocked(findOrderByCheckoutIdempotencyKey).mockResolvedValue(null as never);
      vi.mocked(createOrder).mockResolvedValue({ order: { id: 9, orderNumber: "GS9" }, items: [] } as never);
      vi.mocked(initializeCheckoutForm).mockResolvedValue({ status: "success", token: "tok", paymentPageUrl: "https://sandbox-cpp.iyzipay.com/?token=tok" } as never);
    }

    const cart = [{ productId: 11, quantity: 1 }, { productId: 12, quantity: 2 }];

    it("sends net items plus one shipping item per vendor with price = paidPrice = Σ items = total", async () => {
      prepareTwoItemCart({});
      const { contractAcceptanceToken: token } = await previewContract(undefined, cart, address, "12345678901", "session-binding", "guest@example.com", "IND5");
      await startCheckout(undefined, cart, address, "guest@example.com", undefined, true, "IND5", "12345678901", "203.0.113.7", token, "session-binding", "checkout-key-123456789", async () => undefined);

      const request = vi.mocked(initializeCheckoutForm).mock.calls[0]![0] as { price: string; paidPrice: string; basketItems: Array<{ id: string; price: string; itemType: string; category1: string }> };
      expect(request.price).toBe("344.90");
      expect(request.paidPrice).toBe("344.90");
      expect(request.basketItems.map((item) => item.price)).toEqual(["95.00", "190.00", "59.90"]);
      const shippingItem = request.basketItems[2]!;
      expect(shippingItem).toMatchObject({ itemType: "VIRTUAL", category1: "Kargo" });
      expect(shippingItem.id).toMatch(/^kargo-GS\d+-3$/);

      expect(createOrder).toHaveBeenCalledWith(expect.objectContaining({
        paymentBasketVersion: 2,
        subtotal: "300.00",
        shippingFee: "59.90",
        discountAmount: "15.00",
        total: "344.90",
        shippingCharges: [{ vendorId: 3, amount: "59.90", paymentItemRef: shippingItem.id }],
        items: [
          expect.objectContaining({ productId: 11, total: "100.00", campaignDiscount: "0.00", platformDiscount: "5.00" }),
          expect.objectContaining({ productId: 12, total: "200.00", campaignDiscount: "0.00", platformDiscount: "10.00" }),
        ],
      }));
    });

    it("rejects an item that a discount would drop to 0 TL before reserving stock", async () => {
      prepareTwoItemCart({ discountAmount: 100, total: 259.9, platformFundedItemDiscounts: [100, 0] });
      await expect(
        startCheckout(undefined, cart, address, "guest@example.com", undefined, true, "IND5", "12345678901", "127.0.0.1", "any-token", "session-binding", "checkout-key-123456789"),
      ).rejects.toBeInstanceOf(UnpayableBasketItemError);
      await expect(previewContract(undefined, cart, address, "12345678901", "session-binding", "guest@example.com", "IND5"))
        .rejects.toBeInstanceOf(UnpayableBasketItemError);
      expect(createOrder).not.toHaveBeenCalled();
      expect(initializeCheckoutForm).not.toHaveBeenCalled();
    });
  });
});
