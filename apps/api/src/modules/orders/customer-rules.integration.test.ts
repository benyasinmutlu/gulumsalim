import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

// Müşteri kuralları (PF-9 müşteri iptali, PF-10 cayma süresi, %5 ödül kuponu,
// üyelere özel kupon): gerçek SQL davranışı (FOR UPDATE, CHECK, UNIQUE,
// NOT EXISTS) mock'lanmadan doğrulanır. INTEGRATION_DATABASE_URL verilirse
// çalışır (CI'da PostgreSQL 14, tüm migration'lar uygulanmış), yoksa atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("customer rules integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("./order.repository");
  let cancelRepo: typeof import("./customer-cancel.repository");
  let refundRepo: typeof import("./customer-refunds.repository");
  let couponService: typeof import("./coupon.service");
  let reward: typeof import("./reward-coupon");
  let contractCopy: typeof import("./contract-copy");

  const suffix = Date.now();
  let vendorId: number;
  let productId: number;
  let cosmeticProductId: number;
  let memberId: number;
  let guestId: number;
  let counter = 0;
  const recipient = { fullName: "Kural Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" };

  async function makePaidOrder(customerId: number, product = productId) {
    counter += 1;
    const orderNumber = `RULE-${suffix}-${counter}`;
    const { order } = await orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal: "100.00",
      shippingFee: "0.00",
      total: "100.00",
      shippingAddress: recipient,
      items: [{
        vendorId, productId: product, paymentItemRef: `${orderNumber}-1`, productNameSnapshot: "Kural ürün",
        unitPrice: "100.00", quantity: 1, total: "100.00",
      }],
    });
    const items = await orderRepo.findOrderItemsForPayment(order.id);
    await orderRepo.markOrderPaid(order.id, `pay-${orderNumber}`, items.map((i) => ({ orderItemId: i.id, paymentTransactionId: `tx-${i.id}`, paidPrice: "100.00" })));
    const [item] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, order.id));
    return { order, item: item! };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("./order.repository");
    cancelRepo = await import("./customer-cancel.repository");
    refundRepo = await import("./customer-refunds.repository");
    couponService = await import("./coupon.service");
    reward = await import("./reward-coupon");
    contractCopy = await import("./contract-copy");

    const [category] = await db.insert(schema.categories).values({ name: "Kural test", slug: `kural-test-${suffix}` }).returning();
    let [kozmetik] = await db.select().from(schema.categories).where(eq(schema.categories.slug, "kozmetik"));
    if (!kozmetik) [kozmetik] = await db.insert(schema.categories).values({ name: "Kozmetik", slug: "kozmetik" }).returning();
    const [vendor] = await db.insert(schema.vendors).values({
      storeName: "Kural Mağaza", storeSlug: `kural-${suffix}`, email: `kural-vendor-${suffix}@test.invalid`,
      passwordHash: "test", fullName: "Kural Satıcı", status: "active",
    }).returning();
    vendorId = vendor!.id;
    const [product] = await db.insert(schema.products).values({
      vendorId, categoryId: category!.id, name: "Kural Ürün", slug: `kural-urun-${suffix}`, basePrice: "100.00", stock: 50, status: "active",
    }).returning();
    productId = product!.id;
    const [cosmetic] = await db.insert(schema.products).values({
      vendorId, categoryId: kozmetik!.id, name: "Kural Ruj", slug: `kural-ruj-${suffix}`, basePrice: "100.00", stock: 50, status: "active",
    }).returning();
    cosmeticProductId = cosmetic!.id;
    const [member] = await db.insert(schema.customers).values({ email: `kural-uye-${suffix}@test.invalid`, fullName: "Kural Üye" }).returning();
    memberId = member!.id;
    const [guest] = await db.insert(schema.customers).values({ email: `kural-misafir-${suffix}@test.invalid`, fullName: "Kural Misafir", isGuest: true }).returning();
    guestId = guest!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("PF-9: customer cancel restores stock and opens a customer_cancel refund", async () => {
    const { order, item } = await makePaidOrder(memberId);
    const [before] = await db.select({ stock: schema.products.stock }).from(schema.products).where(eq(schema.products.id, productId));
    const result = await cancelRepo.cancelOrderItemByCustomer(order.orderNumber, item.id);
    expect(result.item.vendorStatus).toBe("cancelled");
    const [after] = await db.select({ stock: schema.products.stock }).from(schema.products).where(eq(schema.products.id, productId));
    expect(after!.stock).toBe(before!.stock + 1);
    const [refund] = await db.select().from(schema.orderRefunds).where(eq(schema.orderRefunds.orderItemId, item.id));
    expect(refund).toMatchObject({ source: "customer_cancel", status: "item_received" });
    const events = await db.select().from(schema.accountingOutbox)
      .where(eq(schema.accountingOutbox.eventType, "order_item.cancelled_after_payment"));
    const event = events.find((e) => (e.payload as { orderItemId: number }).orderItemId === item.id);
    expect((event!.payload as { cancelledBy: string }).cancelledBy).toBe("customer");
    await expect(cancelRepo.cancelOrderItemByCustomer(order.orderNumber, item.id)).rejects.toThrow(cancelRepo.CustomerCancelNotAllowedError);
  });

  it("PF-9: refuses shipped items and items of another order", async () => {
    const { order, item } = await makePaidOrder(memberId);
    const other = await makePaidOrder(memberId);
    await expect(cancelRepo.cancelOrderItemByCustomer(other.order.orderNumber, item.id)).rejects.toThrow(cancelRepo.CustomerCancelItemNotFoundError);
    await db.update(schema.orderItems).set({ vendorStatus: "shipped" }).where(eq(schema.orderItems.id, item.id));
    await expect(cancelRepo.cancelOrderItemByCustomer(order.orderNumber, item.id)).rejects.toThrow(cancelRepo.CustomerCancelNotAllowedError);
  });

  it("PF-10: refund requests close 14 days after delivery and never open for kozmetik", async () => {
    const fresh = await makePaidOrder(memberId);
    const old = await makePaidOrder(memberId);
    const cosmetic = await makePaidOrder(memberId, cosmeticProductId);
    const now = Date.now();
    await db.update(schema.orderItems).set({ vendorStatus: "delivered", deliveredAt: new Date(now - 2 * 86_400_000) }).where(eq(schema.orderItems.id, fresh.item.id));
    await db.update(schema.orderItems).set({ vendorStatus: "delivered", deliveredAt: new Date(now - 15 * 86_400_000) }).where(eq(schema.orderItems.id, old.item.id));
    await db.update(schema.orderItems).set({ vendorStatus: "delivered", deliveredAt: new Date(now) }).where(eq(schema.orderItems.id, cosmetic.item.id));
    await expect(refundRepo.createCustomerRefundRequest(memberId, fresh.item.id, "Beden uymadı, iade etmek istiyorum")).resolves.toBeTruthy();
    await expect(refundRepo.createCustomerRefundRequest(memberId, old.item.id, "Beden uymadı, iade etmek istiyorum"))
      .rejects.toMatchObject({ reason: "expired" });
    await expect(refundRepo.createCustomerRefundRequest(memberId, cosmetic.item.id, "Rengi uymadı, iade etmek istiyorum"))
      .rejects.toMatchObject({ reason: "exempt_category" });
  });

  it("issues one 5% reward coupon per paid member order, none for guests", async () => {
    const { order } = await makePaidOrder(memberId);
    const issued = await db.select().from(schema.coupons).where(eq(schema.coupons.sourceOrderId, order.id));
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({ type: "percent", value: "5.00", customerId: memberId, maxUsesTotal: 1, endsAt: null });
    // Aynı geçiş tekrar denense de ikinci kupon oluşmaz.
    await db.transaction((tx) => reward.issueRewardCouponTx(tx, order.id, memberId));
    expect(await db.select().from(schema.coupons).where(eq(schema.coupons.sourceOrderId, order.id))).toHaveLength(1);

    const guestOrder = await makePaidOrder(guestId);
    expect(await db.select().from(schema.coupons).where(eq(schema.coupons.sourceOrderId, guestOrder.order.id))).toHaveLength(0);
  });

  it("reward coupon is personal, members-only and dies with a fully cancelled source order", async () => {
    const { order, item } = await makePaidOrder(memberId);
    const [coupon] = await db.select().from(schema.coupons).where(eq(schema.coupons.sourceOrderId, order.id));
    await expect(couponService.validateAndComputeDiscount(coupon!.code, memberId, 200)).resolves.toMatchObject({ discountAmount: 10 });
    await expect(couponService.validateAndComputeDiscount(coupon!.code, guestId, 200)).rejects.toThrow(couponService.CouponMembersOnlyError);
    const [otherMember] = await db.insert(schema.customers).values({ email: `kural-uye2-${suffix}@test.invalid`, fullName: "Kural Üye 2" }).returning();
    await expect(couponService.validateAndComputeDiscount(coupon!.code, otherMember!.id, 200)).rejects.toThrow(couponService.CouponNotFoundError);
    expect((await reward.listCustomerActiveCoupons(memberId)).map((c) => c.code)).toContain(coupon!.code);

    await cancelRepo.cancelOrderItemByCustomer(order.orderNumber, item.id);
    expect((await reward.listCustomerActiveCoupons(memberId)).map((c) => c.code)).not.toContain(coupon!.code);
    await expect(couponService.validateAndComputeDiscount(coupon!.code, memberId, 200)).rejects.toThrow(couponService.CouponNotFoundError);
    const [revoked] = await db.select().from(schema.coupons).where(eq(schema.coupons.id, coupon!.id));
    expect(revoked!.isActive).toBe(false);
  });

  it("PF-8: stores the buyer copy next to the full snapshot and serves the copy", async () => {
    counter += 1;
    const orderNumber = `RULE-${suffix}-${counter}`;
    await orderRepo.createOrder({
      customerId: memberId, orderNumber, subtotal: "100.00", shippingFee: "0.00", total: "100.00", shippingAddress: recipient,
      items: [{ vendorId, productId, paymentItemRef: `${orderNumber}-1`, productNameSnapshot: "Kural ürün", unitPrice: "100.00", quantity: 1, total: "100.00" }],
      contractSnapshot: "<p>Vergi No / MERSİS No: 10000000146</p>",
      contractBuyerCopy: "<p>Vergi No / MERSİS No: 100******46</p>",
    });
    const copy = await contractCopy.findBuyerContractCopy(orderNumber);
    expect(copy).toEqual({ customerId: memberId, html: "<p>Vergi No / MERSİS No: 100******46</p>" });
    expect(await contractCopy.findBuyerContractCopy(`${orderNumber}-yok`)).toBeNull();
  });
});
