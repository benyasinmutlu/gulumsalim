import { describe, expect, it, vi } from "vitest";
import { commissionRateForDelivery, commissionRateSnapshot, commissionTable, DEFAULT_COMMISSION_RATE, resolveCommissionRate } from "./commission";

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

describe("commission rate snapshot", () => {
  it("freezes the purchase-time rate as numeric(5,2) text", () => {
    expect(commissionRateSnapshot({ vendorOverride: null, categorySlug: "kupe", parentCategorySlug: "aksesuar" })).toBe("30.00");
    expect(commissionRateSnapshot({ vendorOverride: "12.5", categorySlug: "aksesuar", parentCategorySlug: null })).toBe("12.50");
    expect(commissionRateSnapshot({ vendorOverride: undefined, categorySlug: undefined, parentCategorySlug: undefined })).toBe("10.00");
  });

  it("uses the frozen rate at delivery even if the product moved to a cheaper category", async () => {
    // Satış aksesuar (%30) iken dondu; satıcı ürünü teslimden önce %10'luk
    // bir kategoriye taşıdı. Bugünkü arama hiç çağrılmamalı.
    const lookup = vi.fn(async () => ({ vendorOverride: null, categorySlug: "giyim", parentCategorySlug: null }));
    await expect(commissionRateForDelivery("30.00", lookup)).resolves.toBe(30);
    await expect(commissionRateForDelivery("0.00", lookup)).resolves.toBe(0);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("falls back to today's lookup for legacy items without a snapshot", async () => {
    const lookup = vi.fn(async () => ({ vendorOverride: null, categorySlug: "kozmetik", parentCategorySlug: null }));
    await expect(commissionRateForDelivery(null, lookup)).resolves.toBe(20);
    await expect(commissionRateForDelivery(undefined, lookup)).resolves.toBe(20);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("ignores an out-of-range snapshot and resolves the rate again", async () => {
    const lookup = vi.fn(async () => ({ vendorOverride: null, categorySlug: "aksesuar", parentCategorySlug: null }));
    await expect(commissionRateForDelivery("150.00", lookup)).resolves.toBe(30);
    expect(lookup).toHaveBeenCalledOnce();
  });
});
