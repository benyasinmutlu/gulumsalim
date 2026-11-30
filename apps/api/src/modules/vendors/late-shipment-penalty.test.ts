import { describe, expect, it } from "vitest";
import { isShipmentLate, latePenaltyAmount, LATE_SHIPMENT_PENALTY_PERCENT } from "./late-shipment-penalty";

const ist = (iso: string) => new Date(`${iso}+03:00`);

describe("late shipment penalty", () => {
  it("is 25% of the paid amount (falls back to the line total), rounded to kuruş", () => {
    expect(LATE_SHIPMENT_PENALTY_PERCENT).toBe(25);
    expect(latePenaltyAmount("200.00", "250.00")).toBe("50.00");
    expect(latePenaltyAmount(null, "149.90")).toBe("37.48"); // 37.475 → 37.48
    expect(latePenaltyAmount(null, "0.01")).toBe("0.00");
  });

  it("is not late before the 48 business-hour deadline", () => {
    const paidAt = ist("2026-12-07T10:00:00"); // Pazartesi → son tarih Çarşamba 10:00
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-09T09:59:00"))).toBe(false);
  });

  it("is late after the deadline when not shipped", () => {
    const paidAt = ist("2026-12-07T10:00:00");
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-09T10:01:00"))).toBe(true);
  });

  it("is late when shipped after the deadline, not when shipped in time", () => {
    const paidAt = ist("2026-12-07T10:00:00");
    const now = ist("2026-12-12T10:00:00");
    expect(isShipmentLate({ paidAt, shippedAt: ist("2026-12-10T08:00:00") }, now)).toBe(true);
    expect(isShipmentLate({ paidAt, shippedAt: ist("2026-12-09T09:00:00") }, now)).toBe(false);
  });

  it("weekends do not count: paid Friday 18:00, shipped Tuesday 17:00 is on time", () => {
    const paidAt = ist("2026-12-04T18:00:00"); // Cuma → son tarih Salı 18:00
    expect(isShipmentLate({ paidAt, shippedAt: ist("2026-12-08T17:00:00") }, ist("2026-12-10T00:00:00"))).toBe(false);
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-08T17:59:00"))).toBe(false);
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-08T18:01:00"))).toBe(true);
  });
});
