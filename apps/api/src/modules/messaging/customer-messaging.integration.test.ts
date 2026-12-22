import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";

// Satıcı denetimi I6 + mesaj/soru küçük bulguları: gerçek SQL davranışı
// (satıcı-müşteri ilişkisi, tek taraflı silme, COUNT'un sayıya çevrilmesi,
// soru soran adının maskelenmesi). INTEGRATION_DATABASE_URL verilirse çalışır
// (CI'da PostgreSQL, tüm migration'lar uygulanmış), yoksa atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("customer messaging integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("../orders/order.repository");
  let messaging: typeof import("./customer-messaging.repository");
  let questions: typeof import("../questions/questions.repository");

  const suffix = Date.now();
  let vendorId: number;
  let otherVendorId: number;
  let productId: number;
  let buyerId: number;
  let strangerId: number;
  const recipient = { fullName: "Mesaj Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" };

  async function makePaidOrder(customerId: number) {
    const orderNumber = `MSG-${suffix}-${customerId}`;
    const { order } = await orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal: "100.00",
      shippingFee: "0.00",
      total: "100.00",
      shippingAddress: recipient,
      items: [{
        vendorId, productId, paymentItemRef: `${orderNumber}-1`, productNameSnapshot: "Mesaj ürün",
        unitPrice: "100.00", quantity: 1, total: "100.00",
      }],
    });
    const items = await orderRepo.findOrderItemsForPayment(order.id);
    await orderRepo.markOrderPaid(order.id, `pay-${orderNumber}`, items.map((i) => ({ orderItemId: i.id, paymentTransactionId: `tx-${i.id}`, paidPrice: "100.00" })));
    return order;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("../orders/order.repository");
    messaging = await import("./customer-messaging.repository");
    questions = await import("../questions/questions.repository");

    const [category] = await db.insert(schema.categories).values({ name: "Mesaj test", slug: `mesaj-test-${suffix}` }).returning();
    const [vendor] = await db.insert(schema.vendors).values({
      storeName: "Mesaj Mağaza", storeSlug: `mesaj-${suffix}`, email: `mesaj-vendor-${suffix}@test.invalid`,
      passwordHash: "test", fullName: "Mesaj Satıcı", status: "active",
    }).returning();
    vendorId = vendor!.id;
    const [other] = await db.insert(schema.vendors).values({
      storeName: "Başka Mağaza", storeSlug: `mesaj-baska-${suffix}`, email: `mesaj-other-${suffix}@test.invalid`,
      passwordHash: "test", fullName: "Başka Satıcı", status: "active",
    }).returning();
    otherVendorId = other!.id;
    const [product] = await db.insert(schema.products).values({
      vendorId, categoryId: category!.id, name: "Mesaj Ürün", slug: `mesaj-urun-${suffix}`, basePrice: "100.00", stock: 50, status: "active",
    }).returning();
    productId = product!.id;
    const [buyer] = await db.insert(schema.customers).values({ email: `mesaj-alici-${suffix}@test.invalid`, fullName: "Ayşe Nur Yılmaz" }).returning();
    buyerId = buyer!.id;
    const [stranger] = await db.insert(schema.customers).values({ email: `mesaj-yabanci-${suffix}@test.invalid`, fullName: "Yabancı Kişi" }).returning();
    strangerId = stranger!.id;
    await makePaidOrder(buyerId);
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("I6: a seller may only message customers with a thread or a paid order", async () => {
    expect(await messaging.findVendorCustomerRelationship(vendorId, strangerId)).toEqual({ hasThread: false, hasPaidOrder: false });
    expect(await messaging.findVendorCustomerRelationship(otherVendorId, buyerId)).toEqual({ hasThread: false, hasPaidOrder: false });
    expect(await messaging.findVendorCustomerRelationship(vendorId, buyerId)).toEqual({ hasThread: false, hasPaidOrder: true });

    await messaging.sendMessage(otherVendorId, strangerId, "customer", "Merhaba");
    expect((await messaging.findVendorCustomerRelationship(otherVendorId, strangerId)).hasThread).toBe(true);
  });

  it("I6: seller delete hides the thread only for the seller; unread counts are numbers", async () => {
    await messaging.sendMessage(vendorId, buyerId, "customer", "Kargom nerede?");
    await messaging.sendMessage(vendorId, buyerId, "customer", "Haber bekliyorum");

    const [conversation] = (await messaging.listConversationsForVendor(vendorId)).filter((c) => c.customerId === buyerId);
    expect(conversation!.unreadCount).toBe(2);
    expect(typeof conversation!.unreadCount).toBe("number");
    expect(await messaging.countUnreadCustomerMessagesForVendor(vendorId)).toBe(2);

    await messaging.hideConversationForVendor(vendorId, buyerId);
    expect((await messaging.listConversationsForVendor(vendorId)).some((c) => c.customerId === buyerId)).toBe(false);
    expect(await messaging.listThread(vendorId, buyerId, "vendor")).toHaveLength(0);
    expect(await messaging.countUnreadCustomerMessagesForVendor(vendorId)).toBe(0);

    // Müşterinin kopyası duruyor.
    expect(await messaging.listThread(vendorId, buyerId, "customer")).toHaveLength(2);
    const [customerSide] = (await messaging.listConversationsForCustomer(buyerId)).filter((c) => c.vendorId === vendorId);
    expect(customerSide).toBeDefined();
    expect(typeof customerSide!.unreadCount).toBe("number");

    // Gizli konuşma hâlâ "konuşma var" sayılır (askıdaki satıcı yanıtlayabilir).
    expect((await messaging.findVendorCustomerRelationship(vendorId, buyerId)).hasThread).toBe(true);

    // Müşteri yeniden yazınca yalnız yeni mesaj satıcıya görünür.
    await messaging.sendMessage(vendorId, buyerId, "customer", "Yeni soru");
    const thread = await messaging.listThread(vendorId, buyerId, "vendor");
    expect(thread.map((m) => m.message)).toEqual(["Yeni soru"]);

    const rows = await db.select().from(schema.customerVendorMessages)
      .where(and(eq(schema.customerVendorMessages.vendorId, vendorId), eq(schema.customerVendorMessages.customerId, buyerId)));
    expect(rows).toHaveLength(3);
  });

  it("seller question inbox masks the asker like the public list", async () => {
    const question = await questions.insertQuestion(productId, buyerId, "Bu şal ipek mi?");
    const rows = await questions.listVendorQuestions(vendorId);
    const row = rows.find((q) => q.id === question.id);
    expect(row!.customerName).toBe("Ayşe Y.");

    const owned = await questions.findQuestionOwnedByVendor(vendorId, question.id);
    expect(owned).toMatchObject({ id: question.id, answer: null, customerId: buyerId, productName: "Mesaj Ürün" });
    expect(await questions.findQuestionOwnedByVendor(otherVendorId, question.id)).toBeNull();
  });
});
