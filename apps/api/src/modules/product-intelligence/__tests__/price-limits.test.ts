import { describe, expect, it } from "vitest";
import { isPriceAboveLimit, MAX_PRICE, normalizePrice } from "../normalize/price";
import { normalizeProductInput } from "../normalize/index";
import { parseMoney } from "../../integrations/merchant-feed.parser";

// bkz. satıcı paneli denetimi I1: fiyat kolonları numeric(10,2). Sığmayan
// değer INSERT'te "numeric field overflow" ile bütün toplu yüklemeyi (ham SQL
// mesajıyla) düşürüyordu; artık normalizasyon katmanında reddedilir.
describe("price column limit (numeric(10,2))", () => {
  it("accepts the largest value the column can hold", () => {
    expect(MAX_PRICE).toBe(99_999_999.99);
    expect(normalizePrice("99.999.999,99").value).toBe("99999999.99");
    expect(normalizePrice("99999999.99").value).toBe("99999999.99");
    expect(isPriceAboveLimit("99.999.999,99")).toBe(false);
  });

  it("rejects values that would overflow the column, including rounding up to 100M", () => {
    for (const raw of ["100.000.000", "100000000", "150.000.000,00 TL", "99999999.999", "1000000000"]) {
      expect(normalizePrice(raw).value, raw).toBeNull();
    }
    expect(isPriceAboveLimit("100.000.000")).toBe(true);
    expect(isPriceAboveLimit("abc")).toBe(false);
    expect(isPriceAboveLimit("")).toBe(false);
  });

  it("keeps the existing Turkish/English parsing unchanged", () => {
    expect(normalizePrice("₺1.234,56")).toMatchObject({ value: "1234.56", source: "rule" });
    expect(normalizePrice("199.90")).toMatchObject({ value: "199.90", source: "input" });
    expect(normalizePrice("1.500").value).toBe("1500.00");
  });

  it("explains an over-limit sale price in Turkish and drops an over-limit old price with a warning", async () => {
    const tooHigh = await normalizeProductInput(
      { name: "İpek Şal", basePrice: "150.000.000", category: "esarp" },
      { resolveCategory: async () => 1 },
    );
    expect(tooHigh.issues).toContainEqual(expect.objectContaining({
      field: "basePrice", level: "error", message: "Fiyat çok yüksek: en fazla 99.999.999,99 TL olabilir",
    }));

    const oldPrice = await normalizeProductInput(
      { name: "İpek Şal", basePrice: "100", compareAtPrice: "200.000.000", category: "esarp" },
      { resolveCategory: async () => 1 },
    );
    expect(oldPrice.basePrice.value).toBe("100.00");
    expect(oldPrice.compareAtPrice.value).toBeNull();
    expect(oldPrice.issues).toContainEqual(expect.objectContaining({ field: "compareAtPrice", level: "warn" }));
    expect(oldPrice.issues.some((issue) => issue.level === "error")).toBe(false);
  });

  it("makes the feed parser reject 100,000,000 (it used to pass and overflow the column)", () => {
    expect(parseMoney("99999999.99", "fiyat")).toBe("99999999.99");
    expect(() => parseMoney("100000000", "fiyat")).toThrow("fiyat geçersiz");
  });
});
