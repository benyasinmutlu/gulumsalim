import { describe, expect, it } from "vitest";
import { parseMerchantFeed, parseMoney, summarizeFeedWarnings } from "./merchant-feed.parser";
import { feedPriceChangePercent, isSuspiciousFeedPriceChange } from "./merchant-feed.pricing";
import { normalizePrice } from "../product-intelligence/normalize/price";

const csvFeed = (rows: string) => Buffer.from(`id,name,price,compare_at_price,stock\n${rows}`);
const mapping = { externalId: "id", name: "name", price: "price", compareAtPrice: "compare_at_price", stock: "stock" };

// bkz. listeleme denetimi PL-15: feed de tekli/toplu girişle aynı 5x tavanı uygular.
describe("merchant feed discount cap", () => {
  it("drops an old price above 5x the sale price and records a warning", async () => {
    const parsed = await parseMerchantFeed(csvFeed("X1,Şal,10,199,3\nX2,Etek,100,150,2"), "csv", mapping);
    expect(parsed.items[0]?.compareAtPrice).toBeUndefined();
    expect(parsed.items[1]?.compareAtPrice).toBe("150.00");
    expect(parsed.warnings.total).toBe(1);
    expect(summarizeFeedWarnings(parsed.warnings)).toContain("X1");
  });

  it("has no warning summary when nothing was corrected", async () => {
    const parsed = await parseMerchantFeed(csvFeed("X1,Şal,100,120,3"), "csv", mapping);
    expect(summarizeFeedWarnings(parsed.warnings)).toBeUndefined();
  });

  it("truncates feed names to the 200 character manual limit", async () => {
    const parsed = await parseMerchantFeed(csvFeed(`X1,${"a".repeat(260)},100,,3`), "csv", mapping);
    expect(parsed.items[0]?.name).toHaveLength(200);
  });
});

// bkz. listeleme denetimi PL-14: feed ve toplu yükleme aynı para ayrıştırıcısını kullanır.
describe("feed parseMoney (shared normalizePrice)", () => {
  it.each([
    ["1.500", "1500.00"],
    ["1.500,00 TRY", "1500.00"],
    ["1.234,56 TL", "1234.56"],
    ["1234.56 TRY", "1234.56"],
    ["99,90", "99.90"],
    ["149.9000", "149.90"],
    ["149,9000", "149.90"],
    ["1,234.56", "1234.56"],
    ["₺2.499", "2499.00"],
  ])("%s -> %s", (raw, expected) => {
    expect(parseMoney(raw, "fiyat")).toBe(expected);
  });

  it("agrees with the bulk importer's normalizePrice", () => {
    for (const raw of ["1.500", "1.234,56", "99.90", "149.9000", "12,5"]) {
      expect(parseMoney(raw, "fiyat")).toBe(normalizePrice(raw).value);
    }
  });

  it("rejects empty, zero and absurd prices", () => {
    expect(() => parseMoney("", "fiyat")).toThrow("boş veya geçersiz");
    expect(() => parseMoney("0", "fiyat")).toThrow("geçersiz");
    expect(() => parseMoney("abc", "fiyat")).toThrow("boş veya geçersiz");
    expect(() => parseMoney("200000000", "fiyat")).toThrow("geçersiz");
  });
});

describe("isSuspiciousFeedPriceChange", () => {
  it("holds changes above 50% in either direction", () => {
    expect(isSuspiciousFeedPriceChange(1500, 1.5)).toBe(true);
    expect(isSuspiciousFeedPriceChange(100, 151)).toBe(true);
    expect(isSuspiciousFeedPriceChange(100, 49)).toBe(true);
  });
  it("lets ordinary repricing through", () => {
    expect(isSuspiciousFeedPriceChange(100, 150)).toBe(false);
    expect(isSuspiciousFeedPriceChange(100, 50)).toBe(false);
    expect(isSuspiciousFeedPriceChange(300, 250)).toBe(false);
  });
  it("never holds when there is no usable current price", () => {
    expect(isSuspiciousFeedPriceChange(0, 100)).toBe(false);
    expect(isSuspiciousFeedPriceChange(Number.NaN, 100)).toBe(false);
  });
  it("reports the signed percentage", () => {
    expect(feedPriceChangePercent(1500, 1.5)).toBe(-100);
    expect(feedPriceChangePercent(100, 180)).toBe(80);
  });
});
