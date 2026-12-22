import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

// Owner kararı (2026-12-15) teslim kuralları gerçek SQL ile: otomatik onay
// eşiği ve PTT dışlaması (COALESCE + LEFT JOIN), PTT teslim tarihi, müşteri
// onayının sahiplik/durum denetimi ve tekrar çalışmada tek kredi
// (koşullu UPDATE + vendor_earnings.order_item_id UNIQUE).
// INTEGRATION_DATABASE_URL verilirse çalışır (CI'da PostgreSQL), yoksa atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("delivery rules integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("../orders/order.repository");
  let vendorOrders: typeof import("./vendor-orders.service");
  let delivery: typeof import("./delivery-confirmation");

  const suffix = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  let vendorId: number;
  let productId: number;
  let customerId: number;
  let counter = 0;

  async function shippedItem(shippedAt: Date) {
    counter += 1;
    const orderNumber = `DLV-${suffix}-${counter}`;
    const { order, items } = await orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal: "100.00",
      shippingFee: "0.00",
      total: "100.00",
      shippingAddress: { fullName: "Teslim Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" },
      items: [{ vendorId, productId, paymentItemRef: `${orderNumber}-1`, productNameSnapshot: "Teslim ürün", unitPrice: "100.00", quantity: 1, total: "100.00" }],
    });
    // markOrderPaid gönderiyi (shipment) de oluşturur.
    await orderRepo.markOrderPaid(order.id, `pay-${orderNumber}`, items.map((i) => ({ orderItemId: i.id, paymentTransactionId: `${i.id}-txn` })));
    await db
      .update(schema.orderItems)
      .set({ vendorStatus: "shipped", shippedAt, trackingCarrier: "Aras Kargo", trackingNumber: `TRK-${counter}` })
      .where(eq(schema.orderItems.id, items[0]!.id));
    const [row] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, items[0]!.id));
    return { orderNumber, item: row! };
  }

  async function markPtt(shipmentId: number, providerStatus: string, events: unknown[] = []) {
    await db
      .update(schema.shipments)
      .set({ provider: "ptt", providerStatus, providerReference: `GST${shipmentId}`, providerEvents: events, trackingNumber: "2750365698456", carrierName: "PTT Kargo" })
      .where(eq(schema.shipments.id, shipmentId));
    // Gerçek akışta registerPttShipment kalemleri PTT paketine koyar
    // (0102 order_items.in_ptt_package, kayıtla aynı transaction).
    await db.update(schema.orderItems).set({ inPttPackage: true }).where(eq(schema.orderItems.shipmentId, shipmentId));
    // PTT gönderiyi kabul ettiyse satıcının "Kargoya Ver" kaydı PTT Kargo +
    // barkodla gelir (panel formu bunu hazır doldurur). "registered" iken
    // testler taşıyıcıyı bilerek kendisi belirler (başka kargoyla gönderim).
    if (providerStatus === "tracking" || providerStatus === "delivered") {
      await db
        .update(schema.orderItems)
        .set({ trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" })
        .where(and(eq(schema.orderItems.shipmentId, shipmentId), eq(schema.orderItems.vendorStatus, "shipped")));
    }
  }

  async function reload(itemId: number) {
    const [row] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, itemId));
    return row!;
  }

  async function earningsFor(itemId: number) {
    return db.select().from(schema.vendorEarnings).where(eq(schema.vendorEarnings.orderItemId, itemId));
  }

  async function deliveredEventsFor(itemId: number) {
    return db
      .select()
      .from(schema.accountingOutbox)
      .where(and(eq(schema.accountingOutbox.eventType, "order_item.delivered"), eq(schema.accountingOutbox.aggregateId, itemId)));
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("../orders/order.repository");
    vendorOrders = await import("./vendor-orders.service");
    delivery = await import("./delivery-confirmation");

    const [category] = await db.insert(schema.categories).values({ name: "Teslim test", slug: `teslim-test-${suffix}` }).returning();
    const [vendor] = await db
      .insert(schema.vendors)
      .values({
        storeName: "Teslim Test Mağaza",
        storeSlug: `teslim-test-${suffix}`,
        email: `teslim-vendor-${suffix}@test.invalid`,
        passwordHash: "test",
        fullName: "Teslim Test Satıcı",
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
      .values({ vendorId, categoryId: category!.id, name: "Teslim Test Ürün", slug: `teslim-test-urun-${suffix}`, basePrice: "100.00", stock: 50, status: "active" })
      .returning();
    productId = product!.id;
    const [customer] = await db
      .insert(schema.customers)
      .values({ email: `teslim-customer-${suffix}@test.invalid`, fullName: "Teslim Test Müşteri" })
      .returning();
    customerId = customer!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("satıcı ne PTT ne diğer kargoda teslim işaretleyebilir", async () => {
    const { item: other } = await shippedItem(new Date());
    const { item: ptt } = await shippedItem(new Date());
    await markPtt(ptt.shipmentId!, "tracking");
    await expect(vendorOrders.transitionOrderItemStatus(vendorId, other.id, "delivered")).rejects.toBeInstanceOf(vendorOrders.SellerDeliveryNotAllowedError);
    await expect(vendorOrders.transitionOrderItemStatus(vendorId, ptt.id, "delivered")).rejects.toThrow(/PTT/);
    expect((await reload(other.id)).vendorStatus).toBe("shipped");
    expect((await reload(ptt.id)).vendorStatus).toBe("shipped");
    expect(await earningsFor(other.id)).toHaveLength(0);
  });

  it("10 günü geçen PTT dışı kalemi otomatik teslim eder; 10 günden yeni ve PTT ile takip edileni bırakır", async () => {
    const now = new Date();
    const { item: due } = await shippedItem(new Date(now.getTime() - 10 * DAY - 60_000));
    const { item: notYet } = await shippedItem(new Date(now.getTime() - 9 * DAY));
    const { item: pttOld } = await shippedItem(new Date(now.getTime() - 30 * DAY));
    await markPtt(pttOld.shipmentId!, "tracking");
    const { item: pttFailedOld } = await shippedItem(new Date(now.getTime() - 30 * DAY));
    // Barkodu hiç oluşmamış PTT denemesi PTT ile takip edilmez: otomatik onaya girer.
    await markPtt(pttFailedOld.shipmentId!, "registration_failed");

    await delivery.autoConfirmShippedItems(now, { days: 10, maxPages: 100 });
    await delivery.autoConfirmShippedItems(now, { days: 10, maxPages: 100 });

    const dueRow = await reload(due.id);
    expect(dueRow.vendorStatus).toBe("delivered");
    expect(dueRow.deliveredAt!.getTime()).toBe(now.getTime());
    expect(await earningsFor(due.id)).toHaveLength(1);
    expect(await deliveredEventsFor(due.id)).toHaveLength(1);
    expect((await reload(pttFailedOld.id)).vendorStatus).toBe("delivered");
    expect((await reload(notYet.id)).vendorStatus).toBe("shipped");
    expect((await reload(pttOld.id)).vendorStatus).toBe("shipped");
    expect(await earningsFor(notYet.id)).toHaveLength(0);
    expect(await earningsFor(pttOld.id)).toHaveLength(0);
  });

  it("PTT teslim edince kalemi PTT tarihiyle teslim eder ve iki kez çalışsa da tek kredi yazar", async () => {
    const { item } = await shippedItem(new Date(Date.now() - 3 * DAY));
    const events = [
      { sequence: 1, statusId: "1", description: "Kabul Edildi", location: "ANKARA", date: "05/12/2026 10:00" },
      { sequence: 2, statusId: "9", description: "Alıcısına Teslim Edildi", location: "İSTANBUL", date: "09/12/2026 14:35" },
    ];
    await markPtt(item.shipmentId!, "delivered", events);
    const now = new Date("2026-12-15T09:00:00Z");

    expect(await delivery.deliverPttShipmentItems(item.shipmentId!, events, now)).toEqual({ delivered: 1, skipped: 0 });
    expect(await delivery.deliverPttShipmentItems(item.shipmentId!, events, now)).toEqual({ delivered: 0, skipped: 0 });

    const row = await reload(item.id);
    expect(row.vendorStatus).toBe("delivered");
    expect(row.deliveredAt!.toISOString()).toBe("2026-12-09T11:35:00.000Z");
    expect(await earningsFor(item.id)).toHaveLength(1);
    const outbox = await deliveredEventsFor(item.id);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.payload).toMatchObject({ deliveredAt: "2026-12-09T11:35:00.000Z" });
    const [shipment] = await db.select().from(schema.shipments).where(eq(schema.shipments.id, item.shipmentId!));
    expect(shipment!.status).toBe("delivered");
  });

  it("PTT 'delivered' kalıp kalemi kargoda kalan gönderiyi tarama saklı hareketlerle tamamlar", async () => {
    const { item } = await shippedItem(new Date(Date.now() - 2 * DAY));
    await markPtt(item.shipmentId!, "delivered", [
      { sequence: 1, statusId: "9", description: "TESLİM EDİLDİ", location: "İZMİR", date: "10/12/2026" },
    ]);
    await delivery.syncPttDeliveredShipments(new Date("2026-12-15T09:00:00Z"), 1000);
    const row = await reload(item.id);
    expect(row.vendorStatus).toBe("delivered");
    expect(row.deliveredAt!.toISOString()).toBe("2026-12-10T20:59:59.999Z");
    expect(await earningsFor(item.id)).toHaveLength(1);
  });

  it("müşteri onayı yalnız kendi siparişinin kargodaki kalemini teslim eder", async () => {
    const { orderNumber, item } = await shippedItem(new Date());
    const { orderNumber: otherOrder } = await shippedItem(new Date());
    await expect(delivery.confirmDeliveryByCustomer(otherOrder, item.id)).rejects.toBeInstanceOf(delivery.DeliveryItemNotFoundError);

    const before = Date.now();
    await delivery.confirmDeliveryByCustomer(orderNumber, item.id);
    const row = await reload(item.id);
    expect(row.vendorStatus).toBe("delivered");
    expect(row.deliveredAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    await expect(delivery.confirmDeliveryByCustomer(orderNumber, item.id)).rejects.toBeInstanceOf(delivery.DeliveryNotAllowedError);
    expect(await earningsFor(item.id)).toHaveLength(1);

    const { orderNumber: pttOrder, item: pttItem } = await shippedItem(new Date());
    await markPtt(pttItem.shipmentId!, "registered");
    await db.update(schema.orderItems).set({ trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" }).where(eq(schema.orderItems.id, pttItem.id));
    await expect(delivery.confirmDeliveryByCustomer(pttOrder, pttItem.id)).rejects.toThrow(/PTT/);
    expect((await reload(pttItem.id)).vendorStatus).toBe("shipped");

    // PTT ön kaydı kabul edilmeden ürün başka kargoyla (Aras) gönderildi:
    // müşteri onayı açık.
    const { orderNumber: otherCarrierOrder, item: otherCarrierItem } = await shippedItem(new Date());
    await markPtt(otherCarrierItem.shipmentId!, "registered");
    await delivery.confirmDeliveryByCustomer(otherCarrierOrder, otherCarrierItem.id);
    expect((await reload(otherCarrierItem.id)).vendorStatus).toBe("delivered");
  });

  it("PTT ön kaydı varken başka kargoyla gönderilen kalemi otomatik onaylar, PTT ile gönderileni bekletir", async () => {
    const now = new Date();
    const { item: aras } = await shippedItem(new Date(now.getTime() - 11 * DAY));
    await markPtt(aras.shipmentId!, "registered");
    const { item: ptt } = await shippedItem(new Date(now.getTime() - 11 * DAY));
    await markPtt(ptt.shipmentId!, "registered");
    await db.update(schema.orderItems).set({ trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" }).where(eq(schema.orderItems.id, ptt.id));

    await delivery.autoConfirmShippedItems(now, { days: 10, maxPages: 100 });

    expect((await reload(aras.id)).vendorStatus).toBe("delivered");
    expect((await reload(ptt.id)).vendorStatus).toBe("shipped");
  });

  it("PTT teslim ettiğinde satıcının kargoya vermediği kalemi PTT kabul anıyla kargoya verip teslim eder", async () => {
    const { item } = await shippedItem(new Date());
    // Satıcı hiç "kargoya verildi" demedi.
    await db
      .update(schema.orderItems)
      .set({ vendorStatus: "processing", shippedAt: null, trackingCarrier: null, trackingNumber: null })
      .where(eq(schema.orderItems.id, item.id));
    const events = [
      { sequence: 1, statusId: "1", description: "KABUL EDİLDİ", location: "ANKARA", date: "05/12/2026 10:00" },
      { sequence: 2, statusId: "9", description: "ALICISINA TESLİM EDİLDİ", location: "İSTANBUL", date: "09/12/2026 14:35" },
    ];
    await markPtt(item.shipmentId!, "delivered", events);

    expect(await delivery.deliverPttShipmentItems(item.shipmentId!, events, new Date("2026-12-15T09:00:00Z")))
      .toEqual({ delivered: 1, skipped: 0 });

    const row = await reload(item.id);
    expect(row.vendorStatus).toBe("delivered");
    expect(row.shippedAt!.toISOString()).toBe("2026-12-05T07:00:00.000Z");
    expect(row.deliveredAt!.toISOString()).toBe("2026-12-09T11:35:00.000Z");
    expect(row.trackingCarrier).toBe("PTT Kargo");
    expect(row.trackingNumber).toBe("2750365698456");
    expect(await earningsFor(item.id)).toHaveLength(1);
  });
});
