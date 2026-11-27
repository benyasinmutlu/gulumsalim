import { describe, expect, it } from "vitest";
import { floorMoneyToKurus, formatKurus, normalizeMoney, resolveRefundAmount, toKurus } from "./accounting-money";

describe("floorMoneyToKurus", () => {
  it("floors provider amounts with sub-kuruş precision so refunds never exceed what was charged", () => {
    expect(floorMoneyToKurus("89.98648649")).toBe("89.98");
    expect(floorMoneyToKurus("33.339")).toBe("33.33");
    expect(floorMoneyToKurus("149.9")).toBe("149.90");
    expect(floorMoneyToKurus(59.95)).toBe("59.95");
    expect(floorMoneyToKurus("12")).toBe("12.00");
  });

  it("rejects invalid formats", () => {
    expect(floorMoneyToKurus("-1.00")).toBeNull();
    expect(floorMoneyToKurus("1e3")).toBeNull();
    expect(floorMoneyToKurus("abc")).toBeNull();
    expect(floorMoneyToKurus(undefined)).toBeNull();
  });
});

describe("toKurus / normalizeMoney", () => {
  it.each([
    ["149.90", 14990n],
    ["149.9", 14990n],
    ["100", 10000n],
    ["0.01", 1n],
    ["1.10000000", 110n],
    [149.9, 14990n],
    [0, 0n],
  ])("converts %s exactly", (input, expected) => {
    expect(toKurus(input)).toBe(expected);
  });

  it.each([["33.333"], ["-1.00"], ["1e3"], [""], ["abc"], ["01.00"], [null], [undefined]])("rejects %s instead of rounding", (input) => {
    expect(toKurus(input as string | null | undefined)).toBeNull();
  });

  it("formats kuruş as a two-decimal string", () => {
    expect(formatKurus(14990n)).toBe("149.90");
    expect(formatKurus(5n)).toBe("0.05");
    expect(formatKurus(-250n)).toBe("-2.50");
    expect(normalizeMoney("149.9")).toBe("149.90");
    expect(normalizeMoney(" 12 ")).toBe("12.00");
  });
});

describe("resolveRefundAmount (B4)", () => {
  it("refunds the provider paid amount when an order-level discount lowered it", () => {
    expect(resolveRefundAmount("100.00", "90.00")).toEqual({ amount: "90.00", basis: "paid_amount" });
  });

  it("never refunds more than the line total when the paid amount carries a shipping share", () => {
    expect(resolveRefundAmount("100.00", "109.98")).toEqual({ amount: "100.00", basis: "item_total" });
  });

  it("keeps the legacy behaviour when the paid amount is unknown", () => {
    expect(resolveRefundAmount("100.00", null)).toEqual({ amount: "100.00", basis: "legacy_item_total" });
    expect(resolveRefundAmount("100.00", "33.333")).toEqual({ amount: "100.00", basis: "legacy_item_total" });
  });

  it("works in kuruş, not floats", () => {
    // 0.1 + 0.2 tarzı float hataları burada oluşamaz.
    expect(resolveRefundAmount("0.30", "0.29")).toEqual({ amount: "0.29", basis: "paid_amount" });
  });

  it("rejects an invalid line total", () => {
    expect(() => resolveRefundAmount("abc", "1.00")).toThrow();
  });
});
