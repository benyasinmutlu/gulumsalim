import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Satıcı denetimi (2026-12-22) sipariş işlemleri: PTT kaydı olan kalemi başka
// kargoyla gönderme onayı (I2), PTT iptal kilidi mesajları (I3), takip
// numarası düzeltme (I1), commit sonrası bildirimlerin en iyi çaba olması,
// Türkçe hata metinleri ve askıdaki satıcının iptali. Repository taklittir.
const mocks = vi.hoisted(() => {
  class ShipmentProviderRegisteredError extends Error {
    constructor(public lock: "uncertain" | "accepted" = "accepted") {
      super(lock);
    }
  }
  class TrackingCorrectionNotAllowedError extends Error {}
  return {
    findVendorOrderItem: vi.fn(),
    updateVendorOrderItemStatus: vi.fn(),
    correctVendorOrderItemTracking: vi.fn(),
    decideVendorRefund: vi.fn(),
    createCustomerNotification: vi.fn(),
    notifyCustomerItemCancelled: vi.fn(),
    notifyCustomerRefundDecision: vi.fn(),
    releasePttRegistrationIfUnused: vi.fn(),
    ShipmentProviderRegisteredError,
    TrackingCorrectionNotAllowedError,
  };
});

vi.mock("../../db/client", () => ({ db: {}, pool: {} }));
vi.mock("./vendor-orders.repository", () => ({
  findVendorOrderItem: mocks.findVendorOrderItem,
  findPaidOrderItemForAction: vi.fn(),
  updateVendorOrderItemStatus: mocks.updateVendorOrderItemStatus,
  correctVendorOrderItemTracking: mocks.correctVendorOrderItemTracking,
  ShipmentProviderRegisteredError: mocks.ShipmentProviderRegisteredError,
  TrackingCorrectionNotAllowedError: mocks.TrackingCorrectionNotAllowedError,
  getInvoiceRecipient: vi.fn(),
  decideVendorRefund: mocks.decideVendorRefund,
  InvalidRefundStateError: class extends Error {},
  RefundNotFoundError: class extends Error {},
  listVendorOrderItems: vi.fn(),
  listVendorRefunds: vi.fn(),
  countVendorOrders: vi.fn(),
  findVendorOrderItemDto: vi.fn(),
  markRefundReceivedByVendor: vi.fn(),
}));
vi.mock("../orders/order.repository", () => ({ lockOrderRow: vi.fn(), recomputeOrderStatus: vi.fn() }));
vi.mock("../orders/shipment.repository", () => ({ syncShipmentAfterItemStatusChange: vi.fn() }));
vi.mock("../accounting/accounting-outbox.repository", () => ({ enqueueAccountingEventTx: vi.fn() }));
vi.mock("../notifications/customer-notifications.repository", () => ({ createCustomerNotification: mocks.createCustomerNotification }));
vi.mock("../auth/auth.repository", () => ({ findCustomerById: vi.fn().mockResolvedValue(null) }));
vi.mock("../orders/cancellation-notifications", () => ({ notifyCustomerItemCancelled: mocks.notifyCustomerItemCancelled }));
vi.mock("../orders/refund-notifications", () => ({ notifyCustomerRefundDecision: mocks.notifyCustomerRefundDecision }));
vi.mock("../shipping/ptt-shipment.service", () => ({ releasePttRegistrationIfUnused: mocks.releasePttRegistrationIfUnused }));

import vendorOrdersRoutes from "./vendor-orders.routes";
import { PTT_ACCEPTED_CARRIER_MESSAGE, PTT_RELEASE_CONFIRMATION_MESSAGE } from "./vendor-orders.service";
import { PTT_CANCEL_LOCK_MESSAGE, SUSPENDED_CANCEL_MESSAGE } from "./vendor-orders.list";

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    orderId: 1,
    orderNumber: "GS-10",
    customerId: 50,
    vendorId: 7,
    productId: 1,
    variantId: null,
    productNameSnapshot: "Şal",
    unitPrice: "100.00",
    quantity: 1,
    total: "100.00",
    vendorStatus: "processing",
    trackingCarrier: null,
    trackingNumber: null,
    shippedAt: null,
    shipmentId: 900,
    productSlug: "sal",
    productImage: null,
    shipmentProvider: null as string | null,
    shipmentProviderStatus: "not_registered" as string | null,
    shipmentProviderEvents: [] as unknown[],
    inPttPackage: false,
    ...overrides,
  };
}

const pttRegistered = { shipmentProvider: "ptt", shipmentProviderStatus: "registered", inPttPackage: true, trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" };

async function buildApp(accessStatus = "active"): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    (request as unknown as { vendorAccessStatus: string }).vendorAccessStatus = accessStatus;
    done();
  });
  await app.register(vendorOrdersRoutes);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createCustomerNotification.mockResolvedValue(undefined);
  mocks.releasePttRegistrationIfUnused.mockResolvedValue(true);
});

describe("PTT kaydı olan kalemi kargoya verme (I2)", () => {
  it("başka kargo seçilirse onaysız 409 + açıklama döner, kalem güncellenmez", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item(pttRegistered));
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10",
      payload: { status: "shipped", trackingCarrier: "Yurtiçi Kargo", trackingNumber: "YK-1" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toEqual({ code: "ptt_release_confirmation_required", message: PTT_RELEASE_CONFIRMATION_MESSAGE });
    expect(mocks.updateVendorOrderItemStatus).not.toHaveBeenCalled();
    await app.close();
  });

  it("onaylanınca kaydeder ve boşa çıkan PTT ön kaydını silmeyi dener", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item(pttRegistered));
    mocks.updateVendorOrderItemStatus.mockResolvedValue({ ...item(), vendorStatus: "shipped", pttReleaseShipmentId: 900 });
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10",
      payload: { status: "shipped", trackingCarrier: "Yurtiçi Kargo", trackingNumber: "YK-1", confirmPttRelease: true },
    });
    expect(response.statusCode).toBe(200);
    expect(mocks.updateVendorOrderItemStatus).toHaveBeenCalledWith(7, 10, "processing", "shipped", { carrier: "Yurtiçi Kargo", number: "YK-1" });
    expect(mocks.releasePttRegistrationIfUnused).toHaveBeenCalledWith(900);
    await app.close();
  });

  it("PTT Kargo ile gönderimde onay istemez", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item(pttRegistered));
    mocks.updateVendorOrderItemStatus.mockResolvedValue({ ...item(), vendorStatus: "shipped", pttReleaseShipmentId: null });
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10",
      payload: { status: "shipped", trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" },
    });
    expect(response.statusCode).toBe(200);
    expect(mocks.releasePttRegistrationIfUnused).not.toHaveBeenCalled();
    await app.close();
  });

  it("PTT paketi teslim aldıysa taşıyıcı PTT kalmalı", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item({ ...pttRegistered, shipmentProviderStatus: "tracking" }));
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10",
      payload: { status: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "A-1", confirmPttRelease: true },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toBe(PTT_ACCEPTED_CARRIER_MESSAGE);
    await app.close();
  });

  it("PTT paketine girmemiş kalem başka kargoyla serbestçe gönderilir", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item({ ...pttRegistered, inPttPackage: false, trackingCarrier: null, trackingNumber: null }));
    mocks.updateVendorOrderItemStatus.mockResolvedValue({ ...item(), vendorStatus: "shipped" });
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10",
      payload: { status: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "A-1" },
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });
});

describe("iptal (I3 + askıdaki satıcı)", () => {
  it("PTT sonucu belirsizken ya da PTT kabul ettikten sonra açıklamalı 409 döner", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item(pttRegistered));
    const app = await buildApp();
    for (const lock of ["uncertain", "accepted"] as const) {
      mocks.updateVendorOrderItemStatus.mockRejectedValueOnce(new mocks.ShipmentProviderRegisteredError(lock));
      const response = await app.inject({ method: "PATCH", url: "/vendor/orders/10", payload: { status: "cancelled" } });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toBe(PTT_CANCEL_LOCK_MESSAGE[lock]);
    }
    await app.close();
  });

  it("PTT ön kaydı olan kalemi iptal eder ve ön kaydı silmeyi dener", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item(pttRegistered));
    mocks.updateVendorOrderItemStatus.mockResolvedValue({ ...item(), vendorStatus: "cancelled", pttReleaseShipmentId: 900, refundAmount: "100.00", shippingRefundAmount: null });
    mocks.notifyCustomerItemCancelled.mockResolvedValue(undefined);
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/orders/10", payload: { status: "cancelled" } });
    expect(response.statusCode).toBe(200);
    expect(mocks.releasePttRegistrationIfUnused).toHaveBeenCalledWith(900);
    await app.close();
  });

  it("askıdaki satıcıya iptal yerine destek yolunu söyler", async () => {
    const app = await buildApp("suspended");
    const response = await app.inject({ method: "PATCH", url: "/vendor/orders/10", payload: { status: "cancelled" } });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(SUSPENDED_CANCEL_MESSAGE);
    expect(mocks.findVendorOrderItem).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("commit sonrası bildirimler ve hata metinleri", () => {
  it("kargoya verildi bildirimi yazılamasa da 200 döner (tekrar denemeye itmez)", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item());
    mocks.updateVendorOrderItemStatus.mockResolvedValue({ ...item(), vendorStatus: "shipped" });
    mocks.createCustomerNotification.mockRejectedValueOnce(new Error("db down"));
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10",
      payload: { status: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "A-1" },
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("iade kararı müşteriye bildirilemese de karar 200 döner", async () => {
    mocks.decideVendorRefund.mockResolvedValue({ id: 3, customerId: 50, status: "approved" });
    mocks.notifyCustomerRefundDecision.mockRejectedValueOnce(new Error("db down"));
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/refunds/3", payload: { action: "approve" } });
    expect(response.statusCode).toBe(200);
    expect(mocks.notifyCustomerRefundDecision).toHaveBeenCalledWith({ customerId: 50, decision: "approved", decidedBy: "vendor", note: undefined });
    await app.close();
  });

  it("geçersiz geçişte ham durum kodu yerine Türkçe açıklama döner", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item({ vendorStatus: "cancelled" }));
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10",
      payload: { status: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "A-1" },
    });
    expect(response.statusCode).toBe(409);
    const message = response.json().error.message as string;
    expect(message).toContain("iptal edildiği");
    expect(message).not.toMatch(/cancelled|shipped/);
    await app.close();
  });
});

describe("takip numarası düzeltme (I1)", () => {
  it("düzeltir ve müşteriyi yeni bilgiyle bilgilendirir", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item({ vendorStatus: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "YANLIS" }));
    mocks.correctVendorOrderItemTracking.mockResolvedValue({ item: { id: 10, trackingCarrier: "Aras Kargo", trackingNumber: "DOGRU" }, previous: { carrier: "Aras Kargo", number: "YANLIS" } });
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10/tracking",
      payload: { trackingCarrier: "Aras Kargo", trackingNumber: "DOGRU" },
    });
    expect(response.statusCode).toBe(200);
    expect(mocks.correctVendorOrderItemTracking).toHaveBeenCalledWith(7, 10, { carrier: "Aras Kargo", number: "DOGRU" });
    expect(mocks.createCustomerNotification).toHaveBeenCalledWith(50, "order_tracking_updated", expect.any(String), expect.stringContaining("DOGRU"), "/hesabim/siparisler/GS-10");
    await app.close();
  });

  it("PTT ile takip edilen ya da kargoda olmayan kalemde açıklamalı 409 döner", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item({ vendorStatus: "shipped" }));
    mocks.correctVendorOrderItemTracking.mockRejectedValue(new mocks.TrackingCorrectionNotAllowedError("Bu gönderi PTT kaydıyla takip ediliyor"));
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10/tracking",
      payload: { trackingCarrier: "Aras Kargo", trackingNumber: "X" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain("PTT");
    await app.close();
  });

  it("başka satıcının kalemi 404", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(null);
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/vendor/orders/10/tracking",
      payload: { trackingCarrier: "Aras Kargo", trackingNumber: "X" },
    });
    expect(response.statusCode).toBe(404);
    expect(mocks.correctVendorOrderItemTracking).not.toHaveBeenCalled();
    await app.close();
  });
});
