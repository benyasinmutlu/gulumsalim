import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

// Durum geçişleri müşteriye e-posta gönderir; entegrasyon testi yalnız
// transaction/outbox semantiğini doğrular, gerçek mail API'si çağrılmaz.
vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

// bkz. muhasebe denetim raporu §8.8 madde 3: outbox'ın gerçek transaction,
// UNIQUE/ON CONFLICT ve SKIP LOCKED davranışı mock'lanmadan doğrulanır.
// outbox-claim.integration.test.ts ile aynı desen: INTEGRATION_DATABASE_URL
// verilirse çalışır (CI'da PostgreSQL 14), verilmezse atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("accounting outbox integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("../orders/order.repository");
  let vendorOrdersService: typeof import("../vendors/vendor-orders.service");
  let vendorOrdersRepo: typeof import("../vendors/vendor-orders.repository");
  let refundsRepo: typeof import("../admin/admin-refunds.repository");
  let payoutsService: typeof import("../admin/admin-payouts.service");
  let outbox: typeof import("./accounting-outbox.repository");
  let events: typeof import("./accounting-events");

  const suffix = Date.now();
  let vendorId: number;
  let productId: number;
  let customerId: number;
  let orderCounter = 0;
  const recipient = {
    fullName: "Muhasebe Test Alıcı",
    phone: "05551112233",
    city: "İstanbul",
    district: "Kadıköy",
    addressLine: "Test Mahallesi Test Sokak No:1",
  };

  async function outboxRows(idempotencyKey: string) {
    return db.select().from(schema.accountingOutbox).where(eq(schema.accountingOutbox.idempotencyKey, idempotencyKey));
  }

  // Tek satıcılı sipariş: lines = kalem toplamları, discount sipariş geneli.
  async function createPaidOrder(lines: string[], discount = "0.00", paidPrices?: string[], pay = true) {
    orderCounter += 1;
    const orderNumber = `ACC-${suffix}-${orderCounter}`;
    const subtotalKurus = lines.reduce((sum, line) => sum + Math.round(Number(line) * 100), 0);
    const subtotal = (subtotalKurus / 100).toFixed(2);
    const total = ((subtotalKurus - Math.round(Number(discount) * 100)) / 100).toFixed(2);
    const { order, items } = await orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal,
      shippingFee: "0.00",
      discountAmount: discount,
      total,
      shippingAddress: recipient,
      items: lines.map((line, index) => ({
        vendorId,
        productId,
        paymentItemRef: `${orderNumber}-${index}`,
        productNameSnapshot: `Muhasebe ürün ${index}`,
        unitPrice: line,
        quantity: 1,
        total: line,
      })),
    });
    if (pay) {
      const paid = await orderRepo.markOrderPaid(
        order.id,
        `pay-${orderNumber}`,
        items.map((item, index) => ({
          orderItemId: item.id,
          paymentTransactionId: `tx-${item.id}`,
          ...(paidPrices?.[index] ? { paidPrice: paidPrices[index] } : {}),
        })),
      );
      expect(paid).toBe(true);
    }
    return { order, items };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("../orders/order.repository");
    vendorOrdersService = await import("../vendors/vendor-orders.service");
    vendorOrdersRepo = await import("../vendors/vendor-orders.repository");
    refundsRepo = await import("../admin/admin-refunds.repository");
    payoutsService = await import("../admin/admin-payouts.service");
    outbox = await import("./accounting-outbox.repository");
    events = await import("./accounting-events");

    // Önceki yerel koşulardan kalan olaylar global claim sorgusuna karışmasın.
    await pool.query("TRUNCATE accounting_external_refs, accounting_outbox");

    const [category] = await db.insert(schema.categories).values({ name: "Muhasebe test", slug: `accounting-test-${suffix}` }).returning();
    const [vendor] = await db
      .insert(schema.vendors)
      .values({
        storeName: "Muhasebe Test",
        storeSlug: `accounting-test-${suffix}`,
        email: `accounting-${suffix}@test.invalid`,
        passwordHash: "test",
        fullName: "Muhasebe Test",
        status: "active",
      })
      .returning();
    vendorId = vendor!.id;
    const [customer] = await db
      .insert(schema.customers)
      .values({ email: `accounting-customer-${suffix}@test.invalid`, fullName: "Muhasebe Test Müşteri" })
      .returning();
    customerId = customer!.id;
    const [product] = await db
      .insert(schema.products)
      .values({
        vendorId,
        categoryId: category!.id,
        name: "Muhasebe Test Ürün",
        slug: `accounting-test-urun-${suffix}`,
        basePrice: "100.00",
        stock: 1000,
        status: "active",
      })
      .returning();
    productId = product!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("markOrderPaid stores paid_at/paid_amount and writes exactly one order.paid event, even on a duplicate callback", async () => {
    const { order, items } = await createPaidOrder(["100.00", "100.00"], "20.00", ["90.00", "90.00"]);

    const [paidOrder] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(paidOrder!.paidAt).not.toBeNull();
    const paidItems = await db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, order.id));
    expect(paidItems.map((item) => item.paidAmount)).toEqual(["90.00", "90.00"]);

    const rows = await outboxRows(`order.paid:${order.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventType: "order.paid", aggregateType: "order", aggregateId: order.id, orderId: order.id, status: "pending" });
    const payload = rows[0]!.payload as { total: string; discountAmount: string; items: Array<{ orderItemId: number; paidAmount: string | null }> };
    expect(payload.total).toBe("180.00");
    expect(payload.discountAmount).toBe("20.00");
    expect(payload.items.map((item) => item.orderItemId)).toEqual(items.map((item) => item.id).sort((a, b) => a - b));
    expect(payload.items.every((item) => item.paidAmount === "90.00")).toBe(true);

    const again = await orderRepo.markOrderPaid(order.id, "pay-again", items.map((item) => ({ orderItemId: item.id, paymentTransactionId: `tx-${item.id}` })));
    expect(again).toBe(false);
    expect(await outboxRows(`order.paid:${order.id}`)).toHaveLength(1);
  });

  it("stamps cancelled_at when a pending order's payment fails and writes no accounting event", async () => {
    const { order } = await createPaidOrder(["100.00"], "0.00", undefined, false);
    expect(await orderRepo.markOrderPaymentFailed(order.id)).toBe(true);
    const items = await db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, order.id));
    expect(items[0]!.cancelledAt).not.toBeNull();
    expect(await outboxRows(`order.paid:${order.id}`)).toHaveLength(0);
  });

  it("rolls the event back together with a failed business transaction", async () => {
    const payoutId = 800_000_000 + (suffix % 1_000_000);
    await expect(
      db.transaction(async (tx) => {
        await outbox.enqueueAccountingEventTx(tx, events.payoutPaidEvent({
          payoutId, vendorId, amount: "50.00", transferReference: null, requestedAt: new Date(), paidAt: new Date(), processedBy: null,
        }));
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await outboxRows(`payout.paid:${payoutId}`)).toHaveLength(0);
  });

  it("claims with a single owner, fences stale workers and keeps per-order ordering", async () => {
    const scope = 900_000_000 + (suffix % 1_000_000);
    await db.transaction(async (tx) => {
      await outbox.enqueueAccountingEventTx(tx, events.orderItemCancelledAfterPaymentEvent({
        orderItemId: scope + 1, orderId: scope, vendorId, quantity: 1, total: "10.00", paidAmount: null, cancelledAt: new Date(), refundId: null,
      }));
      await outbox.enqueueAccountingEventTx(tx, events.refundCompletedEvent({
        refundId: scope + 2, orderItemId: scope + 1, orderId: scope, vendorId, customerId, source: "vendor_cancel", refundedAmount: "10.00",
        amountSource: "provider_response", providerRefundRef: null, providerPaymentId: null, confirmation: "provider_response",
        refundedAt: new Date(), vendorWalletDebit: null,
      }));
      await outbox.enqueueAccountingEventTx(tx, events.payoutPaidEvent({
        payoutId: scope + 3, vendorId, amount: "50.00", transferReference: null, requestedAt: new Date(), paidAt: new Date(), processedBy: null,
      }));
    });
    const [first] = await outboxRows(`order_item.cancelled_after_payment:${scope + 1}`);
    const [second] = await outboxRows(`refund.completed:${scope + 2}`);
    const [payout] = await outboxRows(`payout.paid:${scope + 3}`);
    const mine = new Set([first!.id, second!.id, payout!.id]);

    const [workerA, workerB] = await Promise.all([outbox.claimDueAccountingEvents(100), outbox.claimDueAccountingEvents(100)]);
    const all = [...workerA, ...workerB];
    expect(new Set(all.map((event) => event.id)).size).toBe(all.length);
    const claimedMine = all.filter((event) => mine.has(event.id));
    // Aynı siparişin ikinci olayı, birincisi bitmeden claim edilemez.
    expect(claimedMine.map((event) => event.id).sort((a, b) => a - b)).toEqual([first!.id, payout!.id].sort((a, b) => a - b));

    const claimedFirst = claimedMine.find((event) => event.id === first!.id)!;
    expect(claimedFirst.previousStatus).toBe("pending");
    expect(await outbox.markAccountingEventDone(claimedFirst.id, "stale-worker-token", "test")).toBe(false);
    expect(await outbox.markAccountingEventDone(claimedFirst.id, claimedFirst.claimToken, "test", [
      { entityType: "order_item", entityId: scope + 1, documentKind: "test_document", externalId: `EXT-${suffix}` },
    ])).toBe(true);
    const refs = await db.select().from(schema.accountingExternalRefs).where(eq(schema.accountingExternalRefs.outboxEventId, claimedFirst.id));
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ provider: "test", entityType: "order_item", entityId: scope + 1, externalId: `EXT-${suffix}` });

    const nextWave = await outbox.claimDueAccountingEvents(100);
    const claimedSecond = nextWave.find((event) => event.id === second!.id);
    expect(claimedSecond).toBeDefined();

    // Belirsiz sonuç: bir sonraki claim'de previousStatus ile geri gelir.
    expect(await outbox.markAccountingEventFailure(claimedSecond!.id, claimedSecond!.claimToken, {
      status: "unknown_outcome", error: "TEST_TIMEOUT: zaman aşımı", nextAttemptAt: new Date(Date.now() - 1000),
    })).toBe(true);
    const reclaimed = (await outbox.claimDueAccountingEvents(100)).find((event) => event.id === second!.id);
    expect(reclaimed?.previousStatus).toBe("unknown_outcome");
    expect(reclaimed?.attempts).toBe(1);
  });

  it("vendor cancel of a paid item opens an admin-queue refund obligation and an event in the same transaction", async () => {
    const { order, items } = await createPaidOrder(["100.00"], "10.00", ["90.00"]);
    const item = items[0]!;
    await vendorOrdersService.transitionOrderItemStatus(vendorId, item.id, "cancelled");

    const [cancelled] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, item.id));
    expect(cancelled!.vendorStatus).toBe("cancelled");
    expect(cancelled!.cancelledAt).not.toBeNull();

    const refunds = await db.select().from(schema.orderRefunds).where(eq(schema.orderRefunds.orderItemId, item.id));
    expect(refunds).toHaveLength(1);
    const refund = refunds[0]!;
    expect(refund).toMatchObject({ source: "vendor_cancel", status: "item_received", customerId, vendorId });

    const rows = await outboxRows(`order_item.cancelled_after_payment:${item.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.orderId).toBe(order.id);
    expect((rows[0]!.payload as { refundId: number }).refundId).toBe(refund.id);

    // Admin kuyruğunda görünür ve gönderilecek tutar iyzico'nun tahsil ettiğiyle sınırlıdır (B4).
    const queue = await refundsRepo.listRefunds("item_received");
    const queued = queue.find((row) => row.id === refund.id);
    expect(queued).toMatchObject({ source: "vendor_cancel", total: "100.00", paidAmount: "90.00", refundAmount: "90.00" });

    // Claim istenen tutarı ve conversationId'yi yazar; yeniden açma temizler.
    const claim = await refundsRepo.claimRefundForRelease(refund.id);
    expect(claim).toMatchObject({ refundAmount: "90.00", refundAmountBasis: "paid_amount", refundTarget: { mode: "item", id: `tx-${item.id}` } });
    const [claimedRow] = await db.select().from(schema.orderRefunds).where(eq(schema.orderRefunds.id, refund.id));
    expect(claimedRow).toMatchObject({ status: "refunding", refundedAmount: "90.00", providerRefundRef: claim.conversationId });
    expect(await refundsRepo.resetRefundReleaseClaim(refund.id)).toBe(true);
    const [resetRow] = await db.select().from(schema.orderRefunds).where(eq(schema.orderRefunds.id, refund.id));
    expect(resetRow).toMatchObject({ status: "item_received", refundedAmount: null, providerRefundRef: null });

    // Sağlayıcı başarısından sonra commit tutarı, referansı ve olayı birlikte yazar.
    const secondClaim = await refundsRepo.claimRefundForRelease(refund.id);
    await refundsRepo.commitRefundRelease(refund.id, item.id, vendorId, null, {
      refundedAmount: "90.00", amountSource: "provider_response", providerRefundRef: secondClaim.conversationId, providerPaymentId: `pay-${order.orderNumber}`,
    });
    const [refundedRow] = await db.select().from(schema.orderRefunds).where(eq(schema.orderRefunds.id, refund.id));
    expect(refundedRow).toMatchObject({ status: "refunded", refundedAmount: "90.00", providerRefundRef: secondClaim.conversationId });
    const refundEvents = await outboxRows(`refund.completed:${refund.id}`);
    expect(refundEvents).toHaveLength(1);
    expect(refundEvents[0]!.payload).toMatchObject({ refundedAmount: "90.00", source: "vendor_cancel", orderId: order.id, confirmation: "provider_response" });
  });

  it("manual provider confirmation records the requested amount and the event", async () => {
    const { items } = await createPaidOrder(["100.00"], "0.00", ["100.00"]);
    const item = items[0]!;
    await vendorOrdersService.transitionOrderItemStatus(vendorId, item.id, "cancelled");
    const [refund] = await db.select().from(schema.orderRefunds).where(eq(schema.orderRefunds.orderItemId, item.id));
    await refundsRepo.claimRefundForRelease(refund!.id);
    await refundsRepo.confirmRefundReleaseAfterProviderCheck(refund!.id);
    const rows = await outboxRows(`refund.completed:${refund!.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ refundedAmount: "100.00", amountSource: "requested_amount", confirmation: "manual_provider_check" });
  });

  it("does not open a refund obligation when the cancelled item's order was never paid", async () => {
    const { items } = await createPaidOrder(["100.00"], "0.00", undefined, false);
    const updated = await vendorOrdersRepo.updateVendorOrderItemStatus(vendorId, items[0]!.id, "pending", "cancelled");
    expect(updated).not.toBeNull();
    expect(await db.select().from(schema.orderRefunds).where(eq(schema.orderRefunds.orderItemId, items[0]!.id))).toHaveLength(0);
    expect(await outboxRows(`order_item.cancelled_after_payment:${items[0]!.id}`)).toHaveLength(0);
  });

  it("delivery stamps delivered_at and writes the commission accrual event", async () => {
    const { items } = await createPaidOrder(["149.90"], "0.00", ["149.90"]);
    const item = items[0]!;
    await vendorOrdersService.transitionOrderItemStatus(vendorId, item.id, "processing");
    await vendorOrdersService.transitionOrderItemStatus(vendorId, item.id, "shipped", { carrier: "PTT Kargo", number: `TRK-${suffix}` });
    // Owner kararı (2026-12-15): satıcı teslim işaretleyemez; teslim müşteri
    // onayı/otomatik onay/PTT/admin yolundan (deliverOrderItem) geçer.
    await expect(vendorOrdersService.transitionOrderItemStatus(vendorId, item.id, "delivered"))
      .rejects.toBeInstanceOf(vendorOrdersService.SellerDeliveryNotAllowedError);
    await vendorOrdersService.deliverOrderItem(item.id, { source: "customer" });

    const [delivered] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, item.id));
    expect(delivered!.deliveredAt).not.toBeNull();
    const rows = await outboxRows(`order_item.delivered:${item.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ commissionRate: "10.00", grossAmount: "149.90", commissionAmount: "14.99", netAmount: "134.91", paidAmount: "149.90" });
  });

  it("approvePayout writes payout.paid atomically with the status change", async () => {
    const [payout] = await db.insert(schema.vendorPayouts).values({ vendorId, amount: "50.00" }).returning();
    await payoutsService.approvePayout(payout!.id, 1, `DEKONT-${suffix}`);
    const rows = await outboxRows(`payout.paid:${payout!.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ amount: "50.00", transferReference: `DEKONT-${suffix}`, vendorId });
    await expect(payoutsService.approvePayout(payout!.id, 1, `DEKONT-${suffix}-2`)).rejects.toBeInstanceOf(payoutsService.PayoutAlreadyProcessedError);
    expect(await outboxRows(`payout.paid:${payout!.id}`)).toHaveLength(1);
  });

  it("records an orphaned payment once, never claims it, and lets an admin acknowledge it", async () => {
    const { order } = await createPaidOrder(["100.00"], "0.00", undefined, false);
    await orderRepo.markOrderPaymentFailed(order.id);
    const input = {
      orderId: order.id, orderNumber: order.orderNumber, paymentId: `late-${suffix}`, paidPrice: "100.0", price: "100", orderPaymentStatus: "failed", detectedAt: new Date(),
    };
    expect(await outbox.recordOrphanedPayment(input)).toBe(true);
    expect(await outbox.recordOrphanedPayment(input)).toBe(false);
    const [row] = await outboxRows(`payment.orphaned:${order.id}:late-${suffix}`);
    expect(row).toMatchObject({ status: "needs_review", orderId: order.id });
    expect((row!.payload as { paidPrice: string }).paidPrice).toBe("100.00");

    const claimed = await outbox.claimDueAccountingEvents(100);
    expect(claimed.some((event) => event.id === row!.id)).toBe(false);
    expect(await outbox.countUnreviewedOrphanedPayments()).toBeGreaterThanOrEqual(1);

    const [admin] = await db.insert(schema.adminUsers).values({ username: `accounting-admin-${suffix}`, passwordHash: "test", fullName: "Muhasebe Admin" }).returning();
    const acknowledged = await outbox.acknowledgeAccountingEvent(row!.id, admin!.id, "iyzico panelinden iade edildi");
    expect(acknowledged?.id).toBe(row!.id);
    expect(await outbox.acknowledgeAccountingEvent(row!.id, admin!.id, "ikinci kez")).toBeNull();
    const [reviewed] = await db
      .select()
      .from(schema.accountingOutbox)
      .where(and(eq(schema.accountingOutbox.id, row!.id), eq(schema.accountingOutbox.status, "needs_review")));
    expect(reviewed).toMatchObject({ reviewedBy: admin!.id, reviewNote: "iyzico panelinden iade edildi" });
  });
});
