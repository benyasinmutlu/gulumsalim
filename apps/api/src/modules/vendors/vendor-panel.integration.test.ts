import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify from "fastify";

// Satıcı paneli denetimi (2026-12-22): rapor/pano satış tanımı, İstanbul
// günü, mağazayı etkileyen kampanyalar, sahibin önizlemesi ve reddedilen
// başvurunun ayırt edilmesi gerçek SQL ile doğrulanır. INTEGRATION_DATABASE_URL
// verilirse çalışır (CI'da PostgreSQL 14), verilmezse atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("vendor panel integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let dashboard: typeof import("./vendor-dashboard.repository");
  let metrics: typeof import("./vendor-sales-metrics");
  let campaignsRepo: typeof import("./vendor-campaigns.repository");
  let vendorRepo: typeof import("./vendor.repository");

  const suffix = Date.now();
  let vendorId: number;
  let otherVendorId: number;
  let customerId: number;
  let productId: number;
  let otherProductId: number;
  let categoryId: number;
  let otherCategoryId: number;
  let counter = 0;

  async function insertVendor(key: string, values: Partial<typeof import("../../db/schema/index").vendors.$inferInsert> = {}) {
    const [vendor] = await db
      .insert(schema.vendors)
      .values({
        storeName: `Panel ${key}`,
        storeSlug: `panel-${key}-${suffix}`,
        email: `panel-${key}-${suffix}@test.invalid`,
        passwordHash: "test",
        fullName: "Panel Test",
        status: "active",
        ...values,
      })
      .returning();
    return vendor!;
  }

  async function order(paymentStatus: "paid" | "pending" | "failed", paidAt: Date | null, items: { total: string; quantity?: number; vendorStatus: "pending" | "processing" | "delivered" | "cancelled" | "refunded" }[]) {
    counter += 1;
    const subtotal = items.reduce((sum, item) => sum + Number(item.total), 0).toFixed(2);
    const [created] = await db
      .insert(schema.orders)
      .values({
        customerId,
        orderNumber: `PANEL-${suffix}-${counter}`,
        status: paymentStatus === "failed" ? "cancelled" : paymentStatus === "paid" ? "processing" : "pending",
        paymentStatus,
        paidAt,
        subtotal,
        shippingFee: "0.00",
        total: subtotal,
        shippingAddress: { fullName: "Panel Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" },
      })
      .returning();
    for (const item of items) {
      const quantity = item.quantity ?? 1;
      await db.insert(schema.orderItems).values({
        orderId: created!.id,
        vendorId,
        productId,
        productNameSnapshot: "Panel ürün",
        unitPrice: (Number(item.total) / quantity).toFixed(2),
        quantity,
        total: item.total,
        vendorStatus: item.vendorStatus,
      });
    }
    return created!;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    dashboard = await import("./vendor-dashboard.repository");
    metrics = await import("./vendor-sales-metrics");
    campaignsRepo = await import("./vendor-campaigns.repository");
    vendorRepo = await import("./vendor.repository");

    const [category] = await db.insert(schema.categories).values({ name: `Panel Şal ${suffix}`, slug: `panel-sal-${suffix}` }).returning();
    const [otherCategory] = await db.insert(schema.categories).values({ name: `Panel Çanta ${suffix}`, slug: `panel-canta-${suffix}` }).returning();
    categoryId = category!.id;
    otherCategoryId = otherCategory!.id;
    vendorId = (await insertVendor("main")).id;
    otherVendorId = (await insertVendor("other")).id;
    const [product] = await db
      .insert(schema.products)
      .values({ vendorId, categoryId, name: "Panel İpek Şal", slug: `panel-ipek-sal-${suffix}`, basePrice: "100.00", stock: 50, status: "active" })
      .returning();
    productId = product!.id;
    const [otherProduct] = await db
      .insert(schema.products)
      .values({ vendorId: otherVendorId, categoryId: otherCategoryId, name: "Panel Çanta", slug: `panel-canta-urun-${suffix}`, basePrice: "100.00", stock: 5, status: "active" })
      .returning();
    otherProductId = otherProduct!.id;
    const [customer] = await db.insert(schema.customers).values({ email: `panel-customer-${suffix}@test.invalid`, fullName: "Panel Müşteri" }).returning();
    customerId = customer!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("counts only paid, non-cancelled, non-refunded items in the dashboard and reports alike", async () => {
    const now = new Date();
    const todayStart = metrics.istanbulDayStart(now);
    const monthStart = metrics.istanbulMonthStart(now);
    // Ödenmiş sipariş: teslim 100 + hazırlanan 2x15; iptal 50 ve iade 70 sayılmaz.
    await order("paid", now, [
      { total: "100.00", vendorStatus: "delivered" },
      { total: "30.00", quantity: 2, vendorStatus: "processing" },
      { total: "50.00", vendorStatus: "cancelled" },
      { total: "70.00", vendorStatus: "refunded" },
    ]);
    // Ödenmemiş/terk edilmiş ve başarısız ödemeli siparişler hiç sayılmaz.
    await order("pending", null, [{ total: "500.00", vendorStatus: "pending" }]);
    await order("failed", null, [{ total: "300.00", vendorStatus: "pending" }]);
    // İstanbul'a göre dün 23:59'da ödenmiş satış: bugüne girmez.
    const yesterdayLate = new Date(todayStart.getTime() - 60_000);
    await order("paid", yesterdayLate, [{ total: "40.00", vendorStatus: "delivered" }]);
    const monthExtra = yesterdayLate.getTime() >= monthStart.getTime() ? 40 : 0;

    const stats = await dashboard.getVendorDashboardStats(vendorId, now);
    expect(Number(stats.todaySales)).toBeCloseTo(130, 2);
    expect(Number(stats.monthSales)).toBeCloseTo(130 + monthExtra, 2);
    expect(stats.totalOrders).toBe(2);

    const series = await dashboard.getVendorSalesTimeSeries(vendorId, now);
    expect(series).toHaveLength(30);
    expect(series.at(-1)).toEqual({ date: metrics.istanbulDayKeys(now, 1)[0], total: "130.00" });
    expect(Number(series.at(-2)!.total)).toBeCloseTo(40, 2);

    const app = Fastify();
    app.decorate("requireVendor", async () => undefined);
    app.addHook("onRequest", (request, _reply, done) => {
      (request as unknown as { session: { vendorId: number } }).session = { vendorId };
      done();
    });
    await app.register((await import("./vendor-reports.routes")).default);
    const response = await app.inject({ method: "GET", url: "/vendor/reports" });
    await app.close();
    expect(response.statusCode).toBe(200);
    const report = response.json();
    expect(Number(report.totalRevenue)).toBeCloseTo(170, 2);
    expect(Number(report.monthRevenue)).toBeCloseTo(130 + monthExtra, 2);
    expect(report.totalOrders).toBe(2);
    expect(report.totalQuantity).toBe(4);
    expect(report.topProducts[0]).toMatchObject({ productId, totalQuantity: 4 });
    expect(Number(report.monthlySales.at(-1).total)).toBeCloseTo(130 + monthExtra, 2);
  });

  it("lists active and upcoming campaigns that touch the seller's products, and nothing else", async () => {
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;
    const rows = await db
      .insert(schema.campaigns)
      .values([
        { name: `Panel tümü ${suffix}`, type: "percent", scope: "all", value: "5.00", fundedBy: "platform" },
        { name: `Panel mağaza yaklaşan ${suffix}`, type: "percent", scope: "vendor", scopeId: vendorId, value: "20.00", fundedBy: "vendor", startsAt: new Date(now.getTime() + 2 * day), endsAt: new Date(now.getTime() + 9 * day) },
        { name: `Panel başka mağaza ${suffix}`, type: "percent", scope: "vendor", scopeId: otherVendorId, value: "15.00", fundedBy: "vendor" },
        { name: `Panel kategori ${suffix}`, type: "free_shipping", scope: "category", scopeId: categoryId, value: "0.00", fundedBy: "vendor" },
        { name: `Panel başka kategori ${suffix}`, type: "percent", scope: "category", scopeId: otherCategoryId, value: "10.00" },
        { name: `Panel ürün ${suffix}`, type: "percent", scope: "product", scopeId: productId, value: "30.00", fundedBy: "vendor", minOrderAmount: "200.00" },
        { name: `Panel başka ürün ${suffix}`, type: "percent", scope: "product", scopeId: otherProductId, value: "30.00" },
        { name: `Panel bitmiş ${suffix}`, type: "percent", scope: "vendor", scopeId: vendorId, value: "10.00", startsAt: new Date(now.getTime() - 5 * day), endsAt: new Date(now.getTime() - day) },
        { name: `Panel pasif ${suffix}`, type: "percent", scope: "vendor", scopeId: vendorId, value: "10.00", isActive: false },
      ])
      .returning({ id: schema.campaigns.id, name: schema.campaigns.name });
    const idOf = (label: string) => rows.find((row) => row.name === `Panel ${label} ${suffix}`)!.id;
    const mine = new Set(rows.map((row) => row.id));

    const listed = (await campaignsRepo.listVendorAffectingCampaigns(vendorId, now)).filter((c) => mine.has(c.id));
    expect(listed.map((c) => c.id).sort((a, b) => a - b)).toEqual(
      [idOf("tümü"), idOf("mağaza yaklaşan"), idOf("kategori"), idOf("ürün")].sort((a, b) => a - b),
    );
    const byId = new Map(listed.map((c) => [c.id, c]));
    expect(byId.get(idOf("mağaza yaklaşan"))).toMatchObject({ state: "upcoming", fundedBy: "vendor", value: 20, activeProductCount: 1 });
    expect(byId.get(idOf("tümü"))).toMatchObject({ state: "active", fundedBy: "platform", scopeLabel: null });
    expect(byId.get(idOf("kategori"))).toMatchObject({ type: "free_shipping", scopeLabel: `Panel Şal ${suffix}`, activeProductCount: 1 });
    expect(byId.get(idOf("ürün"))).toMatchObject({ scopeLabel: "Panel İpek Şal", minOrderAmount: 200 });
  });

  it("shows a pending store only to its owner and never a banned one", async () => {
    const pending = await insertVendor("pending", { status: "pending" });
    const banned = await insertVendor("banned", { status: "banned" });
    expect(await vendorRepo.findActiveVendorBySlugPublic(pending.storeSlug)).toBeNull();
    expect(await vendorRepo.findActiveVendorBySlugPublic(pending.storeSlug, otherVendorId)).toBeNull();
    expect(await vendorRepo.findActiveVendorBySlugPublic(pending.storeSlug, pending.id)).toMatchObject({ id: pending.id, status: "pending" });
    expect(await vendorRepo.findActiveVendorBySlugPublic(banned.storeSlug, banned.id)).toBeNull();
    expect(await vendorRepo.findActiveVendorBySlugPublic(`panel-main-${suffix}`)).toMatchObject({ id: vendorId, status: "active" });
  });

  it("tells a rejected application from a banned seller", async () => {
    const rejected = await insertVendor("rejected-app", { status: "banned" });
    expect(await vendorRepo.wasVendorEverApproved(rejected.id)).toBe(false);
    await db.insert(schema.vendorNotifications).values({ vendorId: rejected.id, type: "membership_approved", title: "Üyeliğiniz Onaylandı" });
    expect(await vendorRepo.wasVendorEverApproved(rejected.id)).toBe(true);

    const individual = await insertVendor("individual-banned", { status: "banned", vendorType: "individual" });
    expect(await vendorRepo.wasVendorEverApproved(individual.id)).toBe(true);
    // Satış geçmişi de onay izidir.
    expect(await vendorRepo.wasVendorEverApproved(vendorId)).toBe(true);
  });
});
