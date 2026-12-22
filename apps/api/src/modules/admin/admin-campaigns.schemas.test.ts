import { describe, expect, it } from "vitest";
import { campaignInputSchema, defaultCampaignFundedBy, updateCampaignSchema } from "./admin-campaigns.schemas";

const valid = { name: "Yaz Kampanyası", type: "percent", scope: "all", value: 10 };

describe("campaignInputSchema", () => {
  it("accepts a complete percent campaign", () => {
    expect(campaignInputSchema.parse(valid)).toMatchObject({ value: 10, isActive: true });
  });

  it.each([
    [{ ...valid, scope: "vendor" }, "missing scoped target"],
    [{ ...valid, scopeId: 4 }, "target on all scope"],
    [{ ...valid, value: 0 }, "zero percent"],
    [{ ...valid, value: 0.001 }, "precision that rounds to zero in the database"],
    [{ ...valid, minOrderAmount: 10.999 }, "more than two monetary decimals"],
    [{ ...valid, type: "free_shipping", value: 10 }, "value on free shipping"],
    [{ ...valid, startsAt: "2026-08-18", endsAt: "2026-08-17" }, "reverse date range"],
  ])("rejects %s (%s)", (input, _label) => {
    expect(campaignInputSchema.safeParse(input).success).toBe(false);
  });

  it("defaults funding by scope: only store campaigns are vendor-funded", () => {
    expect(campaignInputSchema.parse(valid).fundedBy).toBe("platform");
    expect(campaignInputSchema.parse({ ...valid, scope: "category", scopeId: 3 }).fundedBy).toBe("platform");
    expect(campaignInputSchema.parse({ ...valid, scope: "product", scopeId: 7 }).fundedBy).toBe("platform");
    expect(campaignInputSchema.parse({ ...valid, scope: "vendor", scopeId: 5 }).fundedBy).toBe("vendor");
    expect(campaignInputSchema.parse({ name: "Kargo", type: "free_shipping" }).fundedBy).toBe("platform");
    expect(defaultCampaignFundedBy("vendor")).toBe("vendor");
    expect(defaultCampaignFundedBy("all")).toBe("platform");
  });

  it("keeps an explicit funding choice regardless of scope", () => {
    expect(campaignInputSchema.parse({ ...valid, fundedBy: "vendor" }).fundedBy).toBe("vendor");
    expect(campaignInputSchema.parse({ ...valid, scope: "vendor", scopeId: 5, fundedBy: "platform" }).fundedBy).toBe("platform");
  });

  it("rejects an empty patch", () => {
    expect(updateCampaignSchema.safeParse({}).success).toBe(false);
  });
});
