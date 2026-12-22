import { describe, expect, it } from "vitest";
import { isSuspendedVendorRequestAllowed, isVendorSessionAllowed, SUSPENDED_VENDOR_READONLY_MESSAGE } from "./vendor-access";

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
    expect(isSuspendedVendorRequestAllowed("PATCH", "/vendor/orders/:id/tracking")).toBe(true);
    expect(isSuspendedVendorRequestAllowed("POST", "/vendor/shipments/:id/ptt/register")).toBe(true);
    expect(isSuspendedVendorRequestAllowed("POST", "/vendor/shipments/:id/ptt/refresh")).toBe(true);
    expect(isSuspendedVendorRequestAllowed("POST", "/vendor/refunds/:id/received")).toBe(true);
  });

  // bkz. satıcı denetimi I5: askıdaki satıcı destekle ve mevcut müşterileriyle
  // yazışabilmeli, ürün sorularını yanıtlayabilmeli (403 metni de bunu söylüyor).
  it.each([
    ["POST", "/vendor/messages"],
    ["POST", "/vendor/customer-messages/:customerId"],
    ["PATCH", "/vendor/questions/:id"],
  ])("allows support and customer communication: %s %s", (method, url) => {
    expect(isSuspendedVendorRequestAllowed(method, url)).toBe(true);
  });

  it("tells suspended sellers how to reach support", () => {
    expect(SUSPENDED_VENDOR_READONLY_MESSAGE).toContain("Yönetimle Mesajlaşma");
  });

  it.each([
    ["POST", "/vendor/products"],
    ["PATCH", "/vendor/products/:id"],
    ["POST", "/vendor/products/bulk-import"],
    ["POST", "/vendor/payouts"],
    ["PATCH", "/vendor/auth/me"],
    ["POST", "/vendor/auth/bank-otp"],
    ["POST", "/vendor/promo-banners"],
    ["DELETE", "/vendor/customer-messages/:customerId"],
    ["DELETE", "/vendor/auth/me"],
    ["POST", "/vendor/feed-sources/:id/sync"],
  ])("blocks %s %s", (method, url) => {
    expect(isSuspendedVendorRequestAllowed(method, url)).toBe(false);
  });
});
