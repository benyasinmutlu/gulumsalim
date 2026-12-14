import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendMail: vi.fn(async (_to: string, _subject: string, _html: string) => undefined),
  findVendorOrderItem: vi.fn(),
  updateVendorOrderItemStatus: vi.fn(),
}));

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: mocks.sendMail,
}));
vi.mock("./vendor-orders.repository", () => ({
  findVendorOrderItem: mocks.findVendorOrderItem,
  updateVendorOrderItemStatus: mocks.updateVendorOrderItemStatus,
}));
vi.mock("../auth/auth.repository", () => ({
  findCustomerById: vi.fn(async () => ({ id: 3, email: "musteri@example.com", fullName: "Müşteri" })),
}));
vi.mock("../notifications/customer-notifications.repository", () => ({ createCustomerNotification: vi.fn() }));
vi.mock("../orders/order.repository", () => ({ recomputeOrderStatus: vi.fn() }));
vi.mock("../orders/shipment.repository", () => ({ syncShipmentAfterItemStatusChange: vi.fn() }));

import { transitionOrderItemStatus } from "./vendor-orders.service";

// bkz. güvenlik denetimi M1: satıcı, ürün adı ve kargo bilgisi üzerinden
// alıcısına markanın alan adından oltalama bağlantısı gönderememeli.
describe("vendor order status emails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findVendorOrderItem.mockResolvedValue({
      id: 9,
      orderId: 4,
      orderNumber: "GS1",
      customerId: 3,
      vendorStatus: "processing",
      productNameSnapshot: `<a href="https://evil.example">Ödemeniz başarısız, tıklayın</a>`,
      productImage: null,
      productSlug: "sal",
      quantity: 1,
      total: "100.00",
    });
    mocks.updateVendorOrderItemStatus.mockResolvedValue({ id: 9 });
  });

  it("escapes the product name and tracking text in the shipped email", async () => {
    await transitionOrderItemStatus(7, 9, "shipped", {
      carrier: `<a href="https://evil.example">PTT</a>`,
      number: `"><img src=x onerror=alert(1)>`,
    });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    const html = mocks.sendMail.mock.calls[0]![2];
    expect(html).not.toContain(`<a href="https://evil.example"`);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;a href=&quot;https://evil.example&quot;&gt;PTT&lt;/a&gt;");
  });
});
