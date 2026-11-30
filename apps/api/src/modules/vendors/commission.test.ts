import { describe, expect, it } from "vitest";
import { commissionTable, DEFAULT_COMMISSION_RATE, resolveCommissionRate } from "./commission";

describe("resolveCommissionRate", () => {
  it("uses 30% for aksesuar and its children", () => {
    expect(resolveCommissionRate({ vendorOverride: null, categorySlug: "aksesuar", parentCategorySlug: null })).toEqual({ rate: 30, source: "category" });
    expect(resolveCommissionRate({ vendorOverride: null, categorySlug: "kupe", parentCategorySlug: "aksesuar" })).toEqual({ rate: 30, source: "category" });
  });

  it("uses 20% for kozmetik and its children", () => {
    expect(resolveCommissionRate({ vendorOverride: null, categorySlug: "kozmetik", parentCategorySlug: null }).rate).toBe(20);
    expect(resolveCommissionRate({ vendorOverride: null, categorySlug: "parfum", parentCategorySlug: "kozmetik" }).rate).toBe(20);
  });

  it("uses 10% for everything else, including bags and shoes", () => {
    for (const slug of ["cantalar", "ayakkabilar", "elbise", "giyim", null]) {
      expect(resolveCommissionRate({ vendorOverride: null, categorySlug: slug, parentCategorySlug: slug === "elbise" ? "giyim" : null })).toEqual({ rate: DEFAULT_COMMISSION_RATE, source: "default" });
    }
    expect(DEFAULT_COMMISSION_RATE).toBe(10);
  });

  it("lets an admin-set vendor override win, including 0", () => {
    expect(resolveCommissionRate({ vendorOverride: "15.00", categorySlug: "aksesuar", parentCategorySlug: null })).toEqual({ rate: 15, source: "vendor_override" });
    expect(resolveCommissionRate({ vendorOverride: "0.00", categorySlug: "kozmetik", parentCategorySlug: null }).rate).toBe(0);
  });

  it("exposes the table for panels", () => {
    expect(commissionTable()).toEqual([
      { slug: "aksesuar", label: "Aksesuar", rate: 30 },
      { slug: "kozmetik", label: "Kozmetik", rate: 20 },
      { slug: null, label: "Diğer tüm kategoriler", rate: 10 },
    ]);
  });
});
