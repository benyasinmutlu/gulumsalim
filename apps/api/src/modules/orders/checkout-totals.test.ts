import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../content/content.repository", () => ({
  getPublicSettings: vi.fn(async () => ({ shipping_cost: "49.90", free_shipping_limit: "500" })),
}));
vi.mock("./campaign.repository", () => ({ listActiveCampaigns: vi.fn() }));
vi.mock("./coupon.service", async (importActual) => ({
  ...(await importActual<typeof import("./coupon.service")>()),
  validateAndComputeDiscount: vi.fn(),
}));

import { getPublicSettings } from "../content/content.repository";
import { listActiveCampaigns } from "./campaign.repository";
import { CouponMinOrderError, validateAndComputeDiscount } from "./coupon.service";
import { resolveCheckoutTotals } from "./checkout-totals";

const productMap = new Map([
  [1, { vendorId: 7, categoryId: 3, freeShipping: false, storeName: "Test Mağaza" }],
]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listActiveCampaigns).mockResolvedValue([]);
});

describe("resolveCheckoutTotals", () => {
  it("uses the campaign in the same quote sent to checkout", async () => {
    vi.mocked(listActiveCampaigns).mockResolvedValue([
      { id: 11, type: "percent", scope: "all", scopeId: null, value: 10, minOrderAmount: null, startsAt: null, endsAt: null, isActive: true },
    ]);

    const totals = await resolveCheckoutTotals([{ productId: 1, lineTotal: "399.90" }], productMap, undefined, 5);

    expect(totals).toMatchObject({
      subtotal: 399.9,
      shippingFee: 49.9,
      discountAmount: 39.99,
      total: 409.81,
      campaignId: 11,
      couponCode: null,
    });
  });

  it("picks the better coupon and keeps the campaign out of the applied quote", async () => {
    vi.mocked(listActiveCampaigns).mockResolvedValue([
      { id: 11, type: "percent", scope: "all", scopeId: null, value: 10, minOrderAmount: null, startsAt: null, endsAt: null, isActive: true },
    ]);
    vi.mocked(validateAndComputeDiscount).mockResolvedValue({
      coupon: { id: 22, code: "DAHAİYİ" },
      discountAmount: 50,
    } as never);

    const totals = await resolveCheckoutTotals([{ productId: 1, lineTotal: "399.90" }], productMap, "dahaiyi", 5);

    expect(totals).toMatchObject({ discountAmount: 50, couponId: 22, couponCode: "DAHAİYİ", campaignId: null, total: 399.8 });
  });

  it("applies a free-shipping campaign to its matching vendor", async () => {
    vi.mocked(listActiveCampaigns).mockResolvedValue([
      { id: 33, type: "free_shipping", scope: "vendor", scopeId: 7, value: 0, minOrderAmount: null, startsAt: null, endsAt: null, isActive: true },
    ]);

    const totals = await resolveCheckoutTotals([{ productId: 1, lineTotal: "100.00" }], productMap, undefined, undefined);

    expect(totals.shippingFee).toBe(0);
    expect(totals.shippingBreakdown).toEqual([{ storeName: "Test Mağaza", fee: "0.00", free: true }]);
    expect(totals.total).toBe(100);
  });

  // Ödeme sepeti v2'nin girdileri: platform indirim payı (tam kuruş, toplamı
  // indirime eşit) ve satıcı başına kargo ücreti; tek fiyat motorundan gelir.
  it("splits a coupon over every line in whole kuruş and exposes per-vendor shipping", async () => {
    const twoVendors = new Map([
      [1, { vendorId: 7, categoryId: 3, freeShipping: false, storeName: "A" }],
      [2, { vendorId: 8, categoryId: 3, freeShipping: false, storeName: "B" }],
    ]);
    vi.mocked(validateAndComputeDiscount).mockResolvedValue({ coupon: { id: 22, code: "IND" }, discountAmount: 10 } as never);

    const totals = await resolveCheckoutTotals(
      [{ productId: 1, lineTotal: "33.33" }, { productId: 2, lineTotal: "66.67" }],
      twoVendors,
      "ind",
      5,
    );

    expect(totals.platformFundedItemDiscounts).toEqual([3.33, 6.67]);
    expect(totals.vendorFundedItemDiscounts).toEqual([0, 0]);
    expect(totals.vendorShipping).toEqual([
      { vendorId: 7, storeName: "A", fee: 49.9 },
      { vendorId: 8, storeName: "B", fee: 49.9 },
    ]);
    expect(totals.total).toBe(189.8); // 100 - 10 + 2 x 49.90
  });

  it("keeps a platform-funded campaign's share off the vendor and on the platform", async () => {
    vi.mocked(listActiveCampaigns).mockResolvedValue([
      { id: 12, type: "percent", scope: "all", scopeId: null, value: 10, minOrderAmount: null, startsAt: null, endsAt: null, isActive: true, fundedBy: "platform" },
    ]);
    const totals = await resolveCheckoutTotals([{ productId: 1, lineTotal: "100.00" }], productMap, undefined, 5);
    expect(totals).toMatchObject({ campaignId: 12, discountAmount: 10, vendorFundedItemDiscounts: [0], platformFundedItemDiscounts: [10] });
  });

  it("prefers the vendor-funded campaign over an equal coupon", async () => {
    vi.mocked(listActiveCampaigns).mockResolvedValue([
      { id: 11, type: "percent", scope: "all", scopeId: null, value: 10, minOrderAmount: null, startsAt: null, endsAt: null, isActive: true, fundedBy: "vendor" },
    ]);
    vi.mocked(validateAndComputeDiscount).mockResolvedValue({ coupon: { id: 22, code: "ON" }, discountAmount: 10 } as never);
    const totals = await resolveCheckoutTotals([{ productId: 1, lineTotal: "100.00" }], productMap, "on", 5);
    expect(totals).toMatchObject({ campaignId: 11, couponId: null, discountAmount: 10, vendorFundedItemDiscounts: [10], platformFundedItemDiscounts: [0] });
  });

  it("treats a free-shipping limit of 0 as 'no threshold'", async () => {
    vi.mocked(getPublicSettings).mockResolvedValueOnce({ shipping_cost: "59.90", free_shipping_limit: "0" });
    const totals = await resolveCheckoutTotals([{ productId: 1, lineTotal: "5000.00" }], productMap, undefined, 5);
    expect(totals.shippingFee).toBe(59.9);
    expect(totals.total).toBe(5059.9);
  });

  // bkz. satın alma denetimi PF-18: alt küme fiyatlanırken uymayan kupon
  // hata vermez, yalnız uygulanmaz; tam sepette hata davranışı aynı kalır.
  it("skips an invalid coupon only when asked (subset view)", async () => {
    vi.mocked(validateAndComputeDiscount).mockRejectedValue(new CouponMinOrderError(500));

    const subset = await resolveCheckoutTotals([{ productId: 1, lineTotal: "100.00" }], productMap, "MIN500", 5, { ignoreInvalidCoupon: true });
    expect(subset).toMatchObject({ discountAmount: 0, couponCode: null, couponIgnored: true, total: 149.9 });

    await expect(resolveCheckoutTotals([{ productId: 1, lineTotal: "100.00" }], productMap, "MIN500", 5)).rejects.toBeInstanceOf(CouponMinOrderError);
  });
});
