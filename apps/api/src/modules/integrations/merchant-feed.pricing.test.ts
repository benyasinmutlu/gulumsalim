import { describe, expect, it } from "vitest";
import { parseMerchantFeed, summarizeFeedWarnings } from "./merchant-feed.parser";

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
