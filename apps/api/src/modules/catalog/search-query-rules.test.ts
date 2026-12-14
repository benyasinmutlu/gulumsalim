import { describe, expect, it } from "vitest";
import { isAllowedSearchQuery, normalizeSearchQuery, shouldRecordSearchQuery } from "./search-query-rules";

// bkz. listeleme denetimi PL-17
describe("popular search recording", () => {
  it("normalises whitespace and Turkish case", () => {
    expect(normalizeSearchQuery("  Keten   ELBİSE ")).toBe("keten elbise");
  });

  it("records only first-page searches with at least one result", () => {
    expect(shouldRecordSearchQuery({ query: "elbise", cursor: undefined, resultCount: 3 })).toBe(true);
    expect(shouldRecordSearchQuery({ query: "elbise", cursor: "1", resultCount: 3 })).toBe(false);
    expect(shouldRecordSearchQuery({ query: "elbise", cursor: undefined, resultCount: 0 })).toBe(false);
    expect(shouldRecordSearchQuery({ query: undefined, cursor: undefined, resultCount: 3 })).toBe(false);
  });

  it("rejects too short, symbol-only and URL/domain/e-mail queries", () => {
    expect(isAllowedSearchQuery("a")).toBe(false);
    expect(isAllowedSearchQuery("12345")).toBe(false);
    expect(isAllowedSearchQuery("rakipsite.com daha ucuz")).toBe(false);
    expect(isAllowedSearchQuery("https://example.org")).toBe(false);
    expect(isAllowedSearchQuery("www.ornek")).toBe(false);
    expect(isAllowedSearchQuery("satici@ornek")).toBe(false);
    expect(isAllowedSearchQuery("x".repeat(81))).toBe(false);
  });

  it("keeps ordinary product searches", () => {
    expect(isAllowedSearchQuery("keten elbise")).toBe(true);
    expect(isAllowedSearchQuery("38 numara bot")).toBe(true);
    expect(isAllowedSearchQuery("ipek şal")).toBe(true);
  });
});

// bkz. listeleme denetimi PL-19
describe("queryBooleanSchema", () => {
  it("treats only true/1/on as true and 'false' as false", async () => {
    const { queryBooleanSchema, listProductsQuerySchema } = await import("./catalog.schemas");
    expect(queryBooleanSchema.parse("true")).toBe(true);
    expect(queryBooleanSchema.parse("1")).toBe(true);
    expect(queryBooleanSchema.parse("false")).toBe(false);
    expect(queryBooleanSchema.parse("0")).toBe(false);
    expect(queryBooleanSchema.parse("")).toBeUndefined();
    expect(queryBooleanSchema.parse(undefined)).toBeUndefined();
    expect(listProductsQuerySchema.parse({ saleOnly: "false" }).saleOnly).toBe(false);
    expect(listProductsQuerySchema.parse({ saleOnly: "true" }).saleOnly).toBe(true);
  });
});
