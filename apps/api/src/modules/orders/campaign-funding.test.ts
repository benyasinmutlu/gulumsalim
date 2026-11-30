import { describe, expect, it } from "vitest";
import { allocateCampaignDiscount, computeCampaigns, type Campaign } from "./campaign.service";
import { earningGrossBase, calculateEarning } from "../vendors/vendor-orders.service";

const base: Omit<Campaign, "id" | "scope" | "scopeId" | "value"> = {
  type: "percent",
  minOrderAmount: null,
  startsAt: null,
  endsAt: null,
  isActive: true,
};

describe("campaign discount allocation (vendor-funded campaigns)", () => {
  it("spreads the winning campaign over eligible items only and sums exactly to the order discount", () => {
    const outcome = computeCampaigns(
      [{ ...base, id: 7, scope: "vendor", scopeId: 2, value: 10, fundedBy: "vendor" }],
      [
        { productId: 1, vendorId: 2, categoryId: 1, lineTotal: 33.33 },
        { productId: 2, vendorId: 3, categoryId: 1, lineTotal: 100 },
        { productId: 3, vendorId: 2, categoryId: 1, lineTotal: 66.67 },
      ],
    );
    expect(outcome.appliedCampaignId).toBe(7);
    expect(outcome.appliedCampaignFundedBy).toBe("vendor");
    expect(outcome.discountAmount).toBe(10);
    expect(outcome.itemDiscounts[1]).toBe(0);
    expect(Math.round((outcome.itemDiscounts[0]! + outcome.itemDiscounts[2]!) * 100)).toBe(1000);
  });

  it("puts the rounding remainder on the last eligible item", () => {
    expect(allocateCampaignDiscount([0.05, 0.05, 0.05], [true, true, true], 10, 0.02)).toEqual([0.01, 0.01, 0]);
    expect(allocateCampaignDiscount([10, 20], [false, false], 10, 0)).toEqual([0, 0]);
  });

  it("reports platform funding so earnings are not reduced", () => {
    const outcome = computeCampaigns(
      [{ ...base, id: 8, scope: "all", scopeId: null, value: 5, fundedBy: "platform" }],
      [{ productId: 1, vendorId: 2, categoryId: 1, lineTotal: 200 }],
    );
    expect(outcome.appliedCampaignFundedBy).toBe("platform");
    expect(outcome.itemDiscounts).toEqual([10]);
  });
});

describe("earning gross base", () => {
  it("subtracts the vendor-funded campaign share, never below zero", () => {
    expect(earningGrossBase("200.00", "20.00")).toBe("180.00");
    expect(earningGrossBase("200.00", "0.00")).toBe("200.00");
    expect(earningGrossBase("200.00", null)).toBe("200.00");
    expect(earningGrossBase("10.00", "15.00")).toBe("0.00");
  });

  it("commission applies to the discounted gross", () => {
    expect(calculateEarning(earningGrossBase("200.00", "20.00"), 30)).toEqual({ grossAmount: "180.00", commissionAmount: "54.00", netAmount: "126.00" });
  });
});
