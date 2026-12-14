import { describe, expect, it } from "vitest";
import { bulkProductNameProblem, resolveBulkPricing } from "./vendor-bulk-import.pricing";
import { autoMapHeaders } from "./vendor-bulk-import.service";

// bkz. listeleme denetimi PL-12: "İndirimli Fiyat" sütunu satış fiyatıdır.
describe("resolveBulkPricing", () => {
  it("indirimli < fiyat -> satış = indirimli, üstü çizili = fiyat", () => {
    expect(resolveBulkPricing({ price: "500", salePrice: "400", compareAtPrice: "" })).toEqual({
      basePrice: "400",
      compareAtPrice: "500",
      warnings: [],
    });
  });

  it("parses Turkish money in both columns before comparing", () => {
    const r = resolveBulkPricing({ price: "1.500,00 TL", salePrice: "1.250", compareAtPrice: "" });
    expect(r.basePrice).toBe("1.250");
    expect(r.compareAtPrice).toBe("1.500,00 TL");
  });

  it("no sale price keeps the row as is", () => {
    expect(resolveBulkPricing({ price: "299,90", salePrice: "", compareAtPrice: "349,90" })).toEqual({
      basePrice: "299,90",
      compareAtPrice: "349,90",
      warnings: [],
    });
  });

  it("only a sale price -> it becomes the price", () => {
    expect(resolveBulkPricing({ price: "", salePrice: "199", compareAtPrice: "" }).basePrice).toBe("199");
  });

  it("indirimli >= fiyat is ignored with a warning", () => {
    const r = resolveBulkPricing({ price: "400", salePrice: "450", compareAtPrice: "" });
    expect(r.basePrice).toBe("400");
    expect(r.compareAtPrice).toBe("");
    expect(r.warnings).toHaveLength(1);
  });

  it("warns when an explicit old price is overridden by the price column", () => {
    const r = resolveBulkPricing({ price: "500", salePrice: "400", compareAtPrice: "600" });
    expect(r.compareAtPrice).toBe("500");
    expect(r.warnings).toHaveLength(1);
  });

  it("unreadable sale price is ignored with a warning", () => {
    const r = resolveBulkPricing({ price: "500", salePrice: "yok", compareAtPrice: "" });
    expect(r.basePrice).toBe("500");
    expect(r.warnings).toHaveLength(1);
  });
});

describe("autoMapHeaders (PL-12)", () => {
  it("maps an 'İndirimli Fiyat' column to salePrice, not to the old price", () => {
    const mapping = autoMapHeaders(["Ürün Adı", "Fiyat", "İndirimli Fiyat", "Kategori"]);
    expect(mapping.basePrice).toBe("Fiyat");
    expect(mapping.salePrice).toBe("İndirimli Fiyat");
    expect(mapping.compareAtPrice).toBeUndefined();
  });

  it("matches upper-case Turkish headers and keeps 'Eski Fiyat' as the old price", () => {
    const mapping = autoMapHeaders(["ÜRÜN ADI", "FİYAT", "ESKİ FİYAT", "KATEGORİ"]);
    expect(mapping.name).toBe("ÜRÜN ADI");
    expect(mapping.basePrice).toBe("FİYAT");
    expect(mapping.compareAtPrice).toBe("ESKİ FİYAT");
  });

  it("still maps the downloadable template headers", () => {
    const mapping = autoMapHeaders(["name", "basePrice", "categorySlug", "compareAtPrice", "stockPerSize", "sizes"]);
    expect(mapping).toMatchObject({
      name: "name",
      basePrice: "basePrice",
      categorySlug: "categorySlug",
      compareAtPrice: "compareAtPrice",
      stock: "stockPerSize",
      sizes: "sizes",
    });
  });
});

// bkz. listeleme denetimi PL-15: tekli girişle aynı ad kuralları.
describe("bulkProductNameProblem", () => {
  it("rejects all-caps shouting titles", () => {
    expect(bulkProductNameProblem("SÜPER İNDİRİMLİ ELBİSE")).not.toBeNull();
  });
  it("rejects one-character names", () => {
    expect(bulkProductNameProblem("A")).not.toBeNull();
  });
  it("accepts normal names and short brand abbreviations", () => {
    expect(bulkProductNameProblem("Keten Midi Elbise")).toBeNull();
    expect(bulkProductNameProblem("LCW Şal")).toBeNull();
  });
});
