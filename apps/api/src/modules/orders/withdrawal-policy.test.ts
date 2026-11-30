import { describe, expect, it } from "vitest";
import { withdrawalEligibility } from "./withdrawal-policy";

const delivered = new Date("2026-11-01T10:00:00Z");

describe("withdrawalEligibility (PF-10)", () => {
  it("allows a delivered item within 14 days and reports the deadline", () => {
    const r = withdrawalEligibility({
      vendorStatus: "delivered", deliveredAt: delivered, categorySlug: "elbise", parentCategorySlug: "giyim",
      now: new Date("2026-11-15T09:59:00Z"),
    });
    expect(r).toEqual({ eligible: true, reason: null, deadline: new Date("2026-11-15T10:00:00Z") });
  });

  it("rejects after 14 days", () => {
    const r = withdrawalEligibility({
      vendorStatus: "delivered", deliveredAt: delivered, categorySlug: "elbise", parentCategorySlug: "giyim",
      now: new Date("2026-11-15T10:00:01Z"),
    });
    expect(r.eligible).toBe(false);
    expect(r.reason).toBe("expired");
  });

  it("rejects items not yet delivered", () => {
    expect(withdrawalEligibility({ vendorStatus: "shipped", deliveredAt: null, categorySlug: "elbise", parentCategorySlug: null }).reason)
      .toBe("not_delivered");
  });

  it("has no withdrawal right for kozmetik or its children", () => {
    expect(withdrawalEligibility({ vendorStatus: "delivered", deliveredAt: delivered, categorySlug: "kozmetik", parentCategorySlug: null, now: delivered }).reason)
      .toBe("exempt_category");
    expect(withdrawalEligibility({ vendorStatus: "delivered", deliveredAt: delivered, categorySlug: "parfum", parentCategorySlug: "kozmetik", now: delivered }).reason)
      .toBe("exempt_category");
  });

  it("does not run the clock for legacy items without delivered_at", () => {
    expect(withdrawalEligibility({ vendorStatus: "delivered", deliveredAt: null, categorySlug: "elbise", parentCategorySlug: null }))
      .toEqual({ eligible: true, reason: null, deadline: null });
  });
});
