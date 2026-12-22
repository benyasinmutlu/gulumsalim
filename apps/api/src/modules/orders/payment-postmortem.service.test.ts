import { describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { checkRecentlyFailedPayments, inspectFailedOrderPayment, type PostmortemDeps } from "./payment-postmortem.service";
import { claimPostmortemCheck } from "./payment-postmortem.scheduler";
import type { CheckoutFormRetrieveResult } from "./iyzico.client";

const app = { log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as FastifyInstance;

type FailedOrder = Parameters<typeof inspectFailedOrderPayment>[1];

const failedOrder = (id: number, overrides: Partial<FailedOrder> = {}): FailedOrder => ({
  id,
  orderNumber: `GS-${id}`,
  paymentRef: `token-${id}`,
  paymentStatus: "failed",
  subtotal: "100.00",
  total: "100.00",
  ...overrides,
}) as FailedOrder;

const success = (id: number, overrides: Partial<CheckoutFormRetrieveResult> = {}): CheckoutFormRetrieveResult => ({
  status: "success",
  paymentStatus: "SUCCESS",
  fraudStatus: 1,
  token: `token-${id}`,
  basketId: `GS-${id}`,
  price: "100.00",
  paidPrice: "100.00",
  paymentId: `pay-${id}`,
  itemTransactions: [{ itemId: "ref-1", paymentTransactionId: "tx-1", paidPrice: "100.00" }],
  ...overrides,
});

const deps = (overrides: Partial<PostmortemDeps> = {}): PostmortemDeps => ({
  findCandidates: async () => [],
  claimCheck: async () => true,
  retrieve: async () => ({ status: "success", paymentStatus: "FAILURE" }) as CheckoutFormRetrieveResult,
  findPaymentItems: async () => [{ id: 11, productId: 5, paymentItemRef: "ref-1" }],
  // Sepet v1 siparişi: kargo kalemi yok.
  findShippingCharges: async () => [],
  recordOrphan: vi.fn(async () => true),
  verifySignature: () => true,
  ...overrides,
});

describe("inspectFailedOrderPayment", () => {
  it("records a verified orphaned payment without touching the order", async () => {
    const recordOrphan = vi.fn(async () => true);
    const outcome = await inspectFailedOrderPayment(app, failedOrder(1), deps({ retrieve: async () => success(1), recordOrphan }), () => new Date("2026-11-27T12:00:00Z"));
    expect(outcome).toBe("orphaned");
    expect(recordOrphan).toHaveBeenCalledWith(expect.objectContaining({
      orderId: 1,
      paymentId: "pay-1",
      paidPrice: "100.00",
      orderPaymentStatus: "failed",
      detectedBy: "postmortem",
      verified: true,
    }));
  });

  it("still flags a SUCCESS that fails verification (fraudStatus 0)", async () => {
    const recordOrphan = vi.fn(async () => true);
    const outcome = await inspectFailedOrderPayment(app, failedOrder(2), deps({ retrieve: async () => success(2, { fraudStatus: 0 }), recordOrphan }));
    expect(outcome).toBe("orphaned_unverified");
    expect(recordOrphan).toHaveBeenCalledWith(expect.objectContaining({ orderId: 2, verified: false }));
  });

  it("treats a definitive FAILURE as not captured", async () => {
    const recordOrphan = vi.fn(async () => true);
    expect(await inspectFailedOrderPayment(app, failedOrder(3), deps({ recordOrphan }))).toBe("not_captured");
    expect(recordOrphan).not.toHaveBeenCalled();
  });

  it("treats an error body as inconclusive", async () => {
    const recordOrphan = vi.fn(async () => true);
    const outcome = await inspectFailedOrderPayment(app, failedOrder(4), deps({
      retrieve: async () => ({ status: "failure", errorMessage: "Sistem hatası" }) as CheckoutFormRetrieveResult,
      recordOrphan,
    }));
    expect(outcome).toBe("inconclusive");
    expect(recordOrphan).not.toHaveBeenCalled();
  });

  it("ignores a SUCCESS that belongs to another token", async () => {
    const recordOrphan = vi.fn(async () => true);
    const outcome = await inspectFailedOrderPayment(app, failedOrder(5), deps({ retrieve: async () => success(6), recordOrphan }));
    expect(outcome).toBe("inconclusive");
    expect(recordOrphan).not.toHaveBeenCalled();
  });

  // Ödeme sepeti v2: price = paidPrice = toplam, kargo kalemi de eşleşmeli.
  it("verifies a basket v2 capture including the shipping item", async () => {
    const recordOrphan = vi.fn(async () => true);
    const v2Order = failedOrder(8, { subtotal: "100.00", total: "159.90", paymentBasketVersion: 2 } as Partial<FailedOrder>);
    const v2Success = success(8, {
      price: "159.9",
      paidPrice: "159.9",
      itemTransactions: [
        { itemId: "ref-1", paymentTransactionId: "tx-1", paidPrice: "100.00" },
        { itemId: "kargo-GS-8-3", paymentTransactionId: "tx-ship", paidPrice: "59.90" },
      ],
    });
    const v2Deps = deps({ retrieve: async () => v2Success, recordOrphan, findShippingCharges: async () => [{ id: 70, vendorId: 3, paymentItemRef: "kargo-GS-8-3" }] });
    expect(await inspectFailedOrderPayment(app, v2Order, v2Deps)).toBe("orphaned");
    expect(recordOrphan).toHaveBeenLastCalledWith(expect.objectContaining({ orderId: 8, verified: true }));
    // Kargo kalemi eksikse ya da v1 tutarı (price = ara toplam) gelirse doğrulanmaz.
    expect(await inspectFailedOrderPayment(app, v2Order, { ...v2Deps, findShippingCharges: async () => [] })).toBe("orphaned_unverified");
    expect(await inspectFailedOrderPayment(app, v2Order, { ...v2Deps, retrieve: async () => ({ ...v2Success, price: "100" }) })).toBe("orphaned_unverified");
  });

  it("never calls iyzico for an order that is not failed", async () => {
    const retrieve = vi.fn(async () => success(7));
    expect(await inspectFailedOrderPayment(app, failedOrder(7, { paymentStatus: "paid" }), deps({ retrieve }))).toBe("not_captured");
    expect(retrieve).not.toHaveBeenCalled();
  });
});

describe("checkRecentlyFailedPayments", () => {
  it("caps iyzico calls per run and skips orders whose check is not due", async () => {
    const retrieve = vi.fn(async () => ({ status: "success", paymentStatus: "FAILURE" }) as CheckoutFormRetrieveResult);
    const claimCheck = vi.fn(async (orderId: number) => orderId !== 2);
    const result = await checkRecentlyFailedPayments(app, deps({
      findCandidates: async () => [1, 2, 3, 4, 5].map((id) => failedOrder(id)),
      claimCheck,
      retrieve,
    }), { maxCalls: 3 });
    expect(retrieve).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ candidates: 5, checked: 3, skipped: 1, notCaptured: 3, errors: 0 });
  });

  it("counts a network error without changing anything and keeps going", async () => {
    const retrieve = vi.fn()
      .mockRejectedValueOnce(new Error("ETIMEDOUT"))
      .mockResolvedValueOnce(success(2));
    const recordOrphan = vi.fn(async () => true);
    const result = await checkRecentlyFailedPayments(app, deps({
      findCandidates: async () => [failedOrder(1), failedOrder(2)],
      retrieve,
      recordOrphan,
    }));
    expect(result).toMatchObject({ checked: 2, errors: 1, orphaned: 1 });
    expect(recordOrphan).toHaveBeenCalledTimes(1);
  });
});

describe("claimPostmortemCheck", () => {
  function fakeRedis() {
    const store = new Map<string, number>();
    return {
      set: vi.fn(async (key: string) => {
        if (store.has(key)) return null;
        store.set(key, 1);
        return "OK";
      }),
      incr: vi.fn(async (key: string) => {
        const next = (store.get(key) ?? 0) + 1;
        store.set(key, next);
        return next;
      }),
      expire: vi.fn(async () => 1),
      clearGate: (orderId: number) => store.delete(`payment-postmortem:gate:${orderId}`),
    };
  }

  it("allows one check per spacing window and at most maxChecks in total", async () => {
    const redis = fakeRedis();
    const claim = () => claimPostmortemCheck(redis as never, 9, { maxChecks: 2 });
    expect(await claim()).toBe(true);
    expect(await claim()).toBe(false); // aralık dolmadı
    redis.clearGate(9);
    expect(await claim()).toBe(true);
    redis.clearGate(9);
    expect(await claim()).toBe(false); // toplam sınır
    expect(redis.expire).toHaveBeenCalledTimes(1);
  });
});
