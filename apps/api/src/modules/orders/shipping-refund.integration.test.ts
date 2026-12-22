import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

// Ödeme sepeti v2 kargo kalemleri (0101): sipariş + kargo satırı yazımı,
// ödeme eşlemesi, "satıcının son canlı kalemi" kuralıyla kargo iadesi borcu
// (kısmi iptalde açılmaz, idempotent) ve iade commit'inin muhasebe olayı.
// Gerçek SQL (CHECK, UNIQUE, FOR UPDATE) mock'lanmadan doğrulanır.
// INTEGRATION_DATABASE_URL verilirse çalışır (CI'da PostgreSQL 14), yoksa atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("basket v2 shipping refund integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("./order.repository");
  let cancelRepo: typeof import("./customer-cancel.repository");
  let shippingRefunds: typeof import("./shipping-refunds.repository");

  const suffix = Date.now();
  let vendorId: number;
  let productId: number;
  let customerId: number;
  let counter = 0;
  const recipient = { fullName: "Kargo Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" };

  async function makePaidV2Order(itemCount: number) {
    counter += 1;
    const orderNumber = `SHIP-${suffix}-${counter}`;
    const items = Array.from({ length: itemCount }, (_, index) => ({
      vendorId, productId, paymentItemRef: `${orderNumber}-${index}`, productNameSnapshot: "Kargo ürün",
      unitPrice: "100.00", quantity: 1, total: "100.00", campaignDiscount: "0.00", platformDiscount: "5.00",
    }));
    const subtotal = (100 * itemCount).toFixed(2);
    const discount = (5 * itemCount).toFixed(2);
    const total = (100 * itemCount - 5 * itemCount + 59.9).toFixed(2);
    const { order } = await orderRepo.createOrder({
      customerId, orderNumber, subtotal, shippingFee: "59.90", discountAmount: discount, total, shippingAddress: recipient, items,
      paymentBasketVersion: 2,
      shippingCharges: [{ vendorId, amount: "59.90", paymentItemRef: `kargo-${orderNumber}-${vendorId}` }],
    });
    const orderItems = await orderRepo.findOrderItemsForPayment(order.id);
    const charges = await orderRepo.findShippingChargesForPayment(order.id);
    expect(charges).toHaveLength(1);
    await orderRepo.markOrderPaid(
      order.id,
      `pay-${orderNumber}`,
      orderItems.map((item) => ({ orderItemId: item.id, paymentTransactionId: `tx-${item.id}`, paidPrice: "95.00" })),
      charges.map((charge) => ({ shippingChargeId: charge.id, paymentTransactionId: `tx-ship-${charge.id}`, paidPrice: "59.90" })),
    );
    const rows = await db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, order.id));
    return { order, items: rows.sort((a, b) => a.id - b.id), chargeId: charges[0]!.id };
  }

  async function charge(id: number) {
    const [row] = await db.select().from(schema.orderShippingCharges).where(eq(schema.orderShippingCharges.id, id));
    return row!;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("./order.repository");
    cancelRepo = await import("./customer-cancel.repository");
    shippingRefunds = await import("./shipping-refunds.repository");

    const [category] = await db.insert(schema.categories).values({ name: "Kargo test", slug: `kargo-test-${suffix}` }).returning();
    const [vendor] = await db.insert(schema.vendors).values({
      storeName: "Kargo Mağaza", storeSlug: `kargo-${suffix}`, email: `kargo-vendor-${suffix}@test.invalid`,
      passwordHash: "test", fullName: "Kargo Satıcı", status: "active",
    }).returning();
    vendorId = vendor!.id;
    const [product] = await db.insert(schema.products).values({
      vendorId, categoryId: category!.id, name: "Kargo Ürün", slug: `kargo-urun-${suffix}`, basePrice: "100.00", stock: 50, status: "active",
    }).returning();
    productId = product!.id;
    const [customer] = await db.insert(schema.customers).values({ email: `kargo-uye-${suffix}@test.invalid`, fullName: "Kargo Üye" }).returning();
    customerId = customer!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("stores the basket version, net shares and the paid shipping item", async () => {
    const { order, items, chargeId } = await makePaidV2Order(1);
    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(row!.paymentBasketVersion).toBe(2);
    expect(items[0]!.platformDiscount).toBe("5.00");
    expect(items[0]!.paidAmount).toBe("95.00");
    const paidCharge = await charge(chargeId);
    expect(paidCharge).toMatchObject({ amount: "59.90", paidAmount: "59.90", refundStatus: "none" });
    expect(paidCharge.paymentTransactionId).toBe(`tx-ship-${chargeId}`);
    const [paidEvent] = await db.select().from(schema.accountingOutbox).where(and(
      eq(schema.accountingOutbox.orderId, order.id), eq(schema.accountingOutbox.eventType, "order.paid"),
    ));
    expect((paidEvent!.payload as { shippingCharges: unknown[] }).shippingCharges).toHaveLength(1);
  });

  it("refunds shipping only when the vendor's last live item is cancelled, exactly once", async () => {
    const { order, items, chargeId } = await makePaidV2Order(2);

    const partial = await cancelRepo.cancelOrderItemByCustomer(order.orderNumber, items[0]!.id);
    expect(partial.refundAmount).toBe("95.00");
    expect(partial.shippingRefundAmount).toBeNull();
    expect((await charge(chargeId)).refundStatus).toBe("none");

    const last = await cancelRepo.cancelOrderItemByCustomer(order.orderNumber, items[1]!.id);
    expect(last.refundAmount).toBe("95.00");
    expect(last.shippingRefundAmount).toBe("59.90");
    expect((await charge(chargeId)).refundStatus).toBe("pending");

    // İdempotent: tekrar çağrı yeni borç açmaz.
    const again = await db.transaction((tx) => shippingRefunds.markVendorShippingRefundDueTx(tx, order.id, vendorId));
    expect(again).toBeNull();

    const claim = await shippingRefunds.claimShippingRefundForRelease(chargeId);
    expect(claim).toMatchObject({ refundAmount: "59.90", paymentTransactionId: `tx-ship-${chargeId}`, customerId });
    await expect(shippingRefunds.claimShippingRefundForRelease(chargeId)).rejects.toThrow(shippingRefunds.InvalidShippingRefundStateError);
    await shippingRefunds.commitShippingRefundRelease(chargeId, {
      refundedAmount: "59.90", amountSource: "provider_response", providerRefundRef: claim.conversationId, providerPaymentId: `pay-${order.orderNumber}`,
    });
    expect(await charge(chargeId)).toMatchObject({ refundStatus: "refunded", refundedAmount: "59.90" });
    const [event] = await db.select().from(schema.accountingOutbox).where(eq(schema.accountingOutbox.idempotencyKey, `shipping_refund.completed:${chargeId}`));
    expect(event).toMatchObject({ eventType: "shipping_refund.completed", aggregateType: "order_shipping_charge", orderId: order.id, vendorId });
  });

  it("reopens an explicitly failed shipping refund claim and confirms a manually checked one", async () => {
    const { order, items, chargeId } = await makePaidV2Order(1);
    await cancelRepo.cancelOrderItemByCustomer(order.orderNumber, items[0]!.id);
    await shippingRefunds.claimShippingRefundForRelease(chargeId);
    expect(await shippingRefunds.resetShippingRefundClaim(chargeId)).toBe(true);
    expect(await charge(chargeId)).toMatchObject({ refundStatus: "pending", refundedAmount: null, providerRefundRef: null });
    await shippingRefunds.claimShippingRefundForRelease(chargeId);
    await shippingRefunds.confirmShippingRefundAfterProviderCheck(chargeId);
    expect(await charge(chargeId)).toMatchObject({ refundStatus: "refunded", refundedAmount: "59.90" });
  });
});
