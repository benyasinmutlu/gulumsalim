import { describe, expect, it } from "vitest";
import { hasVariantIdentity, MIN_VARIANT_PRICE_RATIO, variantIdentityKey, variantPriceProblem } from "./vendor-products.rules";

// bkz. listeleme denetimi PL-1: seçenek fiyatı TAM birim fiyattır.
describe("variantPriceProblem", () => {
  it("allows an omitted price (product price applies)", () => {
    expect(variantPriceProblem(undefined, 520, null)).toBeNull();
    expect(variantPriceProblem(null, 520, null)).toBeNull();
  });
  it("rejects a price below half of the product price", () => {
    expect(MIN_VARIANT_PRICE_RATIO).toBe(0.5);
    expect(variantPriceProblem(20, 520, null)).toContain("520,00 ₺");
    expect(variantPriceProblem(259.99, 520, null)).not.toBeNull();
    expect(variantPriceProblem(260, 520, null)).toBeNull();
  });
  it("rejects a price above a real struck-through old price", () => {
    expect(variantPriceProblem(160, 100, 150)).toContain("150,00 ₺");
    expect(variantPriceProblem(150, 100, 150)).toBeNull();
  });
  it("ignores a stale old price that is not above the product price", () => {
    expect(variantPriceProblem(210, 200, 150)).toBeNull();
  });
});

// bkz. listeleme denetimi PL-11
describe("variant identity", () => {
  it("is case and whitespace insensitive", () => {
    expect(variantIdentityKey(" M ", "Kırmızı")).toBe(variantIdentityKey("m", "KIRMIZI".toLocaleLowerCase("tr-TR")));
    expect(variantIdentityKey("M", null)).toBe(variantIdentityKey("M", ""));
    expect(variantIdentityKey("M", null)).not.toBe(variantIdentityKey(null, "M"));
  });
  it("requires a size or a colour", () => {
    expect(hasVariantIdentity("M", undefined)).toBe(true);
    expect(hasVariantIdentity(undefined, "Siyah")).toBe(true);
    expect(hasVariantIdentity("  ", "")).toBe(false);
  });
});
