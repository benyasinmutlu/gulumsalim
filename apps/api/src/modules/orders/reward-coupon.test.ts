import { describe, expect, it } from "vitest";
import { generateRewardCouponCode, isRewardCoupon, REWARD_COUPON_PERCENT, REWARD_COUPON_PREFIX } from "./reward-coupon";
import { rewardCouponEmailBlock } from "./checkout.service";

describe("reward coupon (owner rule: 5% on the next purchase)", () => {
  it("is 5 percent", () => {
    expect(REWARD_COUPON_PERCENT).toBe(5);
  });

  it("generates readable, prefixed codes without ambiguous characters", () => {
    const code = generateRewardCouponCode(Buffer.from([0, 1, 2, 3, 31, 32, 255, 100]));
    expect(code.startsWith(REWARD_COUPON_PREFIX)).toBe(true);
    expect(code).toMatch(/^GS5-[A-HJ-NP-Z2-9]{8}$/);
    const codes = new Set(Array.from({ length: 200 }, () => generateRewardCouponCode()));
    expect(codes.size).toBe(200);
  });

  it("recognises reward coupons by their source order", () => {
    expect(isRewardCoupon({ sourceOrderId: 9 })).toBe(true);
    expect(isRewardCoupon({ sourceOrderId: null })).toBe(false);
  });

  it("puts a usable reward coupon in the confirmation e-mail, and nothing otherwise", () => {
    const html = rewardCouponEmailBlock({ code: "GS5-ABCDEFGH", value: "5.00", usable: true });
    expect(html).toContain("Bir sonraki alışverişine özel %5 kuponun");
    expect(html).toContain("GS5-ABCDEFGH");
    expect(rewardCouponEmailBlock({ code: "GS5-ABCDEFGH", value: "5.00", usable: false })).toBe("");
    expect(rewardCouponEmailBlock(null)).toBe("");
  });
});
