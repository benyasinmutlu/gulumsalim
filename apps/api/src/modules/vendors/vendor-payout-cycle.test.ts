import { describe, expect, it } from "vitest";
import { payoutPeriodKey, payoutPeriodLabel } from "./vendor-payout-cycle";
import { ESCROW_HOLD_DAYS, escrowReleaseAt } from "./vendor-escrow";

const ist = (iso: string) => new Date(`${iso}+03:00`);

describe("payout periods (1st and 16th, Europe/Istanbul)", () => {
  it("splits the month at the 16th in Istanbul time", () => {
    expect(payoutPeriodKey(ist("2026-12-01T00:00:00"))).toBe("2026-12-A");
    expect(payoutPeriodKey(ist("2026-12-15T23:59:00"))).toBe("2026-12-A");
    expect(payoutPeriodKey(ist("2026-12-16T00:00:00"))).toBe("2026-12-B");
    expect(payoutPeriodKey(ist("2026-12-31T23:59:00"))).toBe("2026-12-B");
    // 15 Aralık 22:30 UTC = 16 Aralık 01:30 İstanbul
    expect(payoutPeriodKey(new Date("2026-12-15T22:30:00Z"))).toBe("2026-12-B");
  });

  it("labels the period in Turkish", () => {
    expect(payoutPeriodLabel("2026-12-A")).toBe("12.2026 1. dönem");
    expect(payoutPeriodLabel("2027-01-B")).toBe("01.2027 2. dönem");
  });
});

describe("escrow hold", () => {
  it("releases 14 days after delivery", () => {
    expect(ESCROW_HOLD_DAYS).toBe(14);
    expect(escrowReleaseAt(new Date("2026-12-01T10:00:00Z"))).toEqual(new Date("2026-12-15T10:00:00Z"));
  });
});
