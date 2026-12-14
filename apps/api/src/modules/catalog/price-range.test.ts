import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { effectivePriceRange, meiliPriceFilter } from "./price-range";

// bkz. listeleme denetimi PL-13
describe("effectivePriceRange", () => {
  it("uses basePrice for a product without variants", () => {
    expect(effectivePriceRange(100, [])).toEqual({ minPrice: 100, maxPrice: 100 });
  });

  it("charges priceOverride ?? basePrice per variant, like the cart", () => {
    expect(effectivePriceRange(100, [{ priceOverride: null }, { priceOverride: "150.00" }])).toEqual({ minPrice: 100, maxPrice: 150 });
  });

  it("does not show basePrice when every variant is priced differently", () => {
    expect(effectivePriceRange(100, [{ priceOverride: "150.00" }, { priceOverride: "175.50" }])).toEqual({ minPrice: 150, maxPrice: 175.5 });
  });

  it("ignores unparsable overrides", () => {
    expect(effectivePriceRange(100, [{ priceOverride: "abc" }, { priceOverride: "120" }])).toEqual({ minPrice: 120, maxPrice: 120 });
    expect(effectivePriceRange(100, [{ priceOverride: "abc" }])).toEqual({ minPrice: 100, maxPrice: 100 });
  });
});

describe("meiliPriceFilter", () => {
  it("filters on minPrice and falls back to basePrice for documents indexed before minPrice existed", () => {
    expect(meiliPriceFilter(">=", 50)).toBe("(minPrice >= 50 OR (minPrice NOT EXISTS AND basePrice >= 50))");
    expect(meiliPriceFilter("<=", 200)).toBe("(minPrice <= 200 OR (minPrice NOT EXISTS AND basePrice <= 200))");
  });
});

describe("searchProducts price sort/filter", () => {
  it("sorts and filters on minPrice and returns the range", async () => {
    vi.resetModules();
    const search = vi.fn().mockResolvedValue({
      hits: [
        {
          id: 1,
          name: "Elbise",
          slug: "elbise",
          basePrice: 100,
          minPrice: 150,
          maxPrice: 175,
          compareAtPrice: null,
          createdAt: 0,
          vendorName: "M",
          vendorSlug: "m",
          categorySlug: "giyim",
          primaryImageUrl: null,
          avgRating: 0,
          reviewCount: 0,
          isSecondHand: false,
          vendorIsIndividual: false,
          colors: [],
        },
        {
          // reindex öncesi eski doküman
          id: 2,
          name: "Şal",
          slug: "sal",
          basePrice: 80,
          compareAtPrice: null,
          createdAt: 0,
          vendorName: "M",
          vendorSlug: "m",
          categorySlug: "aksesuar",
          primaryImageUrl: null,
          avgRating: 0,
          reviewCount: 0,
          isSecondHand: false,
          vendorIsIndividual: false,
          colors: [],
        },
      ],
      estimatedTotalHits: 2,
    });
    vi.doMock("../../lib/meilisearch", () => ({
      PRODUCTS_INDEX: "products",
      meiliClient: { index: () => ({ search }) },
    }));
    const { searchProducts } = await import("./catalog.search");
    const result = await searchProducts({ sort: "price-asc", minPrice: 120, page: 0, limit: 24 });

    const options = search.mock.calls[0]?.[1];
    expect(options?.sort).toEqual(["minPrice:asc", "id:desc"]);
    expect(options?.filter).toContain("(minPrice >= 120 OR (minPrice NOT EXISTS AND basePrice >= 120))");
    expect(result.items[0]).toMatchObject({ basePrice: "100.00", minPrice: "150.00", maxPrice: "175.00" });
    expect(result.items[1]).toMatchObject({ basePrice: "80.00", minPrice: "80.00", maxPrice: "80.00" });
    vi.doUnmock("../../lib/meilisearch");
  });
});

describe("minPriceExpr / maxPriceExpr", () => {
  it("correlates the variant subquery with the outer product row", async () => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const { minPriceExpr, maxPriceExpr } = await import("./catalog.repository");
    const min = new PgDialect().sqlToQuery(minPriceExpr).sql;
    const max = new PgDialect().sqlToQuery(maxPriceExpr).sql;
    expect(min).toBe(
      `COALESCE((SELECT MIN(COALESCE("product_variants"."price_override", "products"."base_price")) FROM "product_variants" WHERE "product_variants"."product_id" = "products"."id"), "products"."base_price")`,
    );
    expect(max.startsWith("COALESCE((SELECT MAX(")).toBe(true);
    expect(max).toContain(`= "products"."id"`);
    // catalog.repository'nin dinamik importu tam pakette yük altında 5 sn'yi aşabiliyor.
  }, 30_000);
});

// Web tarafı (apps/web/src/lib/price-display.ts) aynı kuralı kartta uygular;
// web paketinde test koşucusu olmadığı için burada doğrulanır. Yol çalışma
// anında çözülür ki api tsc'si (rootDir: src) web dosyasını programa almasın.
interface WebPriceDisplayModule {
  priceDisplay(item: { basePrice: string; compareAtPrice: string | null; minPrice?: string | null; maxPrice?: string | null }): {
    min: number;
    max: number;
    isRange: boolean;
    oldPrice: number | null;
    discountPercent: number | null;
  };
  formatPriceLabel(display: { min: number; max: number; isRange: boolean }): string;
  discountBadgeText(display: ReturnType<WebPriceDisplayModule["priceDisplay"]>, word?: string): string | null;
  variantPriceRange(basePrice: string, variants: { priceOverride: string | null }[]): { minPrice: string; maxPrice: string };
  percentDativeSuffix(percent: number): string;
}
const WEB_PRICE_DISPLAY = fileURLToPath(new URL("../../../../web/src/lib/price-display.ts", import.meta.url));
async function loadWebPriceDisplay(): Promise<WebPriceDisplayModule> {
  return (await import(/* @vite-ignore */ WEB_PRICE_DISPLAY)) as WebPriceDisplayModule;
}
describe("web price display", () => {
  it("shows a range, hides the strike-through and says 'varan' when variant prices differ", async () => {
    const web = await loadWebPriceDisplay();
    const ranged = web.priceDisplay({ basePrice: "100.00", compareAtPrice: "150.00", minPrice: "100.00", maxPrice: "150.00" });
    expect(ranged).toEqual({ min: 100, max: 150, isRange: true, oldPrice: null, discountPercent: 33 });
    expect(web.formatPriceLabel(ranged)).toBe("100,00 – 150,00 ₺");
    expect(web.discountBadgeText(ranged)).toBe("%33'e varan İndirim");
  });

  it("drops a fake discount when every variant costs the old price", async () => {
    const web = await loadWebPriceDisplay();
    const display = web.priceDisplay({ basePrice: "100.00", compareAtPrice: "150.00", minPrice: "150.00", maxPrice: "150.00" });
    expect(display).toMatchObject({ min: 150, isRange: false, oldPrice: null, discountPercent: null });
    expect(web.formatPriceLabel(display)).toBe("150,00 ₺");
    expect(web.discountBadgeText(display)).toBeNull();
  });

  it("falls back to basePrice for rows without the range", async () => {
    const web = await loadWebPriceDisplay();
    const display = web.priceDisplay({ basePrice: "80.00", compareAtPrice: "100.00" });
    expect(display).toEqual({ min: 80, max: 80, isRange: false, oldPrice: 100, discountPercent: 20 });
    expect(web.discountBadgeText(display)).toBe("%20 İndirim");
  });

  it("computes the PDP range from variants like the cart", async () => {
    const web = await loadWebPriceDisplay();
    expect(web.variantPriceRange("100.00", [])).toEqual({ minPrice: "100.00", maxPrice: "100.00" });
    expect(web.variantPriceRange("100.00", [{ priceOverride: null }, { priceOverride: "149.90" }])).toEqual({ minPrice: "100.00", maxPrice: "149.90" });
  });

  it("uses the Turkish dative suffix of the spoken number", async () => {
    const { percentDativeSuffix } = await loadWebPriceDisplay();
    const cases: [number, string][] = [
      [1, "'e"], [2, "'ye"], [3, "'e"], [6, "'ya"], [9, "'a"], [10, "'a"], [20, "'ye"], [30, "'a"],
      [40, "'a"], [50, "'ye"], [60, "'a"], [70, "'e"], [80, "'e"], [90, "'a"], [33, "'e"], [45, "'e"], [100, "'e"],
    ];
    for (const [n, suffix] of cases) expect(`${n}${percentDativeSuffix(n)}`).toBe(`${n}${suffix}`);
  });
});
