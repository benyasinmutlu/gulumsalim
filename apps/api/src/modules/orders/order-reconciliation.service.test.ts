import { describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { PAYMENT_ABANDON_MS, reconcilePendingOrders, type ReconcileDeps } from "./order-reconciliation.service";

const app = {
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
} as unknown as FastifyInstance;

const NOW = Date.parse("2026-11-27T12:00:00Z");
const clock = { now: () => NOW };
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60 * 1000);
const order = (id: number, paymentRef: string | null, createdAt = minutesAgo(20)) => ({ id, orderNumber: `GS-${id}`, paymentRef, createdAt });
const deps = (overrides: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
  findStale: async () => [],
  handleCallback: async () => null,
  markFailed: async () => true,
  ...overrides,
});

describe("reconcilePendingOrders", () => {
  it("closes an order whose checkout form was never created", async () => {
    const markFailed = vi.fn(async () => true);
    const result = await reconcilePendingOrders(app, clock, deps({ findStale: async () => [order(1, null)], markFailed }));
    expect(markFailed).toHaveBeenCalledWith(1);
    expect(result).toMatchObject({ checked: 1, closed: 1, errors: 0 });
  });

  it("recovers a successful lost callback", async () => {
    const result = await reconcilePendingOrders(app, clock, deps({
      findStale: async () => [order(2, "token")],
      handleCallback: async () => ({ orderNumber: "GS-2", success: true, outcome: "paid" }),
    }));
    expect(result).toMatchObject({ recovered: 1, closed: 0 });
  });

  it("never closes the order itself through the callback path", async () => {
    const handleCallback = vi.fn(async () => ({ orderNumber: "GS-5", success: false, outcome: "failed" as const }));
    await reconcilePendingOrders(app, clock, deps({ findStale: async () => [order(5, "token")], handleCallback }));
    expect(handleCallback).toHaveBeenCalledWith(app, "token", { closeOnDefinitiveFailure: false });
  });

  // bkz. satın alma denetimi PF-1: alıcı açık formda yeniden deneyebilir.
  it("does not close a young order even on a definitive FAILURE", async () => {
    const markFailed = vi.fn(async () => true);
    const result = await reconcilePendingOrders(app, clock, deps({
      findStale: async () => [order(6, "token", minutesAgo(45))],
      handleCallback: async () => ({ orderNumber: "GS-6", success: false, outcome: "failed" }),
      markFailed,
    }));
    expect(markFailed).not.toHaveBeenCalled();
    expect(result).toMatchObject({ stillPending: 1, closed: 0 });
  });

  it("closes an order older than the abandon window when the outcome is not SUCCESS", async () => {
    const markFailed = vi.fn(async () => true);
    const result = await reconcilePendingOrders(app, clock, deps({
      findStale: async () => [
        order(7, "a", minutesAgo(61)),
        order(8, "b", new Date(NOW - PAYMENT_ABANDON_MS)),
      ],
      handleCallback: vi.fn()
        .mockResolvedValueOnce({ orderNumber: "GS-7", success: false, outcome: "pending" })
        .mockResolvedValueOnce({ orderNumber: "GS-8", success: false, outcome: "failed" }),
      markFailed,
    }));
    expect(markFailed).toHaveBeenCalledWith(7);
    expect(markFailed).toHaveBeenCalledWith(8);
    expect(result).toMatchObject({ closed: 2, stillPending: 0 });
  });

  it("recovers a late SUCCESS on an old order instead of closing it", async () => {
    const markFailed = vi.fn(async () => true);
    const result = await reconcilePendingOrders(app, clock, deps({
      findStale: async () => [order(9, "token", minutesAgo(90))],
      handleCallback: async () => ({ orderNumber: "GS-9", success: true, outcome: "paid" }),
      markFailed,
    }));
    expect(markFailed).not.toHaveBeenCalled();
    expect(result).toMatchObject({ recovered: 1 });
  });

  it("never closes an order iyzico reported as SUCCESS but which failed verification", async () => {
    const markFailed = vi.fn(async () => true);
    const result = await reconcilePendingOrders(app, clock, deps({
      findStale: async () => [order(11, "token", minutesAgo(180))],
      handleCallback: async () => ({ orderNumber: "GS-11", success: false, outcome: "pending", providerReportedSuccess: true }),
      markFailed,
    }));
    expect(markFailed).not.toHaveBeenCalled();
    expect(result).toMatchObject({ stillPending: 1, closed: 0 });
    expect(app.log.error).toHaveBeenCalled();
  });

  it("isolates a transient provider error and continues", async () => {
    const handleCallback = vi.fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ orderNumber: "GS-4", success: true, outcome: "paid" });
    const result = await reconcilePendingOrders(app, clock, deps({
      findStale: async () => [order(3, "a"), order(4, "b")],
      handleCallback,
    }));
    expect(result).toMatchObject({ checked: 2, recovered: 1, errors: 1 });
  });

  it("does not close an old order when the provider call itself fails", async () => {
    const markFailed = vi.fn(async () => true);
    const result = await reconcilePendingOrders(app, clock, deps({
      findStale: async () => [order(10, "token", minutesAgo(120))],
      handleCallback: async () => {
        throw new Error("network");
      },
      markFailed,
    }));
    expect(markFailed).not.toHaveBeenCalled();
    expect(result).toMatchObject({ errors: 1, closed: 0 });
  });

  it("passes configured age and batch limit to the repository", async () => {
    const findStale = vi.fn(async () => []);
    await reconcilePendingOrders(app, { staleMs: 1234, limit: 7 }, deps({ findStale }));
    expect(findStale).toHaveBeenCalledWith(1234, 7);
  });
});
