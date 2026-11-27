import { describe, expect, it } from "vitest";
import { compareAtPriceProblem, discountPercent, hasRealDiscount, MAX_DISCOUNT_MULTIPLE } from "../normalize/discount";
import { updateProductSchema } from "../../vendors/vendor-products.schemas";

// bkz. listeleme denetimi PL-5/PL-15: tek indirim kuralı (tekli/toplu/feed).
describe("compareAtPriceProblem", () => {
  it("no old price is always valid", () => {
    expect(compareAtPriceProblem(100, undefined)).toBeNull();
    expect(compareAtPriceProblem(100, null)).toBeNull();
  });
  it("old price must be higher than the sale price", () => {
    expect(compareAtPriceProblem(100, 100)).toBe("not_higher");
    expect(compareAtPriceProblem(100, 80)).toBe("not_higher");
    expect(compareAtPriceProblem(100, 150)).toBeNull();
  });
  it("caps the old price at the shared 5x multiple", () => {
    expect(MAX_DISCOUNT_MULTIPLE).toBe(5);
    expect(compareAtPriceProblem(10, 50)).toBeNull();
    expect(compareAtPriceProblem(10, 50.01)).toBe("too_high");
    expect(compareAtPriceProblem(10, 199)).toBe("too_high");
  });
});

describe("hasRealDiscount / discountPercent", () => {
  it("an old price below the current price is not a discount (feed sale ended)", () => {
    expect(hasRealDiscount(200, 150)).toBe(false);
    expect(discountPercent(200, 150)).toBe(0);
  });
  it("computes the real percentage", () => {
    expect(hasRealDiscount(100, 150)).toBe(true);
    expect(discountPercent(100, 150)).toBe(33);
    expect(discountPercent(100, null)).toBe(0);
  });
});

describe("updateProductSchema compareAtPrice", () => {
  it("accepts null to clear the old price", () => {
    expect(updateProductSchema.parse({ compareAtPrice: null }).compareAtPrice).toBeNull();
  });
  it("still omits it when not sent and rejects non-positive values", () => {
    expect(updateProductSchema.parse({}).compareAtPrice).toBeUndefined();
    expect(() => updateProductSchema.parse({ compareAtPrice: 0 })).toThrow();
  });
});
