import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./coupon.repository", () => ({
  findCouponByCode: vi.fn(),
  countCustomerRedemptions: vi.fn(),
  isMemberCustomer: vi.fn(),
}));
vi.mock("./reward-coupon", () => ({
  revokeRewardCouponIfSourceVoid: vi.fn(),
}));

import {
  CouponExpiredError,
  CouponMembersOnlyError,
  CouponMinOrderError,
  CouponNotFoundError,
  CouponUsageLimitError,
  couponDiscountAmount,
  validateAndComputeDiscount,
} from "./coupon.service";
import { countCustomerRedemptions, findCouponByCode, isMemberCustomer } from "./coupon.repository";
import { revokeRewardCouponIfSourceVoid } from "./reward-coupon";

const MEMBER = 42;

const baseCoupon = {
  id: 1,
  code: "GULUM100",
  type: "fixed" as const,
  value: "100.00",
  minOrderAmount: null,
  maxUsesTotal: null,
  maxUsesPerCustomer: 1,
  usedCount: 0,
  startsAt: null,
  endsAt: null,
  isActive: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isMemberCustomer).mockResolvedValue(true);
  vi.mocked(revokeRewardCouponIfSourceVoid).mockResolvedValue(false);
  vi.mocked(countCustomerRedemptions).mockResolvedValue(0);
});

describe("validateAndComputeDiscount", () => {
  it("throws CouponNotFoundError for an unknown code", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue(null);
    await expect(validateAndComputeDiscount("NOPE", MEMBER, 500)).rejects.toThrow(CouponNotFoundError);
  });

  it("throws CouponNotFoundError for an inactive coupon", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, isActive: false } as never);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 500)).rejects.toThrow(CouponNotFoundError);
  });

  it("throws CouponExpiredError when past endsAt", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, endsAt: new Date("2020-01-01") } as never);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 500)).rejects.toThrow(CouponExpiredError);
  });

  it("throws CouponExpiredError before startsAt", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, startsAt: new Date("2099-01-01") } as never);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 500)).rejects.toThrow(CouponExpiredError);
  });

  it("throws CouponMinOrderError when subtotal is below the minimum", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, minOrderAmount: "300.00" } as never);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 200)).rejects.toThrow(CouponMinOrderError);
  });

  it("throws CouponUsageLimitError when maxUsesTotal is reached", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, maxUsesTotal: 5, usedCount: 5 } as never);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 500)).rejects.toThrow(CouponUsageLimitError);
  });

  it("throws CouponUsageLimitError when this customer already used their allotment", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, maxUsesPerCustomer: 1 } as never);
    vi.mocked(countCustomerRedemptions).mockResolvedValue(1);
    await expect(validateAndComputeDiscount("GULUM100", 42, 500)).rejects.toThrow(CouponUsageLimitError);
  });

  it("computes a fixed discount capped at the subtotal", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, type: "fixed", value: "100.00" } as never);
    const result = await validateAndComputeDiscount("GULUM100", MEMBER, 50);
    expect(result.discountAmount).toBe(50); // 100 TL'lik kupon 50 TL'lik sepeti aşamaz
  });

  it("computes a percent discount correctly", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, type: "percent", value: "10" } as never);
    const result = await validateAndComputeDiscount("GULUM100", MEMBER, 500);
    expect(result.discountAmount).toBe(50);
  });

  // Float Math.round(20.70 * 0.05 * 100) = 103 (1.03) veriyordu; tam kuruşta
  // yarım kuruş yukarı: 1.035 → 1.04.
  it("computes the percent discount in integer kuruş, rounding half up", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, type: "percent", value: "5.00" } as never);
    expect((await validateAndComputeDiscount("GULUM100", MEMBER, 20.7)).discountAmount).toBe(1.04);
    expect(couponDiscountAmount({ type: "percent", value: "5.00" }, 20.7)).toBe(1.04);
    expect(couponDiscountAmount({ type: "percent", value: "12.50" }, 0.1 + 0.2)).toBe(0.04); // 0.0375 → 0.04
    expect(couponDiscountAmount({ type: "fixed", value: "20.00" }, 19.99)).toBe(19.99);
  });

  it("allows a valid coupon within limits for a first-time customer", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, maxUsesPerCustomer: 1 } as never);
    vi.mocked(countCustomerRedemptions).mockResolvedValue(0);
    const result = await validateAndComputeDiscount("GULUM100", 42, 500);
    expect(result.discountAmount).toBe(100);
    expect(result.coupon.code).toBe("GULUM100");
  });

  // Owner kuralı + PF-13: misafirler kupon kullanamaz.
  it("rejects guests and anonymous carts with CouponMembersOnlyError", async () => {
    vi.mocked(isMemberCustomer).mockResolvedValue(false);
    vi.mocked(findCouponByCode).mockResolvedValue(baseCoupon as never);
    await expect(validateAndComputeDiscount("GULUM100", undefined, 500)).rejects.toThrow(CouponMembersOnlyError);
    await expect(validateAndComputeDiscount("GULUM100", 99, 500)).rejects.toThrow(CouponMembersOnlyError);
  });

  it("treats someone else's personal coupon as not found", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, customerId: 7 } as never);
    vi.mocked(countCustomerRedemptions).mockResolvedValue(0);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 500)).rejects.toThrow(CouponNotFoundError);
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, customerId: MEMBER } as never);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 500)).resolves.toMatchObject({ discountAmount: 100 });
  });

  it("rejects a reward coupon whose source order was fully cancelled/refunded", async () => {
    vi.mocked(findCouponByCode).mockResolvedValue({ ...baseCoupon, customerId: MEMBER, sourceOrderId: 5 } as never);
    vi.mocked(revokeRewardCouponIfSourceVoid).mockResolvedValue(true);
    await expect(validateAndComputeDiscount("GULUM100", MEMBER, 500)).rejects.toThrow(CouponNotFoundError);
    expect(revokeRewardCouponIfSourceVoid).toHaveBeenCalledWith(1, 5);
  });
});
