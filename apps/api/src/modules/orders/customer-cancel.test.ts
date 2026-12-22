import { describe, expect, it } from "vitest";
import { isCustomerCancellable } from "./customer-cancel.repository";
import { cancelledByForRefundSource } from "../vendors/vendor-orders.repository";
import {
  customerCancellationMessage,
  customerRefundCompletedMessage,
  refundAmountForCancelledItem,
  totalRefundForCancelledItem,
} from "./cancellation-notifications";
import { isVendorShippingRefundDue } from "./shipping-refunds.repository";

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

describe("refund amounts told to the customer", () => {
  const base = { vendorId: 1, customerId: 2, orderNumber: "GS44", productNameSnapshot: "Şal", quantity: 1 };

  // Canlı sipariş 44 (sepet v1): kalem 200 TL, iyzico paidPrice 259.90 (kargo
  // payı dahil). İade 200.00 yapılıyordu ama mesaj 259,90 ₺ diyordu.
  it("never promises the v1 shipping share that the refund does not send", () => {
    const item = { ...base, total: "200.00", paidAmount: "259.90" };
    expect(refundAmountForCancelledItem(item)).toBe("200.00");
    expect(customerCancellationMessage(item, "vendor")).toContain("200,00 ₺");
    expect(customerCancellationMessage(item, "vendor")).not.toContain("259,90");
  });

  it("states the exact amount the cancellation computed, plus the shipping fee when it is refunded too", () => {
    const item = { ...base, total: "100.00", paidAmount: "95.00", refundAmount: "95.00", shippingRefundAmount: "59.90" };
    expect(totalRefundForCancelledItem(item)).toBe("154.90");
    const message = customerCancellationMessage(item, "customer");
    expect(message).toContain("154,90 ₺");
    expect(message).toContain("ürün 95,00 ₺");
    expect(message).toContain("kargo ücreti 59,90 ₺");
  });

  it("omits shipping when only part of the vendor's items is cancelled", () => {
    const item = { ...base, total: "100.00", paidAmount: "95.00", refundAmount: "95.00", shippingRefundAmount: null };
    const message = customerCancellationMessage(item, "admin");
    expect(message).toContain("Ödediğiniz 95,00 ₺ ödemede");
    expect(message).not.toContain("kargo");
  });

  it("confirms a completed refund with the item and shipping amounts actually refunded", () => {
    expect(customerRefundCompletedMessage({ customerId: 2, orderNumber: "GS44", productNameSnapshot: "Şal", itemAmount: "95.00", shippingAmount: "59.90" }))
      .toContain("154,90 ₺ (ürün 95,00 ₺ + kargo ücreti 59,90 ₺)");
    expect(customerRefundCompletedMessage({ customerId: 2, orderNumber: "GS44", productNameSnapshot: "Şal", itemAmount: "95.00", shippingAmount: null }))
      .toContain("\"Şal\" için 95,00 ₺ ödemede");
    expect(customerRefundCompletedMessage({ customerId: 2, orderNumber: "GS44", shippingAmount: "59.90" }))
      .toContain("siparişiniz için 59,90 ₺ (kargo ücreti)");
    expect(customerRefundCompletedMessage({ customerId: 2, orderNumber: "GS44", itemAmount: "0.00" })).toBeNull();
  });
});

// Mesafeli Sözleşmeler Yönetmeliği md.15: satıcının siparişteki SON canlı
// kalemi iptal/iade olunca o satıcının kargo ücreti de iade edilir; kısmi
// iptal/iadede edilmez.
describe("vendor shipping refund rule (last live item)", () => {
  it("is due only when every item of the vendor is cancelled or refunded", () => {
    expect(isVendorShippingRefundDue(["cancelled"])).toBe(true);
    expect(isVendorShippingRefundDue(["cancelled", "refunded"])).toBe(true);
    expect(isVendorShippingRefundDue(["cancelled", "processing"])).toBe(false);
    expect(isVendorShippingRefundDue(["refunded", "delivered"])).toBe(false);
    expect(isVendorShippingRefundDue(["shipped"])).toBe(false);
    expect(isVendorShippingRefundDue([])).toBe(false);
  });
});
