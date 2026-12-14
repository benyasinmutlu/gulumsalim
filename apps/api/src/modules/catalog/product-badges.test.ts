import { describe, expect, it } from "vitest";
import { badgeRulesSchema, chooseBadge } from "./product-badges";

const now = Date.parse("2026-12-14T12:00:00Z");
const product = {
  id: 1, firstPublished: "2026-12-12T12:00:00Z", secondHand: false,
  stock: 10, rank: null, sales: null, variants: [],
};
const rules = badgeRulesSchema.parse({});
describe("product badges", () => {
  it("uses first publication, never creation or the most recent edit", () => {
    expect(chooseBadge(product, rules, now)).toEqual({ kind: "new" });
    expect(chooseBadge({ ...product, firstPublished: "2026-10-01T00:00:00Z" }, rules, now)).toBeNull();
    expect(chooseBadge({ ...product, firstPublished: null }, rules, now)).toBeNull();
  });
  it("uses configured priority and withholds ranks below the sales threshold", () => {
    const priority = badgeRulesSchema.parse({ priority: ["bestseller", "new", "low_stock"] });
    expect(chooseBadge({ ...product, sales: 8, rank: 2 }, priority, now)).toEqual({ kind: "bestseller", rank: 2 });
    expect(chooseBadge({ ...product, sales: 4, rank: 1 }, priority, now)).toEqual({ kind: "new" });
  });
  it("defaults to stock, sales, then new and skips hidden or expired badges", () => {
    const popular = { ...product, stock: 2, sales: 8, rank: 1 };
    expect(chooseBadge(popular, rules, now)).toEqual({ kind: "low_stock" });
    const hidden = badgeRulesSchema.parse({ hidden: ["low_stock"] });
    expect(chooseBadge(popular, hidden, now)).toEqual({ kind: "bestseller", rank: 1 });
    const restrictive = badgeRulesSchema.parse({ stockBelow: 2, hidden: ["bestseller"], newDays: 1 });
    expect(chooseBadge(popular, restrictive, now)).toBeNull();
  });
  it("uses selected variant stock and excludes sold-out and second-hand lines", () => {
    const old = { ...product, firstPublished: null };
    expect(chooseBadge(old, rules, now, 1)).toEqual({ kind: "low_stock" });
    expect(chooseBadge(old, rules, now, 0)).toBeNull();
    expect(chooseBadge({ ...old, secondHand: true }, rules, now, 1)).toBeNull();
  });
});
