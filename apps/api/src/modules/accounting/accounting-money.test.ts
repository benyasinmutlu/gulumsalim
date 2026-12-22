import { describe, expect, it } from "vitest";
import {
  allocateKurusLargestRemainder,
  floorMoneyToKurus,
  formatKurus,
  normalizeMoney,
  orderItemNetAmount,
  percentOfKurus,
  resolveItemRefundAmount,
  resolveRefundAmount,
  resolveShippingRefundAmount,
  toKurus,
  vendorSaleValue,
} from "./accounting-money";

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

describe("allocateKurusLargestRemainder", () => {
  it("splits exactly, never negative, and gives leftover kuruş to the largest remainders", () => {
    expect(allocateKurusLargestRemainder(1000n, [3333n, 3333n, 3334n])).toEqual([333n, 333n, 334n]);
    expect(allocateKurusLargestRemainder(1n, [5n, 5n, 5n])).toEqual([1n, 0n, 0n]);
    expect(allocateKurusLargestRemainder(2n, [5n, 5n, 5n])).toEqual([1n, 1n, 0n]);
    expect(allocateKurusLargestRemainder(0n, [5n, 0n])).toEqual([0n, 0n]);
    expect(allocateKurusLargestRemainder(7n, [0n, 10n, 0n])).toEqual([0n, 7n, 0n]);
  });

  it("keeps every share within its weight and the sum equal to the total", () => {
    const weights = [1999n, 1n, 4500n, 333n, 1234567n];
    for (const total of [1n, 99n, 1001n, 123456n, weights.reduce((a, b) => a + b, 0n)]) {
      const shares = allocateKurusLargestRemainder(total, weights);
      expect(shares.reduce((a, b) => a + b, 0n)).toBe(total);
      shares.forEach((share, index) => {
        expect(share >= 0n).toBe(true);
        expect(share <= weights[index]!).toBe(true);
      });
    }
  });

  it("rejects impossible inputs", () => {
    expect(() => allocateKurusLargestRemainder(5n, [0n, 0n])).toThrow();
    expect(() => allocateKurusLargestRemainder(-1n, [1n])).toThrow();
  });
});

describe("percentOfKurus", () => {
  it("rounds half a kuruş up in integer arithmetic", () => {
    expect(percentOfKurus(2070n, 5)).toBe(104n); // 1.035 → 1.04
    expect(percentOfKurus(2070n, "5.00")).toBe(104n);
    expect(percentOfKurus(1001n, 33.33)).toBe(334n);
    expect(percentOfKurus(39990n, 10)).toBe(3999n);
    expect(percentOfKurus(0n, 10)).toBe(0n);
  });
});

describe("item net amount, vendor sale value and refund bases", () => {
  it("nets out the vendor campaign and platform discount shares, never below zero", () => {
    expect(orderItemNetAmount("200.00", "20.00", "9.99")).toBe("170.01");
    expect(orderItemNetAmount("200.00", null, null)).toBe("200.00");
    expect(orderItemNetAmount("10.00", "8.00", "5.00")).toBe("0.00");
  });

  it("vendor sale value ignores platform coupons and shipping", () => {
    expect(vendorSaleValue("200.00", "20.00")).toBe("180.00");
    expect(vendorSaleValue("200.00", null)).toBe("200.00");
    expect(vendorSaleValue("10.00", "15.00")).toBe("0.00");
  });

  it("v2: refunds the item's net paid amount even when the provider value is unknown", () => {
    const v2 = { total: "100.00", campaignDiscount: "0.00", platformDiscount: "5.00", paymentBasketVersion: 2 };
    expect(resolveItemRefundAmount({ ...v2, paidAmount: "95.00" })).toEqual({ amount: "95.00", basis: "paid_amount" });
    expect(resolveItemRefundAmount({ ...v2, paidAmount: null })).toEqual({ amount: "95.00", basis: "item_net" });
    expect(resolveItemRefundAmount({ ...v2, platformDiscount: "0.00", paidAmount: "100.00" })).toEqual({ amount: "100.00", basis: "item_total" });
  });

  // Canlı sipariş 44 (v1): kalem 200, iyzico paidPrice 259.90 (kargo payı dahil).
  it("v1: keeps the legacy cap at the line total (shipping share is not refunded per item)", () => {
    expect(resolveItemRefundAmount({ total: "200.00", paidAmount: "259.90", campaignDiscount: "0.00", platformDiscount: "0.00", paymentBasketVersion: 1 }))
      .toEqual({ amount: "200.00", basis: "item_total" });
    expect(resolveItemRefundAmount({ total: "200.00", paidAmount: null, paymentBasketVersion: 1 }))
      .toEqual({ amount: "200.00", basis: "legacy_item_total" });
    expect(resolveRefundAmount("100.00", "120.00", "90.00")).toEqual({ amount: "90.00", basis: "item_net" });
  });

  it("caps the shipping refund at what iyzico charged for the shipping item", () => {
    expect(resolveShippingRefundAmount("59.90", "59.90")).toBe("59.90");
    expect(resolveShippingRefundAmount("59.90", null)).toBe("59.90");
    expect(resolveShippingRefundAmount("59.90", "59.89")).toBe("59.89");
  });
});
