import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

// bkz. satın alma denetimi PF-1 takibi, PF-8, PF-12, PF-14 ve listeleme
// denetimi PL-26: gerçek SQL davranışı (NOT EXISTS, COALESCE, lower(email),
// FOR UPDATE) mock'lanmadan doğrulanır. Diğer entegrasyon testleriyle aynı
// desen: INTEGRATION_DATABASE_URL verilirse çalışır (CI'da PostgreSQL 14,
// 0078 dahil migration'lar uygulanmış), verilmezse atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("purchase tail integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("./order.repository");
  let authRepo: typeof import("../auth/auth.repository");
  let vendorProductsRepo: typeof import("../vendors/vendor-products.repository");
  let outbox: typeof import("../accounting/accounting-outbox.repository");

  const suffix = Date.now();
  let vendorId: number;
  let productId: number;
  let variantId: number;
  let customerId: number;
  let orderCounter = 0;
  const recipient = {
    fullName: "Tail Test Alıcı",
    phone: "05551112233",
    city: "İstanbul",
    district: "Kadıköy",
    addressLine: "Test Mahallesi Test Sokak No:1",
  };

  async function makeOrder(extra: Partial<Parameters<typeof orderRepo.createOrder>[0]> = {}, variantLabel?: string) {
    orderCounter += 1;
    const orderNumber = `TAIL-${suffix}-${orderCounter}`;
    return orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal: "100.00",
      shippingFee: "0.00",
      total: "100.00",
      shippingAddress: recipient,
      items: [{
        vendorId,
        productId,
        variantId,
        paymentItemRef: `${orderNumber}-1`,
        productNameSnapshot: "Tail ürün",
        ...(variantLabel ? { variantLabel } : {}),
        unitPrice: "100.00",
        quantity: 1,
        total: "100.00",
      }],
      ...extra,
    });
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("./order.repository");
    authRepo = await import("../auth/auth.repository");
    vendorProductsRepo = await import("../vendors/vendor-products.repository");
    outbox = await import("../accounting/accounting-outbox.repository");

    const [category] = await db.insert(schema.categories).values({ name: "Tail test", slug: `tail-test-${suffix}` }).returning();
    const [vendor] = await db
      .insert(schema.vendors)
      .values({
        storeName: "Tail Test Mağaza",
        storeSlug: `tail-test-${suffix}`,
        email: `tail-vendor-${suffix}@test.invalid`,
        passwordHash: "test",
        fullName: "Tail Test Satıcı",
        status: "active",
      })
      .returning();
    vendorId = vendor!.id;
    const [product] = await db
      .insert(schema.products)
      .values({ vendorId, categoryId: category!.id, name: "Tail Test Ürün", slug: `tail-test-urun-${suffix}`, basePrice: "100.00", stock: 50, status: "active" })
      .returning();
    productId = product!.id;
    const [variant] = await db
      .insert(schema.productVariants)
      .values({ productId, sku: `TAIL-${suffix}-M`, size: "M", color: "Siyah", stock: 50 })
      .returning();
    variantId = variant!.id;
    const [customer] = await db
      .insert(schema.customers)
      .values({ email: `tail-customer-${suffix}@test.invalid`, fullName: "Tail Test Müşteri" })
      .returning();
    customerId = customer!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("snapshots pack contents without reserving unpaid stock", async () => {
    const [packageProduct] = await db.insert(schema.products).values({
      vendorId, categoryId: (await db.select({ categoryId: schema.products.categoryId })
        .from(schema.products).where(eq(schema.products.id, productId)))[0]!.categoryId,
      name: "Paket stok testi", slug: `package-stock-${suffix}`, basePrice: "300.00",
      packageUnits: 3, stock: 5, status: "active",
    }).returning();
    const id = packageProduct!.id;
    const created = await orderRepo.createOrder({
      customerId, orderNumber: `TAIL-PACKAGE-${suffix}`, subtotal: "600.00", shippingFee: "0.00", total: "600.00",
      shippingAddress: recipient,
      items: [{ vendorId, productId: id, paymentItemRef: `TAIL-PACKAGE-${suffix}-1`,
        productNameSnapshot: "Paket stok testi", packageUnits: 3, unitPrice: "300.00", quantity: 2, total: "600.00" }],
    });
    expect(created.items[0]).toMatchObject({ packageUnits: 3, quantity: 2, total: "600.00" });
    const stock = async () => (await db.select({ stock: schema.products.stock })
      .from(schema.products).where(eq(schema.products.id, id)))[0]?.stock;
    expect(await stock()).toBe(5);
    await expect(db.update(schema.products).set({ packageUnits: 4 }).where(eq(schema.products.id, id))).rejects.toThrow();
    await orderRepo.markOrderPaymentFailed(created.order.id);
    expect(await stock()).toBe(5);
  });

  it.each(["success","timeout","retry"])("concurrent last item captures and compensation %s", async mode => {
    const [single] = await db.insert(schema.products).values({
      vendorId, categoryId: (await db.select().from(schema.products).where(eq(schema.products.id,productId)))[0]!.categoryId,
      name:"Son ürün",slug:"last-"+mode+suffix,basePrice:"100.00",stock:1,status:"active",isSecondHand:true,
    }).returning();
    const id=single!.id;
    const pending=await Promise.all([1,2,3].map(n=>makeOrder({items:[{
      productId:id,vendorId,unitPrice:"100.00",quantity:1,total:"100.00",
      paymentItemRef:"last-"+mode+suffix+"-"+n,productNameSnapshot:"Son ürün",
    }]})));
    const stock=async()=>(await db.select().from(schema.products).where(eq(schema.products.id,id)))[0]!.stock;
    expect(await stock()).toBe(1);
    await orderRepo.markOrderPaymentFailed(pending[2]!.order.id);
    expect(await stock()).toBe(1);
    const pay=(n:number)=>orderRepo.markOrderPaid(pending[n]!.order.id,"p-"+mode+suffix+"-"+n,[
      {orderItemId:pending[n]!.items[0]!.id,paymentTransactionId:"t-"+mode+suffix+"-"+n,paidPrice:"100.00"}]);
    const results=await Promise.all([pay(0),pay(1)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await pay(0)).toBe(false);
    expect(await pay(1)).toBe(false);
    expect(await stock()).toBe(0);
    const loser=pending[results.indexOf(false)]!.order.id;
    expect(await db.select().from(schema.shipments).where(eq(schema.shipments.orderId,loser))).toHaveLength(0);
    const events=await db.select().from(schema.accountingOutbox).where(eq(schema.accountingOutbox.orderId,loser));
    expect(events).toMatchObject([{eventType:"payment.orphaned",status:"needs_review"}]);
    const {compensateStockConflict} = await import("./stock-refund");
    const {createHmac} = await import("node:crypto");
    const {env} = await import("../../config/env");
    let calls = 0;
    const run = () => compensateStockConflict("127.0.0.1",async ({paymentId,price,conversationId})=>{
      calls++;
      if(mode==="timeout") throw new Error("timeout");
      const signature=createHmac("sha256",env.IYZICO_SECRET_KEY)
        .update([paymentId,"100","TRY",conversationId].join(":")).digest("hex");
      return {paymentId,price,currency:"TRY",conversationId,signature,
        status:mode==="retry" && calls===1?"failure":"success",retryable:true};
    },loser);
    const attempts=await Promise.all([run(),run(),run()]);
    expect(attempts.filter(r=>r==="idle")).toHaveLength(2);
    expect(calls).toBe(1);
    expect(await run()).toBe("idle");
    if(mode==="retry"){
      await db.update(schema.accountingOutbox).set({nextAttemptAt:new Date(0)})
        .where(eq(schema.accountingOutbox.orderId,loser));
      expect(await run()).toBe("confirmed");
      expect(calls).toBe(2);
    }
    expect(await run()).toBe("idle");
    const [after]=await db.select().from(schema.orders).where(eq(schema.orders.id,loser));
    expect(after?.paymentStatus).toBe(mode==="timeout"?"failed":"refunded");
    expect(await stock()).toBe(0);

  });

  it("PF-12: keeps the purchase-time variant label after the variant is renamed", async () => {
    const { order: withSnapshot } = await makeOrder({}, "M / Siyah");
    const { order: legacy } = await makeOrder();
    await db.update(schema.productVariants).set({ size: "L" }).where(eq(schema.productVariants.id, variantId));

    const [snapshotItem] = await orderRepo.findOrderItemsForDetail(withSnapshot.id);
    const [legacyItem] = await orderRepo.findOrderItemsForDetail(legacy.id);
    expect(snapshotItem!.variantLabel).toBe("M / Siyah");
    // 0078 öncesi kalem: canlı varyanta düşer.
    expect(legacyItem!.variantLabel).toBe("L / Siyah");
  });

  it("PF-8: stores acceptance IP/User-Agent but keeps them out of the customer view", async () => {
    const { order } = await makeOrder({ contractAcceptedIp: "203.0.113.7", contractAcceptedUserAgent: "Mozilla/5.0 test" });
    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(row!.contractAcceptedIp).toBe("203.0.113.7");
    expect(row!.contractAcceptedUserAgent).toBe("Mozilla/5.0 test");

    const view = await orderRepo.findOrderByNumber(order.orderNumber, customerId);
    expect(view).not.toBeNull();
    expect(view).not.toHaveProperty("contractAcceptedIp");
    expect(view).not.toHaveProperty("contractAcceptedUserAgent");
    expect(view).not.toHaveProperty("contractSnapshot");
  });

  it("PF-1: lists recently failed orders with a form and no orphan event yet", async () => {
    const { order: candidate } = await makeOrder();
    const { order: alreadyFlagged } = await makeOrder();
    const { order: noForm } = await makeOrder();
    await db.update(schema.orders).set({ paymentRef: `tok-${suffix}-a`, paymentStatus: "failed" }).where(eq(schema.orders.id, candidate.id));
    await db.update(schema.orders).set({ paymentRef: `tok-${suffix}-b`, paymentStatus: "failed" }).where(eq(schema.orders.id, alreadyFlagged.id));
    await db.update(schema.orders).set({ paymentStatus: "failed" }).where(eq(schema.orders.id, noForm.id));
    await outbox.recordOrphanedPayment({
      orderId: alreadyFlagged.id,
      orderNumber: alreadyFlagged.orderNumber,
      paymentId: `pay-${suffix}`,
      paidPrice: "100.00",
      price: "100.00",
      orderPaymentStatus: "failed",
      detectedAt: new Date(),
      detectedBy: "postmortem",
      verified: true,
    });

    const later = Date.now() + 60 * 60 * 1000;
    const rows = await orderRepo.findRecentlyFailedOrdersForPaymentCheck({ minAgeMs: 40 * 60 * 1000, windowMs: 24 * 60 * 60 * 1000, limit: 500 }, later);
    const ids = rows.map((row) => row.id);
    expect(ids).toContain(candidate.id);
    expect(ids).not.toContain(alreadyFlagged.id);
    expect(ids).not.toContain(noForm.id);

    // Çok yeni sipariş (minAge dolmadı) listelenmez.
    const early = await orderRepo.findRecentlyFailedOrdersForPaymentCheck({ minAgeMs: 40 * 60 * 1000, windowMs: 24 * 60 * 60 * 1000, limit: 500 });
    expect(early.map((row) => row.id)).not.toContain(candidate.id);
  });

  it("PF-14: finds legacy mixed-case e-mails, preferring an exact match", async () => {
    const mixed = `Tail.Mixed-${suffix}@Test.Invalid`;
    const [legacy] = await db.insert(schema.customers).values({ email: mixed, fullName: "Eski Hesap" }).returning();
    expect((await authRepo.findCustomerByEmail(mixed.toLowerCase()))?.id).toBe(legacy!.id);
    expect((await authRepo.findCustomerByEmail(`  ${mixed.toUpperCase()} `))?.id).toBe(legacy!.id);

    const [lower] = await db.insert(schema.customers).values({ email: mixed.toLowerCase(), fullName: "Yeni Hesap" }).returning();
    expect((await authRepo.findCustomerByEmail(mixed.toLowerCase()))?.id).toBe(lower!.id);
    // Birebir eşleşme yoksa en eski satır.
    expect((await authRepo.findCustomerByEmail(mixed.toUpperCase()))?.id).toBe(legacy!.id);

    const created = await authRepo.createGuestCustomer({ email: `  Tail.Guest-${suffix}@Test.Invalid `, passwordHash: "x", fullName: "Misafir" });
    expect(created.email).toBe(`tail.guest-${suffix}@test.invalid`);
  });

  it("PL-26: concurrent uploads never exceed the 8-image cap", async () => {
    const [product] = await db
      .insert(schema.products)
      .values({ vendorId, categoryId: (await db.select().from(schema.products).where(eq(schema.products.id, productId)))[0]!.categoryId, name: "Tail Görsel", slug: `tail-gorsel-${suffix}`, basePrice: "100.00", stock: 1, status: "draft" })
      .returning();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => vendorProductsRepo.insertProductImageWithinCap(product!.id, `/uploads/tail-${suffix}-${i}.webp`)),
    );
    expect(results.filter(Boolean)).toHaveLength(8);
    const images = await db.select().from(schema.productImages).where(eq(schema.productImages.productId, product!.id));
    expect(images).toHaveLength(8);
    expect(images.filter((image) => image.isPrimary)).toHaveLength(1);
  });
});
