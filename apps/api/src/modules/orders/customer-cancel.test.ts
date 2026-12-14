import { describe, expect, it } from "vitest";
import { isCustomerCancellable } from "./customer-cancel.repository";
import { cancelledByForRefundSource } from "../vendors/vendor-orders.repository";
import { customerCancellationMessage, refundAmountForCancelledItem } from "./cancellation-notifications";

describe("isCustomerCancellable (PF-9)", () => {
  it("allows a paid item that is pending or being prepared", () => {
    expect(isCustomerCancellable({ paymentStatus: "paid", vendorStatus: "pending", shipmentProviderStatus: null })).toBe(true);
    expect(isCustomerCancellable({ paymentStatus: "paid", vendorStatus: "processing", shipmentProviderStatus: "not_registered" })).toBe(true);
  });

  it("refuses unpaid, shipped, delivered or already cancelled items", () => {
    expect(isCustomerCancellable({ paymentStatus: "pending", vendorStatus: "pending", shipmentProviderStatus: null })).toBe(false);
    for (const vendorStatus of ["shipped", "delivered", "cancelled", "refunded"]) {
      expect(isCustomerCancellable({ paymentStatus: "paid", vendorStatus, shipmentProviderStatus: null })).toBe(false);
    }
  });

  it("refuses once the PTT pre-acceptance exists or is in flight", () => {
    for (const status of ["registering", "registration_pending", "registered", "tracking", "delivered"]) {
      expect(isCustomerCancellable({ paymentStatus: "paid", vendorStatus: "processing", shipmentProviderStatus: status })).toBe(false);
    }
  });
});

describe("cancellation bookkeeping", () => {
  it("maps refund sources to the accounting cancelledBy", () => {
    expect(cancelledByForRefundSource("vendor_cancel")).toBe("vendor");
    expect(cancelledByForRefundSource("admin")).toBe("admin");
    expect(cancelledByForRefundSource("customer_cancel")).toBe("customer");
  });

  it("tells the customer who cancelled and the amount refunded to the card", () => {
    const item = {
      vendorId: 1, customerId: 2, orderNumber: "GS1", productNameSnapshot: "Şal", quantity: 1,
      total: "500.00", paidAmount: "475.00",
    };
    expect(refundAmountForCancelledItem(item)).toBe("475.00");
    expect(refundAmountForCancelledItem({ ...item, paidAmount: null })).toBe("500.00");
    const byVendor = customerCancellationMessage(item, "vendor");
    expect(byVendor).toContain("satıcı tarafından iptal edildi");
    expect(byVendor).toContain("475,00 ₺");
    expect(customerCancellationMessage(item, "admin")).toContain("Gülüm Şalım tarafından");
    expect(customerCancellationMessage(item, "customer")).toContain("talebiniz üzerine");
  });
});
