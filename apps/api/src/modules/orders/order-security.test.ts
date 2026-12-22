import { describe, expect, it } from "vitest";
import { isVerifiedSuccessfulPayment, verifyPaymentBasketTransactions, verifyPaymentItemTransactions } from "./order-security";

const order = {
  orderNumber: "GS17000000001",
  paymentRef: "provider-token",
  subtotal: "100.00",
  total: "149.90",
};

const result = {
  status: "success",
  paymentStatus: "SUCCESS",
  fraudStatus: 1,
  token: "provider-token",
  basketId: order.orderNumber,
  price: "100",
  paidPrice: "149.9",
};

describe("isVerifiedSuccessfulPayment", () => {
  it("accepts a provider success only when it belongs to the order and amounts match", () => {
    expect(isVerifiedSuccessfulPayment(result, order)).toBe(true);
  });

  it.each([
    ["status", { status: "failure" }],
    ["payment status", { paymentStatus: "FAILURE" }],
    ["fraud status", { fraudStatus: 0 }],
    ["missing fraud status", { fraudStatus: undefined }],
    ["provider token", { token: "other-token" }],
    ["basket / order number", { basketId: "another-order" }],
    ["subtotal", { price: "0.01" }],
    ["paid total", { paidPrice: "0.01" }],
    ["invalid money format", { paidPrice: "149.900" }],
  ])("rejects a mismatched %s", (_label, patch) => {
    expect(isVerifiedSuccessfulPayment({ ...result, ...patch }, order)).toBe(false);
  });

  // Ödeme sepeti v1 (deploy öncesi açılmış, hâlâ bekleyen siparişler):
  // price = ara toplam, paidPrice = toplam. Sürüm alanı yoksa da v1 sayılır.
  it("accepts the legacy v1 basket only with price = subtotal", () => {
    expect(isVerifiedSuccessfulPayment(result, { ...order, paymentBasketVersion: 1 })).toBe(true);
    expect(isVerifiedSuccessfulPayment({ ...result, price: "149.9" }, { ...order, paymentBasketVersion: 1 })).toBe(false);
  });

  // Ödeme sepeti v2: price = paidPrice = toplam (net kalemler + kargo kalemleri).
  it("accepts a v2 basket only with price = paidPrice = total", () => {
    const v2 = { ...order, paymentBasketVersion: 2 };
    expect(isVerifiedSuccessfulPayment({ ...result, price: "149.9" }, v2)).toBe(true);
    // v2 siparişte eski biçim (price = ara toplam) kabul edilmez.
    expect(isVerifiedSuccessfulPayment(result, v2)).toBe(false);
    expect(isVerifiedSuccessfulPayment({ ...result, price: "149.9", paidPrice: "149.89" }, v2)).toBe(false);
    expect(isVerifiedSuccessfulPayment({ ...result, price: "149.90", fraudStatus: 0 }, v2)).toBe(false);
  });

  it("rejects an unknown basket version", () => {
    expect(isVerifiedSuccessfulPayment(result, { ...order, paymentBasketVersion: 3 })).toBe(false);
    expect(isVerifiedSuccessfulPayment({ ...result, price: "149.9" }, { ...order, paymentBasketVersion: 3 })).toBe(false);
  });
});

describe("verifyPaymentBasketTransactions (v2 shipping items)", () => {
  const orderItems = [
    { id: 1, productId: 10, paymentItemRef: "ref-a" },
    { id: 2, productId: 11, paymentItemRef: "ref-b" },
  ];
  const shippingCharges = [{ id: 70, paymentItemRef: "kargo-GS1-3" }, { id: 71, paymentItemRef: "kargo-GS1-4" }];
  const providerItems = [
    { itemId: "kargo-GS1-4", paymentTransactionId: "tx-s4", paidPrice: "59.9" },
    { itemId: "ref-b", paymentTransactionId: "tx-b", paidPrice: "190" },
    { itemId: "ref-a", paymentTransactionId: "tx-a", paidPrice: "95.00" },
    { itemId: "kargo-GS1-3", paymentTransactionId: "tx-s3", paidPrice: "59.90" },
  ];

  it("maps order items and one shipping item per vendor charge", () => {
    expect(verifyPaymentBasketTransactions(providerItems, orderItems, shippingCharges)).toEqual({
      items: [
        { orderItemId: 1, paymentTransactionId: "tx-a", paidPrice: "95.00" },
        { orderItemId: 2, paymentTransactionId: "tx-b", paidPrice: "190.00" },
      ],
      shipping: [
        { shippingChargeId: 70, paymentTransactionId: "tx-s3", paidPrice: "59.90" },
        { shippingChargeId: 71, paymentTransactionId: "tx-s4", paidPrice: "59.90" },
      ],
    });
  });

  it("requires the provider list to be exactly items + shipping items", () => {
    // Kargo kalemi eksik / fazla / tanınmayan.
    expect(verifyPaymentBasketTransactions(providerItems.slice(1), orderItems, shippingCharges)).toBeNull();
    expect(verifyPaymentBasketTransactions(providerItems, orderItems, shippingCharges.slice(0, 1))).toBeNull();
    expect(verifyPaymentBasketTransactions(
      providerItems.map((item) => (item.itemId === "kargo-GS1-3" ? { ...item, itemId: "kargo-OTHER-3" } : item)),
      orderItems,
      shippingCharges,
    )).toBeNull();
    // v1 siparişte (kargo satırı yok) kargo kalemli bir sonuç kabul edilmez.
    expect(verifyPaymentBasketTransactions(providerItems, orderItems, [])).toBeNull();
    expect(verifyPaymentItemTransactions(providerItems, orderItems)).toBeNull();
  });

  it("never pairs shipping items with legacy product-id baskets", () => {
    expect(verifyPaymentBasketTransactions(
      [{ itemId: "10", paymentTransactionId: "tx-a" }, { itemId: "kargo-GS1-3", paymentTransactionId: "tx-s" }],
      [{ id: 1, productId: 10, paymentItemRef: null }],
      [{ id: 70, paymentItemRef: "kargo-GS1-3" }],
    )).toBeNull();
  });
});

describe("verifyPaymentItemTransactions", () => {
  it("maps modern UUID basket references to exact order items", () => {
    expect(verifyPaymentItemTransactions(
      [{ itemId: "ref-b", paymentTransactionId: "tx-b" }, { itemId: "ref-a", paymentTransactionId: "tx-a" }],
      [{ id: 1, productId: 10, paymentItemRef: "ref-a" }, { id: 2, productId: 10, paymentItemRef: "ref-b" }],
    )).toEqual([
      { orderItemId: 1, paymentTransactionId: "tx-a" },
      { orderItemId: 2, paymentTransactionId: "tx-b" },
    ]);
  });

  it("supports legacy product ids only when products are unique", () => {
    expect(verifyPaymentItemTransactions(
      [{ itemId: "10", paymentTransactionId: "tx-a" }],
      [{ id: 1, productId: 10, paymentItemRef: null }],
    )).toEqual([{ orderItemId: 1, paymentTransactionId: "tx-a" }]);
    expect(verifyPaymentItemTransactions(
      [{ itemId: "10", paymentTransactionId: "tx-a" }, { itemId: "11", paymentTransactionId: "tx-b" }],
      [{ id: 1, productId: 10, paymentItemRef: null }, { id: 2, productId: 10, paymentItemRef: null }],
    )).toBeNull();
  });

  it("carries the provider paid price per item without making it a payment gate", () => {
    const mapped = verifyPaymentItemTransactions(
      [
        { itemId: "ref-a", paymentTransactionId: "tx-a", paidPrice: "89.9" },
        { itemId: "ref-b", paymentTransactionId: "tx-b", paidPrice: "33.33999999" },
        { itemId: "ref-c", paymentTransactionId: "tx-c", paidPrice: 59.95 },
      ],
      [
        { id: 1, productId: 10, paymentItemRef: "ref-a" },
        { id: 2, productId: 11, paymentItemRef: "ref-b" },
        { id: 3, productId: 12, paymentItemRef: "ref-c" },
      ],
    );
    expect(mapped).toEqual([
      { orderItemId: 1, paymentTransactionId: "tx-a", paidPrice: "89.90" },
      { orderItemId: 2, paymentTransactionId: "tx-b", paidPrice: "33.33" },
      { orderItemId: 3, paymentTransactionId: "tx-c", paidPrice: "59.95" },
    ]);
    // iyzico'nun oransal indirim dağıtımındaki çok haneli tutar kuruşa AŞAĞI
    // yuvarlanır: iade tavanı tahsil edilen tutarı asla aşmaz.
    expect(mapped![1]!.paidPrice).toBe("33.33");
  });

  it("rejects missing, duplicate or incomplete provider mappings", () => {
    const orderItems = [{ id: 1, productId: 10, paymentItemRef: "ref-a" }];
    expect(verifyPaymentItemTransactions(undefined, orderItems)).toBeNull();
    expect(verifyPaymentItemTransactions([{ itemId: "ref-a" }], orderItems)).toBeNull();
    expect(verifyPaymentItemTransactions([{ itemId: "other", paymentTransactionId: "tx" }], orderItems)).toBeNull();
  });
});
