import { describe, expect, it } from "vitest";
import {
  hasVariantIdentity,
  isProductSlugUniqueViolation,
  MIN_VARIANT_PRICE_RATIO,
  pgErrorInfo,
  pickAvailableProductSlug,
  productSlugBase,
  variantIdentityKey,
  variantPriceProblem,
} from "./vendor-products.rules";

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

// bkz. listeleme denetimi PL-10
describe("product slug suffixing", () => {
  it("derives the base from the suggestion or the name", () => {
    expect(productSlugBase("Zara Siyah Elbise", "x")).toBe("zara-siyah-elbise");
    expect(productSlugBase("", "Çiçekli Yazlık Elbise")).toBe("cicekli-yazlik-elbise");
    expect(productSlugBase(undefined, "★★★")).toBe("urun");
    expect(productSlugBase("a".repeat(300), "x").length).toBeLessThanOrEqual(120);
  });

  it("keeps a free slug and suffixes a taken one", async () => {
    expect(await pickAvailableProductSlug("zara-siyah-elbise", async () => false)).toBe("zara-siyah-elbise");
    const taken = new Set(["zara-siyah-elbise"]);
    const picked = await pickAvailableProductSlug("zara-siyah-elbise", async (s) => taken.has(s));
    expect(picked).toMatch(/^zara-siyah-elbise-[0-9a-f]{6}$/);
    expect(await pickAvailableProductSlug("x", async () => true, 2)).toBeNull();
  });

  it("detects slug unique violations through the DrizzleQueryError cause chain", () => {
    const pgError = { code: "23505", constraint: "products_slug_unique" };
    expect(isProductSlugUniqueViolation({ message: "Failed query", cause: pgError })).toBe(true);
    expect(isProductSlugUniqueViolation(pgError)).toBe(true);
    expect(isProductSlugUniqueViolation({ cause: { code: "23505", constraint: "product_variants_sku_unique" } })).toBe(false);
    expect(isProductSlugUniqueViolation({ cause: { code: "23503" } })).toBe(false);
    expect(pgErrorInfo({ cause: { cause: { code: "23503" } } }).code).toBe("23503");
    expect(pgErrorInfo(new Error("x")).code).toBeUndefined();
  });
});
