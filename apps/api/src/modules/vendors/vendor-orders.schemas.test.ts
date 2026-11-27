import { describe, expect, it } from "vitest";
import { orderListQuerySchema, vendorRefundDecisionSchema } from "./vendor-orders.schemas";

// bkz. magaza denetimi VB-14.
describe("vendorRefundDecisionSchema", () => {
  it("rejects contact details in the vendor note", () => {
    for (const vendorNote of ["Bana 0555 123 45 67 numarasindan ulasin", "iade icin satici@example.com yazin", "TR33 0006 1005 1978 6457 8413 26"]) {
      expect(vendorRefundDecisionSchema.safeParse({ action: "reject", vendorNote }).success).toBe(false);
    }
  });

  it("accepts an ordinary note or no note", () => {
    expect(vendorRefundDecisionSchema.safeParse({ action: "reject", vendorNote: "Urun kullanilmis olarak geldi" }).success).toBe(true);
    expect(vendorRefundDecisionSchema.safeParse({ action: "approve" }).success).toBe(true);
  });
});

describe("orderListQuerySchema", () => {
  it("defaults sort to newest and leaves filters undefined", () => {
    const r = orderListQuerySchema.parse({});
    expect(r.sort).toBe("newest");
    expect(r.search).toBeUndefined();
    expect(r.status).toBeUndefined();
  });

  it("coalesces empty query-string values to absent", () => {
    const r = orderListQuerySchema.parse({ search: "  ", status: "", sort: "" });
    expect(r.search).toBeUndefined();
    expect(r.status).toBeUndefined();
    expect(r.sort).toBe("newest");
  });

  it("parses and trims valid filters", () => {
    const r = orderListQuerySchema.parse({ search: " GS-2026 ", status: "shipped", sort: "oldest" });
    expect(r.search).toBe("GS-2026");
    expect(r.status).toBe("shipped");
    expect(r.sort).toBe("oldest");
  });

  it("rejects invalid status/sort values", () => {
    expect(() => orderListQuerySchema.parse({ status: "boom" })).toThrow();
    expect(() => orderListQuerySchema.parse({ sort: "sideways" })).toThrow();
  });
});
