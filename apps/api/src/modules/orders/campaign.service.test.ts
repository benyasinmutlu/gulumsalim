import { describe, expect, it } from "vitest";
import { allocateCampaignDiscount, computeCampaigns, pickBestDiscount, type Campaign, type CartItemForCampaign } from "./campaign.service";

const item = (overrides: Partial<CartItemForCampaign> = {}): CartItemForCampaign => ({
  productId: 1,
  vendorId: 10,
  categoryId: 100,
  lineTotal: 200,
  ...overrides,
});

const campaign = (overrides: Partial<Campaign> = {}): Campaign => ({
  id: 1,
  type: "percent",
  scope: "all",
  scopeId: null,
  value: 20,
  minOrderAmount: null,
  startsAt: null,
  endsAt: null,
  isActive: true,
  ...overrides,
});

describe("computeCampaigns", () => {
  it("applies a percent campaign only to matching items", () => {
    const result = computeCampaigns(
      [campaign({ scope: "category", scopeId: 100, value: 25 })],
      [item({ categoryId: 100, lineTotal: 200 }), item({ categoryId: 200, lineTotal: 400 })],
    );
    expect(result.discountAmount).toBe(50);
    expect(result.appliedCampaignId).toBe(1);
  });

  it("chooses the greatest monetary discount rather than the greatest percentage", () => {
    const result = computeCampaigns(
      [
        campaign({ id: 1, scope: "product", scopeId: 1, value: 50 }),
        campaign({ id: 2, scope: "all", value: 20 }),
      ],
      [item({ productId: 1, lineTotal: 10 }), item({ productId: 2, lineTotal: 100 })],
    );
    expect(result).toMatchObject({ discountAmount: 22, appliedCampaignId: 2 });
  });

  it("honors date, active and minimum-order boundaries", () => {
    const now = new Date("2026-08-17T12:00:00Z");
    expect(computeCampaigns([campaign({ startsAt: now, endsAt: now })], [item()], now).discountAmount).toBe(40);
    expect(computeCampaigns([campaign({ minOrderAmount: 201 })], [item()], now).discountAmount).toBe(0);
    expect(computeCampaigns([campaign({ isActive: false })], [item()], now).discountAmount).toBe(0);
  });

  it("rounds currency to two decimals", () => {
    expect(computeCampaigns([campaign({ value: 33.33 })], [item({ lineTotal: 10.01 })]).discountAmount).toBe(3.34);
  });

  it("collects unique free-shipping vendors while retaining the best discount", () => {
    const result = computeCampaigns(
      [campaign({ value: 10 }), campaign({ id: 2, type: "free_shipping", scope: "all", value: 0 })],
      [item({ vendorId: 10 }), item({ vendorId: 20 })],
    );
    expect(result.discountAmount).toBe(40);
    expect(new Set(result.freeShippingVendorIds)).toEqual(new Set([10, 20]));
  });
});

describe("pickBestDiscount", () => {
  it("does not stack coupon and campaign discounts", () => {
    expect(pickBestDiscount({ discount: 50, id: 7, code: "IND50" }, { discount: 30, id: 2 })).toEqual({
      discountAmount: 50,
      couponId: 7,
      couponCode: "IND50",
      campaignId: null,
    });
    expect(pickBestDiscount({ discount: 20, id: 7, code: "IND20" }, { discount: 45, id: 3 })).toEqual({
      discountAmount: 45,
      couponId: null,
      couponCode: null,
      campaignId: 3,
    });
  });

  it("prefers the explicitly entered coupon on a tie", () => {
    expect(pickBestDiscount({ discount: 40, id: 7, code: "X" }, { discount: 40, id: 3 }).couponId).toBe(7);
  });
});

describe("audit fixes", () => {
  // Mağaza kampanyasının alt limiti yalnız o mağazanın ürünleriyle dolar.
  it("checks a vendor-scoped campaign's minimum against that vendor's lines only", () => {
    const cart = [item({ productId: 1, vendorId: 10, lineTotal: 150 }), item({ productId: 2, vendorId: 20, lineTotal: 400 })];
    const vendorCampaign = campaign({ scope: "vendor", scopeId: 10, value: 10, minOrderAmount: 200 });
    expect(computeCampaigns([vendorCampaign], cart).discountAmount).toBe(0);
    expect(computeCampaigns([vendorCampaign], [item({ vendorId: 10, lineTotal: 250 }), item({ productId: 2, vendorId: 20, lineTotal: 400 })]).discountAmount).toBe(25);
    // Kapsamı "all" olan kampanyada limit hâlâ tüm sepettir.
    expect(computeCampaigns([campaign({ value: 10, minOrderAmount: 500 })], cart).discountAmount).toBe(55);
  });

  it("prefers the vendor-funded campaign when it equals the coupon", () => {
    expect(pickBestDiscount({ discount: 40, id: 7, code: "X" }, { discount: 40, id: 3, fundedBy: "vendor" })).toEqual({
      discountAmount: 40, couponId: null, couponCode: null, campaignId: 3,
    });
    // Platform kampanyasıyla eşitlikte girilen kupon kalır; kupon büyükse kupon.
    expect(pickBestDiscount({ discount: 40, id: 7, code: "X" }, { discount: 40, id: 3, fundedBy: "platform" }).couponId).toBe(7);
    expect(pickBestDiscount({ discount: 40.01, id: 7, code: "X" }, { discount: 40, id: 3, fundedBy: "vendor" }).couponId).toBe(7);
  });

  it("allocates the campaign discount in whole kuruş summing exactly, never negative", () => {
    const outcome = computeCampaigns(
      [campaign({ value: 10 })],
      [item({ productId: 1, lineTotal: 0.05 }), item({ productId: 2, lineTotal: 0.05 }), item({ productId: 3, lineTotal: 0.05 })],
    );
    expect(outcome.discountAmount).toBe(0.02);
    expect(outcome.itemDiscounts.every((share) => share >= 0)).toBe(true);
    expect(Math.round(outcome.itemDiscounts.reduce((a, b) => a + b, 0) * 100)).toBe(2);
    expect(allocateCampaignDiscount([0.05, 0.05, 0.05], [true, true, true], 10, 0.01)).toEqual([0.01, 0, 0]);
    expect(allocateCampaignDiscount([33.33, 100, 66.67], [true, false, true], 10, 10)).toEqual([3.33, 0, 6.67]);
  });
});
