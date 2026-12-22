import { describe, expect, it } from "vitest";
import {
  automaticPayoutNote,
  describePayoutPeriod,
  isAutomaticPayout,
  nextPayoutPeriodStart,
  payoutPeriodKey,
  payoutPeriodLabel,
} from "./vendor-payout-cycle";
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

describe("next payout period start (Europe/Istanbul)", () => {
  it("is the 16th in the first half and the 1st of next month in the second", () => {
    expect(nextPayoutPeriodStart(ist("2026-12-03T10:00:00"))).toEqual(ist("2026-12-16T00:00:00"));
    expect(nextPayoutPeriodStart(ist("2026-12-15T23:59:00"))).toEqual(ist("2026-12-16T00:00:00"));
    expect(nextPayoutPeriodStart(ist("2026-12-16T00:00:00"))).toEqual(ist("2027-01-01T00:00:00"));
    expect(nextPayoutPeriodStart(ist("2027-02-28T12:00:00"))).toEqual(ist("2027-03-01T00:00:00"));
  });
});

describe("payout source", () => {
  it("tells the scheduler's period payout from a seller request", () => {
    expect(isAutomaticPayout({ periodKey: "2026-12-B", note: automaticPayoutNote("2026-12-B") })).toBe(true);
    expect(isAutomaticPayout({ periodKey: "2026-12-B", note: null })).toBe(false);
    expect(isAutomaticPayout({ periodKey: "2026-12-B", note: "Acil ihtiyaç" })).toBe(false);
    expect(isAutomaticPayout({ periodKey: null, note: null })).toBe(false);
  });
});

// Reddedilen talep dönemi kilitlemez (0104); otomatik tur ise aynı hesaba
// yeniden talep açmaz, satıcı red sonrasında banka hesabını değiştirdiyse açar.
describe("describePayoutPeriod", () => {
  const now = ist("2026-12-20T12:00:00");
  const base = { note: null, periodKey: "2026-12-B", rejectionReason: null, processedAt: null };
  const rejected = { ...base, id: 2, amount: "300.00", status: "rejected" as const, requestedAt: ist("2026-12-17T09:00:00"), processedAt: ist("2026-12-18T10:00:00"), rejectionReason: "IBAN sahibi uyuşmuyor" };

  it("reports a live payout and blocks the period", () => {
    const state = describePayoutPeriod("2026-12-B", now, [
      { ...base, id: 3, amount: "120.00", status: "pending", requestedAt: ist("2026-12-19T09:00:00"), note: automaticPayoutNote("2026-12-B") },
      rejected,
    ], null);
    expect(state).toMatchObject({
      periodLabel: "12.2026 2. dönem",
      nextPeriodStartsAt: ist("2027-01-01T00:00:00").toISOString(),
      livePayout: { id: 3, status: "pending", automatic: true },
      rejectedPayout: null,
      autoPayoutPossible: false,
    });
  });

  it("surfaces the rejection reason and keeps the scheduler off the same account", () => {
    const state = describePayoutPeriod("2026-12-B", now, [rejected], ist("2026-12-01T00:00:00"));
    expect(state.livePayout).toBeNull();
    expect(state.rejectedPayout).toMatchObject({ id: 2, amount: "300.00", rejectionReason: "IBAN sahibi uyuşmuyor" });
    expect(state.autoPayoutPossible).toBe(false);
  });

  it("lets the scheduler retry after the seller changes the bank account", () => {
    const state = describePayoutPeriod("2026-12-B", now, [rejected], ist("2026-12-19T08:00:00"));
    expect(state.autoPayoutPossible).toBe(true);
  });

  it("allows an automatic payout in an untouched period", () => {
    expect(describePayoutPeriod("2026-12-B", now, [], null)).toMatchObject({ livePayout: null, rejectedPayout: null, autoPayoutPossible: true });
  });
});
