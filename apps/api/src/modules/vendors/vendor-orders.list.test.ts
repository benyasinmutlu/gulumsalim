import { describe, expect, it } from "vitest";
import {
  clampPage,
  orderUrgency,
  PTT_CANCEL_LOCK_MESSAGE,
  pttCancelLock,
  statusTransitionMessage,
  SUSPENDED_CANCEL_MESSAGE,
  vendorCancelBlockedReason,
} from "./vendor-orders.list";

const NOW = new Date("2026-12-22T12:00:00.000Z");

describe("orderUrgency", () => {
  it("uses the ship-by deadline for open items", () => {
    expect(orderUrgency({ vendorStatus: "pending", shipByDeadline: "2026-12-22T11:00:00.000Z", orderCreatedAt: NOW }, NOW)).toBe("overdue");
    expect(orderUrgency({ vendorStatus: "processing", shipByDeadline: "2026-12-22T20:00:00.000Z", orderCreatedAt: NOW }, NOW)).toBe("warning");
    expect(orderUrgency({ vendorStatus: "pending", shipByDeadline: "2026-12-24T12:00:00.000Z", orderCreatedAt: NOW }, NOW)).toBe("ok");
  });

  it("never flags shipped or closed items", () => {
    expect(orderUrgency({ vendorStatus: "shipped", shipByDeadline: "2026-12-01T00:00:00.000Z", orderCreatedAt: "2026-12-01T00:00:00.000Z" }, NOW)).toBe("ok");
  });

  it("falls back to the order age when no deadline is known", () => {
    expect(orderUrgency({ vendorStatus: "pending", shipByDeadline: null, orderCreatedAt: "2026-12-21T10:00:00.000Z" }, NOW)).toBe("overdue");
    expect(orderUrgency({ vendorStatus: "pending", shipByDeadline: null, orderCreatedAt: "2026-12-21T22:00:00.000Z" }, NOW)).toBe("warning");
  });
});

describe("clampPage", () => {
  it("keeps the page inside the result set", () => {
    expect(clampPage(5, 31, 15)).toBe(3);
    expect(clampPage(0, 31, 15)).toBe(1);
    expect(clampPage(2, 0, 15)).toBe(1);
  });
});

describe("PTT cancel lock (split orders)", () => {
  const base = { provider: "ptt", providerEvents: [] as unknown[], inPttPackage: true };

  it("allows cancelling a package item while PTT has only the pre-registration", () => {
    expect(pttCancelLock({ ...base, providerStatus: "registered" })).toBeNull();
  });

  it("locks while the registration result is uncertain or once PTT accepted the parcel", () => {
    expect(pttCancelLock({ ...base, providerStatus: "registering" })).toBe("uncertain");
    expect(pttCancelLock({ ...base, providerStatus: "registration_pending" })).toBe("uncertain");
    expect(pttCancelLock({ ...base, providerStatus: "tracking" })).toBe("accepted");
    expect(pttCancelLock({ ...base, providerStatus: "registered", providerEvents: [{ description: "KABUL" }] })).toBe("accepted");
  });

  it("never locks an item that is not in the PTT package", () => {
    expect(pttCancelLock({ ...base, providerStatus: "tracking", inPttPackage: false })).toBeNull();
  });

  it("explains why İptal Et is disabled", () => {
    expect(vendorCancelBlockedReason({ ...base, providerStatus: "tracking", vendorStatus: "processing", suspended: false })).toBe(PTT_CANCEL_LOCK_MESSAGE.accepted);
    expect(vendorCancelBlockedReason({ ...base, providerStatus: "registered", vendorStatus: "pending", suspended: true })).toBe(SUSPENDED_CANCEL_MESSAGE);
    expect(vendorCancelBlockedReason({ ...base, providerStatus: "registered", vendorStatus: "pending", suspended: false })).toBeNull();
    expect(vendorCancelBlockedReason({ ...base, providerStatus: "tracking", vendorStatus: "shipped", suspended: false })).toBeNull();
  });
});

describe("statusTransitionMessage", () => {
  it("uses Turkish labels instead of raw status codes", () => {
    expect(statusTransitionMessage("cancelled", "shipped")).toBe('Bu ürün iptal edildiği için "Kargoda" durumuna geçirilemez. Sayfayı yenileyin.');
    expect(statusTransitionMessage("shipped", "processing")).toBe('"Kargoda" durumundaki ürün "Hazırlanıyor" durumuna geçirilemez. Sayfayı yenileyin.');
  });
});
