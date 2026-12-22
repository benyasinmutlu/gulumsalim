import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";

vi.mock("../../lib/mailer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mailer")>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

// Hakediş kuralları (0079): escrow serbest bırakma, kesinti mahsubu, dönemsel
// ödeme, geç kargo cezasının tekilliği. Gerçek SQL davranışı (kısmi benzersiz
// indeks, FOR UPDATE SKIP LOCKED, NOT EXISTS) doğrulanır. INTEGRATION_DATABASE_URL
// verilirse çalışır (CI'da PostgreSQL 14), verilmezse atlanır.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("money rules integration", () => {
  let db: (typeof import("../../db/client"))["db"];
  let pool: (typeof import("../../db/client"))["pool"];
  let schema: typeof import("../../db/schema/index");
  let orderRepo: typeof import("../orders/order.repository");
  let escrow: typeof import("./vendor-escrow");
  let adjustments: typeof import("./vendor-adjustments");
  let cycle: typeof import("./vendor-payout-cycle");
  let latePenalty: typeof import("./late-shipment-penalty");
  let vendorOrders: typeof import("./vendor-orders.service");
  let finance: typeof import("./vendor-finance.service");

  const suffix = Date.now();
  let vendorId: number;
  let productId: number;
  let customerId: number;
  let categoryId: number;
  let counter = 0;

  async function paidItem(total: string, paidAt: Date) {
    counter += 1;
    const orderNumber = `MONEY-${suffix}-${counter}`;
    const { order, items } = await orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal: total,
      shippingFee: "0.00",
      total,
      shippingAddress: { fullName: "Money Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" },
      items: [{ vendorId, productId, paymentItemRef: `${orderNumber}-1`, productNameSnapshot: "Money ürün", unitPrice: total, quantity: 1, total }],
    });
    await db.update(schema.orders).set({ paymentStatus: "paid", paidAt }).where(eq(schema.orders.id, order.id));
    return { order, item: items[0]! };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ db, pool } = await import("../../db/client"));
    schema = await import("../../db/schema/index");
    orderRepo = await import("../orders/order.repository");
    escrow = await import("./vendor-escrow");
    adjustments = await import("./vendor-adjustments");
    cycle = await import("./vendor-payout-cycle");
    latePenalty = await import("./late-shipment-penalty");
    vendorOrders = await import("./vendor-orders.service");
    finance = await import("./vendor-finance.service");

    const [category] = await db.insert(schema.categories).values({ name: "Money test", slug: `money-test-${suffix}` }).returning();
    categoryId = category!.id;
    const [vendor] = await db
      .insert(schema.vendors)
      .values({
        storeName: "Money Test Mağaza",
        storeSlug: `money-test-${suffix}`,
        email: `money-vendor-${suffix}@test.invalid`,
        passwordHash: "test",
        fullName: "Money Test Satıcı",
        status: "active",
        bankIban: "TR330006100519786457841326",
        bankAccountHolder: "Money Test Satıcı",
      })
      .returning();
    vendorId = vendor!.id;
    const [product] = await db
      .insert(schema.products)
      .values({ vendorId, categoryId: category!.id, name: "Money Test Ürün", slug: `money-test-urun-${suffix}`, basePrice: "200.00", stock: 50, status: "active" })
      .returning();
    productId = product!.id;
    const [customer] = await db
      .insert(schema.customers)
      .values({ email: `money-customer-${suffix}@test.invalid`, fullName: "Money Test Müşteri" })
      .returning();
    customerId = customer!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("releases an earning only after delivery + 14 days and without an open refund", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000);
    const recent = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    const { item: releasable } = await paidItem("200.00", old);
    const { item: tooRecent } = await paidItem("200.00", old);
    const { item: disputed } = await paidItem("200.00", old);
    // Teslim edilen kalem zamanında kargoya verilmiş olmalı: shipped_at boş
    // kalırsa (ödemeden 20 gün önce >= 2026-12-01 olduğunda) geç kargo
    // cezası taramasına girip sonraki testlerin bakiyesini yer.
    const shippedAt = new Date(old.getTime() + 60 * 60 * 1000);
    for (const [item, deliveredAt] of [[releasable, old], [tooRecent, recent], [disputed, old]] as const) {
      await db.update(schema.orderItems).set({ vendorStatus: "delivered", shippedAt, deliveredAt }).where(eq(schema.orderItems.id, item.id));
      await db.insert(schema.vendorEarnings).values({ orderItemId: item.id, vendorId, grossAmount: "200.00", commissionAmount: "20.00", netAmount: "180.00", commissionRate: "10.00" });
    }
    await db.insert(schema.orderRefunds).values({ orderItemId: disputed.id, vendorId, customerId, reason: "test", status: "pending" });

    const before = await db.select({ walletBalance: schema.vendors.walletBalance }).from(schema.vendors).where(eq(schema.vendors.id, vendorId));
    expect(await escrow.releaseEligibleEarnings(now)).toBeGreaterThanOrEqual(1);
    const [after] = await db.select({ walletBalance: schema.vendors.walletBalance }).from(schema.vendors).where(eq(schema.vendors.id, vendorId));
    expect(Number(after!.walletBalance) - Number(before[0]!.walletBalance)).toBeCloseTo(180, 2);

    const earnings = await db.select().from(schema.vendorEarnings).where(eq(schema.vendorEarnings.vendorId, vendorId));
    const byItem = new Map(earnings.map((e) => [e.orderItemId, e]));
    expect(byItem.get(releasable.id)!.releasedAt).not.toBeNull();
    expect(byItem.get(tooRecent.id)!.releasedAt).toBeNull();
    expect(byItem.get(disputed.id)!.releasedAt).toBeNull();

    const breakdown = await escrow.getVendorBalanceBreakdown(vendorId, now);
    expect(breakdown.pendingWithdrawalPeriod).toBe("180.00");
    expect(breakdown.frozen).toBe("180.00");
  });

  it("records a late-shipment penalty once per item", async () => {
    const paidAt = new Date("2026-12-07T07:00:00Z"); // Pazartesi 10:00 İstanbul
    const { item } = await paidItem("100.00", paidAt);
    const now = new Date("2026-12-10T12:00:00Z");
    const first = await latePenalty.applyLateShipmentPenalties(now);
    const second = await latePenalty.applyLateShipmentPenalties(now);
    expect(first.applied).toBeGreaterThanOrEqual(1);
    expect(second.applied).toBe(0);
    const rows = await db
      .select()
      .from(schema.vendorAdjustments)
      .where(and(eq(schema.vendorAdjustments.orderItemId, item.id), eq(schema.vendorAdjustments.kind, "late_shipment_penalty")));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amount).toBe("25.00");
    await expect(db.transaction((tx) => adjustments.recordVendorAdjustmentTx(tx, {
      vendorId, kind: "late_shipment_penalty", amount: "25.00", orderItemId: item.id, reason: "dup",
    }))).rejects.toThrow();
  });

  it("finds late items behind many on-time shipments by paging through all candidates", async () => {
    const paidAt = new Date("2026-12-04T15:00:00Z"); // Cuma 18:00 İstanbul -> son tarih Salı 18:00
    const onTime = [];
    for (let i = 0; i < 3; i++) {
      const { item } = await paidItem("80.00", paidAt);
      await db.update(schema.orderItems).set({ vendorStatus: "shipped", shippedAt: new Date(paidAt.getTime() + 60 * 60 * 1000) })
        .where(eq(schema.orderItems.id, item.id));
      onTime.push(item.id);
    }
    // Hafta sonu sayılmadığı için 48 takvim saatini geçse de zamanında.
    const { item: weekend } = await paidItem("80.00", paidAt);
    await db.update(schema.orderItems).set({ vendorStatus: "shipped", shippedAt: new Date("2026-12-08T14:00:00Z") })
      .where(eq(schema.orderItems.id, weekend.id));
    onTime.push(weekend.id);
    const { item: late } = await paidItem("80.00", paidAt);

    const now = new Date("2026-12-10T12:00:00Z");
    await latePenalty.applyLateShipmentPenalties(now, 1);
    await latePenalty.applyLateShipmentPenalties(now, 1);
    const rows = await db
      .select({ orderItemId: schema.vendorAdjustments.orderItemId, amount: schema.vendorAdjustments.amount })
      .from(schema.vendorAdjustments)
      .where(and(
        inArray(schema.vendorAdjustments.orderItemId, [...onTime, late.id]),
        eq(schema.vendorAdjustments.kind, "late_shipment_penalty"),
      ));
    expect(rows).toEqual([{ orderItemId: late.id, amount: "20.00" }]);
  });

  it("settles adjustments and creates exactly one payout per period", async () => {
    const now = new Date("2026-12-16T09:00:00Z");
    const first = await cycle.createPeriodPayoutForVendor(vendorId, cycle.payoutPeriodKey(now), now);
    expect(first).not.toBeNull();
    expect(Number(first!.deductedAmount)).toBeGreaterThan(0);
    const period = cycle.payoutPeriodKey(now);
    await expect(cycle.createPeriodPayoutForVendor(vendorId, period, now)).resolves.toBeNull();

    // New earnings make payout eligible again. Check the uniqueness guard
    // and verify that the rejected transaction preserves the new balance.
    await db.update(schema.vendors).set({ walletBalance: "1000.00" }).where(eq(schema.vendors.id, vendorId));
    await expect(cycle.createPeriodPayoutForVendor(vendorId, period, now)).rejects.toMatchObject({
      cause: { code: "23505", constraint: "uniq_vendor_payout_period" },
    });
    const [vendor] = await db.select({ walletBalance: schema.vendors.walletBalance })
      .from(schema.vendors).where(eq(schema.vendors.id, vendorId));
    expect(vendor?.walletBalance).toBe("1000.00");
    const payouts = await db.select({ id: schema.vendorPayouts.id }).from(schema.vendorPayouts)
      .where(and(eq(schema.vendorPayouts.vendorId, vendorId), eq(schema.vendorPayouts.periodKey, period)));
    expect(payouts).toEqual([{ id: first!.id }]);
    const open = await db
      .select()
      .from(schema.vendorAdjustments)
      .where(and(eq(schema.vendorAdjustments.vendorId, vendorId), eq(schema.vendorAdjustments.status, "open")));
    expect(open).toHaveLength(0);
  });

  it("credits the commission rate frozen at purchase even if the product changes category", async () => {
    // Aksesuar (%30) alt kategorisindeki ürün satılır; satıcı teslimden önce
    // ürünü %10'luk kategoriye taşır. Hakediş yine %30 ile hesaplanmalı.
    await db.insert(schema.categories).values({ name: "Aksesuar", slug: "aksesuar" }).onConflictDoNothing();
    const [aksesuar] = await db.select().from(schema.categories).where(eq(schema.categories.slug, "aksesuar"));
    const [kupe] = await db
      .insert(schema.categories)
      .values({ name: "Küpe test", slug: `money-kupe-${suffix}`, parentId: aksesuar!.id })
      .returning();
    const [accessory] = await db
      .insert(schema.products)
      .values({ vendorId, categoryId: kupe!.id, name: "Money Küpe", slug: `money-kupe-urun-${suffix}`, basePrice: "100.00", stock: 5, status: "active" })
      .returning();
    counter += 1;
    const orderNumber = `MONEY-${suffix}-${counter}`;
    const { order, items } = await orderRepo.createOrder({
      customerId,
      orderNumber,
      subtotal: "100.00",
      shippingFee: "0.00",
      total: "100.00",
      shippingAddress: { fullName: "Money Test", phone: "05551112233", city: "İstanbul", district: "Kadıköy", addressLine: "Test Mah. No:1" },
      items: [{ vendorId, productId: accessory!.id, paymentItemRef: `${orderNumber}-1`, productNameSnapshot: "Money Küpe", unitPrice: "100.00", quantity: 1, total: "100.00" }],
    });
    const item = items[0]!;
    expect(item.commissionRate).toBe("30.00");

    await db.update(schema.orders).set({ paymentStatus: "paid", paidAt: new Date() }).where(eq(schema.orders.id, order.id));
    await db.update(schema.orderItems).set({ vendorStatus: "shipped", shippedAt: new Date() }).where(eq(schema.orderItems.id, item.id));
    await db.update(schema.products).set({ categoryId }).where(eq(schema.products.id, accessory!.id));

    await vendorOrders.deliverOrderItem(item.id, { source: "auto" });
    const [earning] = await db.select().from(schema.vendorEarnings).where(eq(schema.vendorEarnings.orderItemId, item.id));
    expect(earning).toMatchObject({ commissionRate: "30.00", grossAmount: "100.00", commissionAmount: "30.00", netAmount: "70.00" });
  });

  it("allows one manual payout per period and rolls back the second wallet debit", async () => {
    const now = new Date("2027-01-05T09:00:00Z");
    const period = cycle.payoutPeriodKey(now);
    await db.update(schema.vendors).set({ walletBalance: "500.00" }).where(eq(schema.vendors.id, vendorId));
    const first = await finance.requestPayout(vendorId, 100, "TR330006100519786457841326", "Money Test Satıcı", undefined, now);
    expect(first.periodKey).toBe(period);

    await expect(finance.requestPayout(vendorId, 50, "TR330006100519786457841326", "Money Test Satıcı", undefined, now))
      .rejects.toBeInstanceOf(finance.PayoutPeriodAlreadyRequestedError);
    const [vendor] = await db.select({ walletBalance: schema.vendors.walletBalance })
      .from(schema.vendors).where(eq(schema.vendors.id, vendorId));
    expect(vendor?.walletBalance).toBe("400.00");
    const payouts = await db.select({ id: schema.vendorPayouts.id }).from(schema.vendorPayouts)
      .where(and(eq(schema.vendorPayouts.vendorId, vendorId), eq(schema.vendorPayouts.periodKey, period)));
    expect(payouts).toEqual([{ id: first.id }]);
    // Aynı dönemde otomatik tur da ikinci talep oluşturamaz.
    await expect(cycle.createPeriodPayoutForVendor(vendorId, period, now)).rejects.toMatchObject({
      cause: { code: "23505", constraint: "uniq_vendor_payout_period" },
    });
  });

  // 0104: reddedilen talep dönemi kilitlemez. Otomatik tur aynı hesaba yeniden
  // talep açmaz (15 dakikada bir aynı gerekçeyle reddedilmesin); satıcı elle
  // talep edebilir ya da banka hesabını değiştirince otomatik tur yeniden dener.
  it("frees the 15-day period after a rejection without re-sweeping the same account", async () => {
    const adminPayouts = await import("../admin/admin-payouts.service");
    const now = new Date("2027-02-03T09:00:00Z");
    const period = cycle.payoutPeriodKey(now);
    const iban = "TR330006100519786457841326";
    await db.update(schema.vendors).set({ walletBalance: "600.00", bankAccountChangedAt: null }).where(eq(schema.vendors.id, vendorId));

    const auto = await cycle.createPeriodPayoutForVendor(vendorId, period, now);
    expect(auto).not.toBeNull();
    expect(await cycle.isAutoPayoutBlocked(vendorId, period)).toBe(true);

    await adminPayouts.rejectPayout(auto!.id, 1, "IBAN sahibi uyuşmuyor");
    const [afterReject] = await db.select({ walletBalance: schema.vendors.walletBalance }).from(schema.vendors).where(eq(schema.vendors.id, vendorId));
    expect(Number(afterReject!.walletBalance)).toBeCloseTo(Number(auto!.amount), 2);
    expect(await cycle.isAutoPayoutBlocked(vendorId, period)).toBe(true);
    const state = await cycle.getVendorPayoutPeriodState(vendorId, now);
    expect(state).toMatchObject({ livePayout: null, rejectedPayout: { id: auto!.id, rejectionReason: "IBAN sahibi uyuşmuyor" }, autoPayoutPossible: false });

    // Satıcı aynı dönemde elle talep edebilir; ikinci canlı talep yine engellenir.
    const manual = await finance.requestPayout(vendorId, 100, iban, "Money Test Satıcı", undefined, now);
    expect(manual.periodKey).toBe(period);
    await expect(finance.requestPayout(vendorId, 50, iban, "Money Test Satıcı", undefined, now))
      .rejects.toBeInstanceOf(finance.PayoutPeriodAlreadyRequestedError);
    expect((await cycle.getVendorPayoutPeriodState(vendorId, now)).livePayout).toMatchObject({ id: manual.id, automatic: false });

    // Red sonrası banka hesabı değişirse otomatik tur yeniden dener.
    await adminPayouts.rejectPayout(manual.id, 1, "Dekont hatası");
    expect(await cycle.isAutoPayoutBlocked(vendorId, period)).toBe(true);
    await db.update(schema.vendors).set({ bankAccountChangedAt: new Date(Date.now() + 60_000) }).where(eq(schema.vendors.id, vendorId));
    expect(await cycle.isAutoPayoutBlocked(vendorId, period)).toBe(false);
    await db.update(schema.vendors).set({ bankAccountChangedAt: null }).where(eq(schema.vendors.id, vendorId));

    const { rows } = await pool.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE indexname = 'uniq_vendor_payout_period'");
    expect(rows[0]?.indexdef).toMatch(/WHERE \(status <> 'rejected'::payout_status\)/);
  });

  // 0104 veri düzeltmesi: normalize edilmemiş IBAN'lar yalnız sonuç geçerli
  // bir TR IBAN'ı ise düzeltilir, güvenlik beklemesi başlatılmaz.
  it("normalizes legacy IBANs in 0104 only when the result is a well-formed Turkish IBAN", async () => {
    const migration = readFileSync(
      new URL("../../../../../infra/postgres/migrations/0104_vendor_payout_rejected_period_iban_normalize.sql", import.meta.url),
      "utf8",
    );
    const update = migration.split("--> statement-breakpoint").find((statement) => statement.includes('UPDATE "vendors"'));
    expect(update).toBeDefined();
    const legacy = [
      { key: "spaced", iban: "tr33 0006 1005 1978 6457 8413 26", expected: "TR330006100519786457841326" },
      { key: "nbsp", iban: "TR33\u00a00006\u00a01005\u00a01978\u00a06457\u00a08413\u00a026", expected: "TR330006100519786457841326" },
      { key: "short", iban: "TR12 3456", expected: "TR12 3456" },
      { key: "foreign", iban: "de89 3704 0044 0532 0130 00", expected: "de89 3704 0044 0532 0130 00" },
    ];
    const ids = new Map<string, number>();
    for (const row of legacy) {
      const [inserted] = await db
        .insert(schema.vendors)
        .values({
          storeName: `IBAN ${row.key}`,
          storeSlug: `iban-${row.key}-${suffix}`,
          email: `iban-${row.key}-${suffix}@test.invalid`,
          passwordHash: "test",
          fullName: "IBAN Test",
          status: "active",
          bankIban: row.iban,
          bankAccountHolder: "IBAN Test",
        })
        .returning({ id: schema.vendors.id });
      ids.set(row.key, inserted!.id);
    }
    await pool.query(update!);
    await pool.query(update!); // tekrar çalıştırmak güvenli
    const rows = await db
      .select({ id: schema.vendors.id, bankIban: schema.vendors.bankIban, bankAccountChangedAt: schema.vendors.bankAccountChangedAt })
      .from(schema.vendors)
      .where(inArray(schema.vendors.id, [...ids.values()]));
    for (const row of legacy) {
      const stored = rows.find((r) => r.id === ids.get(row.key))!;
      expect(stored.bankIban, row.key).toBe(row.expected);
      expect(stored.bankAccountChangedAt).toBeNull();
    }
  });
});
