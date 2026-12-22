import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

// Satıcı paneli sipariş/kargo denetimi (2026-12-22) gerçek SQL ile:
// bölünmüş siparişte PTT paketi (in_ptt_package), ön kayıtlı kalemin iptali,
// PTT teslimiyle yalnız paket kalemlerinin kredilenmesi, sunucu tarafı
// filtre/sayfalama ve "İade talepleri", iade talebinin satıcıya bildirilmesi,
// yöneticinin satıcı adına kararı, takip düzeltme ve takılan PTT gönderisi.
// INTEGRATION_DATABASE_URL verilirse çalışır (CI'da PostgreSQL), yoksa atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("vendor orders audit fixes integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("../orders/order.repository");
  let vendorOrdersRepo: typeof import("./vendor-orders.repository");
  let vendorOrders: typeof import("./vendor-orders.service");
  let delivery: typeof import("./delivery-confirmation");
  let refundsRepo: typeof import("../orders/customer-refunds.repository");
  let refundNotifications: typeof import("../orders/refund-notifications");
  let adminRefunds: typeof import("../admin/admin-refunds.repository");
  let adminOrders: typeof import("../admin/admin-orders.repository");

  const suffix = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  let vendorId: number;
  let productId: number;
  let customerId: number;
  let counter = 0;

  async function paidOrder(itemCount: number) {
    counter += 1;
    const orderNumber = `AUD-${suffix}-${counter}`;
    const { order, items } = await orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal: `${100 * itemCount}.00`,
      shippingFee: "0.00",
      total: `${100 * itemCount}.00`,
      shippingAddress: { fullName: "Denetim Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" },
      items: Array.from({ length: itemCount }, (_, index) => ({
        vendorId,
        productId,
        paymentItemRef: `${orderNumber}-${index + 1}`,
        productNameSnapshot: `Denetim ürün ${index + 1}`,
        unitPrice: "100.00",
        quantity: 1,
        total: "100.00",
      })),
    });
    await orderRepo.markOrderPaid(order.id, `pay-${orderNumber}`, items.map((i) => ({ orderItemId: i.id, paymentTransactionId: `${i.id}-txn` })));
    const rows = await db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, order.id));
    return { order, orderNumber, items: rows.sort((a, b) => a.id - b.id) };
  }

  // Satıcı PTT kaydında yalnız `packageIds` kalemlerini seçti (registerPttShipment ile aynı yazım).
  async function registerPtt(shipmentId: number, packageIds: number[], providerStatus = "registered", events: unknown[] = []) {
    await db
      .update(schema.shipments)
      .set({
        provider: "ptt",
        providerStatus,
        providerReference: `GSA${shipmentId}`,
        providerFileName: `GS${shipmentId}_TEST`,
        providerEvents: events,
        providerRegisteredAt: new Date(),
        providerLastCheckedAt: new Date(),
        trackingNumber: "2750365698456",
        carrierName: "PTT Kargo",
      })
      .where(eq(schema.shipments.id, shipmentId));
    await db.update(schema.orderItems).set({ inPttPackage: false }).where(eq(schema.orderItems.shipmentId, shipmentId));
    for (const id of packageIds) {
      await db.update(schema.orderItems).set({ inPttPackage: true, trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" }).where(eq(schema.orderItems.id, id));
    }
  }

  async function reload(itemId: number) {
    const [row] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, itemId));
    return row!;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("../orders/order.repository");
    vendorOrdersRepo = await import("./vendor-orders.repository");
    vendorOrders = await import("./vendor-orders.service");
    delivery = await import("./delivery-confirmation");
    refundsRepo = await import("../orders/customer-refunds.repository");
    refundNotifications = await import("../orders/refund-notifications");
    adminRefunds = await import("../admin/admin-refunds.repository");
    adminOrders = await import("../admin/admin-orders.repository");

    const [category] = await db.insert(schema.categories).values({ name: "Denetim test", slug: `denetim-test-${suffix}` }).returning();
    const [vendor] = await db
      .insert(schema.vendors)
      .values({
        storeName: "Denetim Test Mağaza",
        storeSlug: `denetim-test-${suffix}`,
        email: `denetim-vendor-${suffix}@test.invalid`,
        passwordHash: "test",
        fullName: "Denetim Test Satıcı",
        status: "active",
        shippingContactName: "Depo",
        shippingContactPhone: "05559998877",
        shippingCity: "Ankara",
        shippingDistrict: "Çankaya",
        shippingAddressLine: "Depo Adresi No:1",
      })
      .returning();
    vendorId = vendor!.id;
    const [product] = await db
      .insert(schema.products)
      .values({ vendorId, categoryId: category!.id, name: "Denetim Test Ürün", slug: `denetim-test-urun-${suffix}`, basePrice: "100.00", stock: 50, status: "active" })
      .returning();
    productId = product!.id;
    const [customer] = await db
      .insert(schema.customers)
      .values({ email: `denetim-customer-${suffix}@test.invalid`, fullName: "Denetim Test Müşteri" })
      .returning();
    customerId = customer!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("bölünmüş sipariş: ön kayıtlı paket kalemi iptal edilebilir, PTT teslimi yalnız paketteki gönderilmiş kalemi kredilendirir", async () => {
    const { items } = await paidOrder(3);
    const [a, b, c] = items as [typeof items[number], typeof items[number], typeof items[number]];
    // A ve B PTT paketinde, C değil.
    await registerPtt(a.shipmentId!, [a.id, b.id]);

    // B ön kayıt aşamasında iptal edilebilir (eskiden 409'du) ve ön kaydın silinmesi istenir.
    const cancelled = await vendorOrders.transitionOrderItemStatus(vendorId, b.id, "cancelled");
    expect(cancelled.vendorStatus).toBe("cancelled");
    expect(cancelled.pttReleaseShipmentId).toBe(a.shipmentId);

    // C başka kargoyla gönderilir (pakette değil, PTT onayı gerekmez).
    await vendorOrders.transitionOrderItemStatus(vendorId, c.id, "processing");
    await vendorOrders.transitionOrderItemStatus(vendorId, c.id, "shipped", { carrier: "Aras Kargo", number: "ARAS-C" });

    // PTT A'yı teslim eder.
    const events = [
      { sequence: 1, statusId: "1", description: "Kabul Edildi", location: "ANKARA", date: "05/12/2026 10:00" },
      { sequence: 2, statusId: "9", description: "Alıcısına Teslim Edildi", location: "İSTANBUL", date: "09/12/2026 14:35" },
    ];
    await db.update(schema.shipments).set({ providerStatus: "delivered", providerEvents: events }).where(eq(schema.shipments.id, a.shipmentId!));
    const result = await delivery.deliverPttShipmentItems(a.shipmentId!, events, new Date("2026-12-15T09:00:00Z"));
    expect(result.delivered).toBe(1);
    expect((await reload(a.id)).vendorStatus).toBe("delivered");
    expect((await reload(b.id)).vendorStatus).toBe("cancelled");
    expect((await reload(c.id)).vendorStatus).toBe("shipped");
    const earnings = await db.select().from(schema.vendorEarnings).where(eq(schema.vendorEarnings.vendorId, vendorId));
    expect(earnings.map((earning) => earning.orderItemId)).toContain(a.id);
    expect(earnings.map((earning) => earning.orderItemId)).not.toContain(b.id);
    expect(earnings.map((earning) => earning.orderItemId)).not.toContain(c.id);
  });

  it("PTT paketi teslim aldıktan sonra paket kalemi iptal edilemez; pakette olmayan edilebilir", async () => {
    const { items } = await paidOrder(2);
    const [a, b] = items as [typeof items[number], typeof items[number]];
    await registerPtt(a.shipmentId!, [a.id], "tracking", [{ sequence: 1, statusId: "1", description: "Kabul Edildi", location: "ANKARA", date: "05/12/2026 10:00" }]);
    await expect(vendorOrders.transitionOrderItemStatus(vendorId, a.id, "cancelled")).rejects.toThrow(/PTT paketi teslim aldığı/);
    const cancelled = await vendorOrders.transitionOrderItemStatus(vendorId, b.id, "cancelled");
    expect(cancelled.vendorStatus).toBe("cancelled");
  });

  it("PTT ön kayıtlı kalemi başka kargoyla göndermek açık onay ister", async () => {
    const { items } = await paidOrder(1);
    const [a] = items as [typeof items[number]];
    await registerPtt(a.shipmentId!, [a.id]);
    // Panel akışı: Beklemede -> Hazırlanıyor -> Kargoda (doğrudan geçiş yok).
    await vendorOrders.transitionOrderItemStatus(vendorId, a.id, "processing");
    await expect(vendorOrders.transitionOrderItemStatus(vendorId, a.id, "shipped", { carrier: "Yurtiçi Kargo", number: "YK-1" }))
      .rejects.toBeInstanceOf(vendorOrders.PttReleaseConfirmationRequiredError);
    expect((await reload(a.id)).vendorStatus).toBe("processing");
    const shipped = await vendorOrders.transitionOrderItemStatus(vendorId, a.id, "shipped", { carrier: "Yurtiçi Kargo", number: "YK-1" }, { confirmPttRelease: true });
    expect(shipped.vendorStatus).toBe("shipped");
    expect(shipped.pttReleaseShipmentId).toBe(a.shipmentId);
  });

  it("takip numarası düzeltilir; PTT ile takip edilen kalemde düzeltilemez", async () => {
    const { items } = await paidOrder(2);
    const [a, b] = items as [typeof items[number], typeof items[number]];
    await vendorOrders.transitionOrderItemStatus(vendorId, a.id, "processing");
    await vendorOrders.transitionOrderItemStatus(vendorId, a.id, "shipped", { carrier: "Aras Kargo", number: "YANLIS" });
    const corrected = await vendorOrders.correctOrderItemTracking(vendorId, a.id, { carrier: "MNG Kargo", number: "DOGRU" });
    expect(corrected).toMatchObject({ trackingCarrier: "MNG Kargo", trackingNumber: "DOGRU" });
    const [shipment] = await db.select().from(schema.shipments).where(eq(schema.shipments.id, a.shipmentId!));
    expect(shipment).toMatchObject({ carrierName: "MNG Kargo", trackingNumber: "DOGRU" });

    await registerPtt(b.shipmentId!, [b.id], "tracking");
    await db.update(schema.orderItems).set({ vendorStatus: "shipped", shippedAt: new Date() }).where(eq(schema.orderItems.id, b.id));
    await expect(vendorOrders.correctOrderItemTracking(vendorId, b.id, { carrier: "Aras Kargo", number: "X" }))
      .rejects.toBeInstanceOf(vendorOrdersRepo.TrackingCorrectionNotAllowedError);
  });

  it("sunucu tarafı filtreler, sayfalama ve İade talepleri; iade talebi satıcıya bildirilir", async () => {
    const { items } = await paidOrder(2);
    const [a] = items as [typeof items[number], typeof items[number]];
    await db.update(schema.orderItems).set({ vendorStatus: "delivered", deliveredAt: new Date() }).where(eq(schema.orderItems.id, a.id));
    const refund = await refundsRepo.createCustomerRefundRequest(customerId, a.id, "Beden uymadı, iade etmek istiyorum");
    await refundNotifications.notifyVendorRefundRequested(refund.id);

    const notifications = await db
      .select()
      .from(schema.vendorNotifications)
      .where(and(eq(schema.vendorNotifications.vendorId, vendorId), eq(schema.vendorNotifications.type, "refund_requested")));
    expect(notifications.at(-1)?.link).toBe(refundNotifications.VENDOR_REFUND_REQUESTS_LINK);

    const refundList = await vendorOrdersRepo.listVendorOrderItems(vendorId, { status: "refund_requests" });
    expect(refundList.items.map((item) => item.id)).toContain(a.id);
    expect(refundList.items.find((item) => item.id === a.id)?.refund?.status).toBe("pending");
    expect(refundList.counts.refundRequests).toBeGreaterThanOrEqual(1);

    const open = await vendorOrdersRepo.listVendorOrderItems(vendorId, { status: "open", pageSize: 1, page: 1 });
    expect(open.items).toHaveLength(1);
    expect(open.total).toBe(open.counts.open);
    expect(open.items.every((item) => item.vendorStatus === "pending" || item.vendorStatus === "processing")).toBe(true);

    const searched = await vendorOrdersRepo.listVendorOrderItems(vendorId, { search: `AUD-${suffix}-${counter}` });
    expect(searched.items.map((item) => item.orderNumber)).toEqual(expect.arrayContaining([`AUD-${suffix}-${counter}`]));
    expect(searched.items.every((item) => item.orderNumber === `AUD-${suffix}-${counter}`)).toBe(true);

    // Yönetici, yanıt vermeyen satıcı adına karar verir; ikinci karar reddedilir.
    const decided = await adminRefunds.decideRefundOnVendorBehalf(refund.id, "approved", "Satıcı 3 gündür yanıt vermedi");
    expect(decided).toMatchObject({ status: "approved", adminNote: "Satıcı 3 gündür yanıt vermedi" });
    await expect(adminRefunds.decideRefundOnVendorBehalf(refund.id, "rejected", "Tekrar karar"))
      .rejects.toBeInstanceOf(adminRefunds.RefundDecisionNotAllowedError);
  });

  it("takılan PTT gönderisini yöneticiye gösterir ve satıcıya bir kez bildirir", async () => {
    const { items, orderNumber } = await paidOrder(1);
    const [a] = items as [typeof items[number]];
    await registerPtt(a.shipmentId!, [a.id], "tracking", [{ sequence: 1, statusId: "1", description: "Kabul Edildi", location: "ANKARA", date: "05/12/2026 10:00" }]);
    const longAgo = new Date(Date.now() - 15 * DAY);
    await db.update(schema.shipments).set({ shippedAt: longAgo, providerRegisteredAt: longAgo }).where(eq(schema.shipments.id, a.shipmentId!));
    await db.update(schema.orderItems).set({ vendorStatus: "shipped", shippedAt: longAgo }).where(eq(schema.orderItems.id, a.id));

    expect(await adminOrders.countPttAttentionShipments()).toBeGreaterThanOrEqual(1);
    const flagged = await adminOrders.listAllOrders(undefined, "ptt");
    expect(flagged.map((order) => order.orderNumber)).toContain(orderNumber);
    expect(flagged.find((order) => order.orderNumber === orderNumber)?.pttAttention).toBe(true);

    // Kanıtsız otomatik teslim yok.
    await delivery.autoConfirmShippedItems(new Date(), { days: 10 });
    expect((await reload(a.id)).vendorStatus).toBe("shipped");

    const first = await delivery.notifyStuckPttShipments(new Date(), { limit: 500 });
    const second = await delivery.notifyStuckPttShipments(new Date(), { limit: 500 });
    expect(first.notified).toBeGreaterThanOrEqual(1);
    expect(second.notified).toBe(0);
    const [notice] = await db
      .select()
      .from(schema.vendorNotifications)
      .where(and(eq(schema.vendorNotifications.vendorId, vendorId), eq(schema.vendorNotifications.type, "ptt_shipment_attention")));
    expect(notice?.message).toContain(orderNumber);
  });
});
