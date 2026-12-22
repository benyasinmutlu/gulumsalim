import { beforeEach, describe, expect, it, vi } from "vitest";

const repo = vi.hoisted(() => ({
  findVendorOrderItem: vi.fn(),
  updateVendorOrderItemStatus: vi.fn(),
}));
const notify = vi.hoisted(() => ({ notifyCustomerItemCancelled: vi.fn().mockResolvedValue(undefined) }));

vi.mock("./vendor-orders.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./vendor-orders.repository")>()),
  findVendorOrderItem: repo.findVendorOrderItem,
  updateVendorOrderItemStatus: repo.updateVendorOrderItemStatus,
}));
vi.mock("../orders/cancellation-notifications", () => notify);

import { transitionOrderItemStatus } from "./vendor-orders.service";

// Kullanıcı isteği: satıcı ödenmiş kalemi iptal edince müşteri iade
// bilgisiyle bilgilendirilir (site içi bildirim + e-posta).
describe("vendor cancel notifies the customer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.findVendorOrderItem.mockResolvedValue({
      id: 7, orderId: 3, vendorStatus: "pending", customerId: 11, orderNumber: "GS42",
      productNameSnapshot: "İpek Şal", quantity: 1, total: "500.00", productImage: null, productSlug: "ipek-sal",
    });
    repo.updateVendorOrderItemStatus.mockResolvedValue({ id: 7, vendorStatus: "cancelled", paidAmount: "475.00" });
  });

  it("sends the cancellation notice with the paid amount", async () => {
    await transitionOrderItemStatus(5, 7, "cancelled");
    expect(notify.notifyCustomerItemCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ vendorId: 5, customerId: 11, orderNumber: "GS42", paidAmount: "475.00", total: "500.00" }),
      "vendor",
    );
  });

  it("passes the refund amounts computed by the cancellation (incl. the vendor's shipping fee)", async () => {
    repo.updateVendorOrderItemStatus.mockResolvedValue({
      id: 7, vendorStatus: "cancelled", paidAmount: "475.00", refundAmount: "475.00", shippingRefundAmount: "59.90",
    });
    await transitionOrderItemStatus(5, 7, "cancelled");
    expect(notify.notifyCustomerItemCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmount: "475.00", shippingRefundAmount: "59.90" }),
      "vendor",
    );
  });

  it("does not send it for other transitions", async () => {
    repo.updateVendorOrderItemStatus.mockResolvedValue({ id: 7, vendorStatus: "processing", paidAmount: null });
    await transitionOrderItemStatus(5, 7, "processing");
    expect(notify.notifyCustomerItemCancelled).not.toHaveBeenCalled();
  });
});
