import { describe, expect, it } from "vitest";
import { isSuspendedVendorRequestAllowed, isVendorSessionAllowed } from "./vendor-access";

describe("isVendorSessionAllowed", () => {
  it.each(["active", "pending", "suspended"] as const)("allows %s vendors", (status) => {
    expect(isVendorSessionAllowed(status)).toBe(true);
  });

  it.each(["banned", "closed", null] as const)("revokes %s vendor sessions", (status) => {
    expect(isVendorSessionAllowed(status)).toBe(false);
  });
});

describe("isSuspendedVendorRequestAllowed", () => {
  it("allows reads everywhere", () => {
    expect(isSuspendedVendorRequestAllowed("GET", "/vendor/finance/summary")).toBe(true);
    expect(isSuspendedVendorRequestAllowed("GET", "/vendor/messages")).toBe(true);
  });

  it("allows fulfilling paid orders and refunds", () => {
    expect(isSuspendedVendorRequestAllowed("PATCH", "/vendor/orders/:id")).toBe(true);
    expect(isSuspendedVendorRequestAllowed("POST", "/vendor/shipments/:id/ptt/register")).toBe(true);
    expect(isSuspendedVendorRequestAllowed("POST", "/vendor/shipments/:id/ptt/refresh")).toBe(true);
    expect(isSuspendedVendorRequestAllowed("POST", "/vendor/refunds/:id/received")).toBe(true);
  });

  it.each([
    ["POST", "/vendor/products"],
    ["PATCH", "/vendor/products/:id"],
    ["POST", "/vendor/products/bulk-import"],
    ["POST", "/vendor/payouts"],
    ["PATCH", "/vendor/auth/me"],
    ["POST", "/vendor/auth/bank-otp"],
    ["POST", "/vendor/promo-banners"],
    ["POST", "/vendor/messages"],
    ["POST", "/vendor/customer-messages/:customerId"],
    ["DELETE", "/vendor/auth/me"],
    ["POST", "/vendor/feed-sources/:id/sync"],
  ])("blocks %s %s", (method, url) => {
    expect(isSuspendedVendorRequestAllowed(method, url)).toBe(false);
  });
});
