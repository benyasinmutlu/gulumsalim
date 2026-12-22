import { describe, expect, it } from "vitest";
import {
  customerRefundDecisionMessage,
  VENDOR_REFUND_REQUESTS_LINK,
  vendorRefundRequestedMessage,
  vendorReturnShippedMessage,
} from "./refund-notifications";

describe("iade bildirim metinleri (satıcı denetimi C1)", () => {
  it("satıcıyı iade talebine ve iade kargosuna yönlendirir", () => {
    expect(VENDOR_REFUND_REQUESTS_LINK).toBe("/satici/panel/siparisler?status=refund_requests");
    expect(vendorRefundRequestedMessage({ orderNumber: "GS-1", productNameSnapshot: "Şal" })).toContain("#GS-1");
    const shipped = vendorReturnShippedMessage({ orderNumber: "GS-1", productNameSnapshot: "Şal", returnTrackingCarrier: "Aras Kargo", returnTrackingNumber: "A-1" });
    expect(shipped).toContain("Aras Kargo - A-1");
    expect(shipped).toContain("Ürünü Teslim Aldım");
  });

  it("yönetici kararını satıcı kararından ayırır", () => {
    expect(customerRefundDecisionMessage("approved", "vendor")).toContain("Satıcı");
    expect(customerRefundDecisionMessage("approved", "admin")).toContain("satıcı adına onayladı");
    expect(customerRefundDecisionMessage("rejected", "admin", "Ürün kullanılmış")).toContain("Gerekçe: Ürün kullanılmış");
    expect(customerRefundDecisionMessage("rejected", "vendor", "  ")).toBe("Satıcı iade talebinizi reddetti.");
  });
});
