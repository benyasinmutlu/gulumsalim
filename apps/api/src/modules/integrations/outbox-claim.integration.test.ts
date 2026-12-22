import { afterAll, beforeAll, describe, expect, it } from "vitest";

const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("outbox claim integration", () => {
  let pool: (typeof import("../../db/client"))["pool"];
  let claimDueOutbox: (typeof import("./inventory-sync.repository"))["claimDueOutbox"];
  let markOutboxDone: (typeof import("./inventory-sync.repository"))["markOutboxDone"];
  let processChannelOrderOnce: (typeof import("./channel-order.service"))["processChannelOrderOnce"];
  let orderedListingId: number;
  let webhookProductId: number;
  let webhookBarcode: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ pool } = await import("../../db/client"));
    ({ claimDueOutbox, markOutboxDone } = await import("./inventory-sync.repository"));
    ({ processChannelOrderOnce } = await import("./channel-order.service"));

    // Bu dosya yalnız özel INTEGRATION_DATABASE_URL verildiğinde çalışır.
    // Önceki koşudan kalan pending outbox satırları global claim sorgusuna
    // karışmasın; test aynı DB üzerinde tekrarlandığında da deterministik olsun.
    await pool.query(
      "TRUNCATE stock_sync_outbox, channel_webhook_events, channel_listings RESTART IDENTITY",
    );

    const suffix = Date.now();
    const category = await pool.query<{ id: string }>(
      "INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id",
      ["Outbox test", `outbox-test-${suffix}`],
    );
    const vendor = await pool.query<{ id: string }>(
      "INSERT INTO vendors (store_name, store_slug, email, password_hash, full_name, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      ["Outbox test", `outbox-test-${suffix}`, `outbox-${suffix}@test.invalid`, "test", "Outbox Test"],
    );
    const productIds: number[] = [];
    for (let index = 0; index < 2; index += 1) {
      const product = await pool.query<{ id: string }>(
        "INSERT INTO products (vendor_id, category_id, name, slug, base_price, stock, status) VALUES ($1, $2, $3, $4, 10, 10, 'active') RETURNING id",
        [vendor.rows[0]!.id, category.rows[0]!.id, `Outbox product ${index}`, `outbox-product-${suffix}-${index}`],
      );
      productIds.push(Number(product.rows[0]!.id));
    }
    const firstListing = await pool.query<{ id: string }>(
      "INSERT INTO channel_listings (channel, product_id, external_barcode) VALUES ('trendyol', $1, $2) RETURNING id",
      [productIds[0], `OUTBOX-${suffix}-A`],
    );
    webhookProductId = productIds[0]!;
    webhookBarcode = `OUTBOX-${suffix}-A`;
    await pool.query(
      "INSERT INTO channel_listings (channel, product_id, external_barcode) VALUES ('ikas', $1, $2)",
      [webhookProductId, `OUTBOX-${suffix}-IKAS`],
    );
    const secondListing = await pool.query<{ id: string }>(
      "INSERT INTO channel_listings (channel, product_id, external_barcode) VALUES ('trendyol', $1, $2) RETURNING id",
      [productIds[1], `OUTBOX-${suffix}-B`],
    );
    orderedListingId = Number(firstListing.rows[0]!.id);
    await pool.query(
      "INSERT INTO stock_sync_outbox (listing_id, target_stock) VALUES ($1, 9), ($1, 8), ($1, 7), ($2, 9)",
      [firstListing.rows[0]!.id, secondListing.rows[0]!.id],
    );
  }, 30_000);


  it("lets concurrent workers claim distinct rows and preserves per-listing order", async () => {
    const [workerA, workerB] = await Promise.all([claimDueOutbox(10), claimDueOutbox(10)]);
    const firstWave = [...workerA, ...workerB];
    expect(firstWave).toHaveLength(2);
    expect(new Set(firstWave.map((row) => row.id)).size).toBe(2);
    expect(new Set(firstWave.map((row) => row.listingId)).size).toBe(2);

    const orderedListing = firstWave.find((row) => row.listingId === orderedListingId)!;
    expect(orderedListing.claimToken).toBeTruthy();
    expect(await markOutboxDone(orderedListing.id, "stale-worker-token")).toBe(false);
    expect(await markOutboxDone(orderedListing.id, orderedListing.claimToken!)).toBe(true);

    const nextWave = await claimDueOutbox(10);
    const nextForSameListing = nextWave.find((row) => row.listingId === orderedListing.listingId);
    expect(nextForSameListing?.targetStock).toBe(8);
  });

  it("applies a duplicated channel sale once and commits its outbox atomically", async () => {
    const event = {
      channel: "trendyol" as const,
      eventKey: `duplicate-proof-${Date.now()}`,
      payloadHash: "a".repeat(64),
      lines: [{ barcode: webhookBarcode, quantity: 2 }],
    };
    const results = await Promise.all([processChannelOrderOnce(event), processChannelOrderOnce(event)]);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    expect(results.reduce((sum, result) => sum + result.processed, 0)).toBe(1);

    const stock = await pool.query<{ stock: number }>("SELECT stock FROM products WHERE id = $1", [webhookProductId]);
    expect(stock.rows[0]?.stock).toBe(8);
    const events = await pool.query<{ count: string }>(
      "SELECT count(*) FROM channel_webhook_events WHERE channel = 'trendyol' AND event_key = $1",
      [event.eventKey],
    );
    expect(Number(events.rows[0]?.count)).toBe(1);
    const outbox = await pool.query<{ target_stock: number }>(
      "SELECT o.target_stock FROM stock_sync_outbox o JOIN channel_listings l ON l.id = o.listing_id WHERE l.channel = 'ikas' AND l.product_id = $1 ORDER BY o.id DESC LIMIT 1",
      [webhookProductId],
    );
    expect(outbox.rows[0]?.target_stock).toBe(7);
  });
});

// bkz. satıcı paneli denetimi C1 (KRİTİK). Bu dosyanın içinde kalır çünkü
// üstteki blok channel_listings'i TRUNCATE ediyor; aynı dosyada sıralı koşar.
describe.runIf(Boolean(integrationDatabaseUrl))("channel listing variant safety", () => {
  let pool: (typeof import("../../db/client"))["pool"];
  let repo: typeof import("./inventory-sync.repository");
  let service: typeof import("./inventory-sync.service");
  let processChannelOrderOnce: (typeof import("./channel-order.service"))["processChannelOrderOnce"];
  let vendorId: number;
  let withVariants: number;
  let plainProduct: number;
  let otherProductVariant: number;
  let small: number;
  let medium: number;
  const suffix = `c1-${Date.now()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ pool } = await import("../../db/client"));
    repo = await import("./inventory-sync.repository");
    service = await import("./inventory-sync.service");
    ({ processChannelOrderOnce } = await import("./channel-order.service"));

    const category = await pool.query<{ id: string }>("INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id", ["C1 test", suffix]);
    const vendor = await pool.query<{ id: string }>(
      "INSERT INTO vendors (store_name, store_slug, email, password_hash, full_name, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      ["C1 test", suffix, `${suffix}@test.invalid`, "test", "C1 Test"],
    );
    vendorId = Number(vendor.rows[0]!.id);
    const insertProduct = async (name: string, stock: number) => Number((await pool.query<{ id: string }>(
      "INSERT INTO products (vendor_id, category_id, name, slug, base_price, stock, status) VALUES ($1, $2, $3, $4, 10, $5, 'active') RETURNING id",
      [vendorId, category.rows[0]!.id, name, `${suffix}-${name}`, stock],
    )).rows[0]!.id);
    withVariants = await insertProduct("varyantli", 0);
    plainProduct = await insertProduct("duz", 5);
    const other = await insertProduct("diger", 0);
    const insertVariant = async (productId: number, size: string, stock: number, barcode: string | null) => Number((await pool.query<{ id: string }>(
      "INSERT INTO product_variants (product_id, sku, size, stock, barcode) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [productId, `${suffix}-${productId}-${size}`, size, stock, barcode],
    )).rows[0]!.id);
    small = await insertVariant(withVariants, "S", 4, `${suffix}-S`);
    medium = await insertVariant(withVariants, "M", 7, `${suffix}-M`);
    await insertVariant(withVariants, "L", 2, null);
    otherProductVariant = await insertVariant(other, "S", 9, `${suffix}-OTHER`);
  }, 30_000);


  it("refuses product-level and foreign-variant mappings, accepts the product's own variant", async () => {
    expect(await repo.insertChannelListing({ channel: "trendyol", productId: withVariants, externalBarcode: `${suffix}-X` }, vendorId))
      .toEqual({ status: "variant_required" });
    expect(await repo.insertChannelListing({ channel: "trendyol", productId: withVariants, variantId: otherProductVariant, externalBarcode: `${suffix}-X` }, vendorId))
      .toEqual({ status: "variant_not_found" });
    expect(await repo.insertChannelListing({ channel: "trendyol", productId: withVariants, variantId: small, externalBarcode: `${suffix}-X` }, vendorId + 1_000_000))
      .toEqual({ status: "product_not_found" });
    const created = await repo.insertChannelListing({ channel: "trendyol", productId: withVariants, variantId: small, externalBarcode: `${suffix}-S` }, vendorId);
    expect(created.status).toBe("created");
    const plain = await repo.insertChannelListing({ channel: "trendyol", productId: plainProduct, externalBarcode: `${suffix}-P` }, vendorId);
    expect(plain.status).toBe("created");
  });

  it("maps all variants by their own barcodes and reports the ones it cannot", async () => {
    const result = await repo.insertVariantListingsByBarcode(vendorId, withVariants, "ikas");
    expect(result!.created.map((row) => row.variantId).sort()).toEqual([small, medium].sort());
    expect(result!.skipped).toHaveLength(1);
    expect(result!.skipped[0]!.reason).toContain("barkodu yok");
  });

  it("never reconciles or pushes stock to a legacy product-level mapping of a product with variants", async () => {
    // Eski (doğrulanmamış) kayıt: varyantlı ürün varyantsız eşlenmiş.
    const bad = await pool.query<{ id: string }>(
      "INSERT INTO channel_listings (channel, product_id, external_barcode) VALUES ('ticimax', $1, $2) RETURNING id",
      [withVariants, `${suffix}-M`],
    );
    const badId = Number(bad.rows[0]!.id);
    const ticimax = await repo.getEnabledListingsWithStock("ticimax");
    expect(ticimax.some((row) => row.listingId === badId)).toBe(false);
    const trendyol = await repo.getEnabledListingsWithStock("trendyol");
    expect(trendyol.find((row) => row.barcode === `${suffix}-S`)?.centralStock).toBe(4);
    expect(trendyol.find((row) => row.barcode === `${suffix}-P`)?.centralStock).toBe(5);

    const listed = await repo.listVendorChannelListings(vendorId);
    const badRow = listed.find((row) => row.id === badId)!;
    expect(badRow.needsVariant).toBe(true);
    expect(badRow.suggestedVariantId).toBe(medium);
    expect(listed.find((row) => row.externalBarcode === `${suffix}-S`)?.needsVariant).toBe(false);

    // Ürün-seviyesi stok olayı varyant listing'lerine / hatalı listing'e gitmez.
    const before = await pool.query<{ count: string }>(
      "SELECT count(*) FROM stock_sync_outbox o JOIN channel_listings l ON l.id = o.listing_id WHERE l.product_id = $1",
      [withVariants],
    );
    await service.enqueueStockSync(withVariants, 50);
    const after = await pool.query<{ count: string }>(
      "SELECT count(*) FROM stock_sync_outbox o JOIN channel_listings l ON l.id = o.listing_id WHERE l.product_id = $1",
      [withVariants],
    );
    expect(after.rows[0]!.count).toBe(before.rows[0]!.count);

    // Kanal siparişi stoktan düşülemez; listing hata durumuna alınır.
    const order = await processChannelOrderOnce({
      channel: "ticimax", eventKey: `${suffix}-order`, payloadHash: "b".repeat(64), lines: [{ barcode: `${suffix}-M`, quantity: 1 }],
    });
    expect(order.processed).toBe(0);
    const flagged = await pool.query<{ sync_status: string; sync_error: string }>("SELECT sync_status, sync_error FROM channel_listings WHERE id = $1", [badId]);
    expect(flagged.rows[0]).toMatchObject({ sync_status: "error" });
    expect(flagged.rows[0]!.sync_error).toContain("varyant");

    // Onarım: satıcı varyantı seçer -> eski olaylar iptal, varyant stoğu kuyrukta.
    await pool.query("INSERT INTO stock_sync_outbox (listing_id, target_stock) VALUES ($1, 0)", [badId]);
    expect(await repo.assignChannelListingVariant(badId, vendorId, otherProductVariant)).toBe("variant_not_found");
    expect(await repo.assignChannelListingVariant(badId, vendorId + 1_000_000, medium)).toBe("not_found");
    expect(await repo.assignChannelListingVariant(badId, vendorId, medium)).toBe("ok");
    const outbox = await pool.query<{ status: string; target_stock: number }>(
      "SELECT status, target_stock FROM stock_sync_outbox WHERE listing_id = $1 ORDER BY id",
      [badId],
    );
    expect(outbox.rows.map((row) => row.status)).toEqual(["error", "pending"]);
    expect(outbox.rows[1]!.target_stock).toBe(6);
    const repaired = await repo.getEnabledListingsWithStock("ticimax");
    expect(repaired.find((row) => row.listingId === badId)?.centralStock).toBe(7);
  });
});

// Havuz modül düzeyinde tektir: iki blok da aynı bağlantıyı kullanır, dosya
// sonunda bir kez kapatılır.
afterAll(async () => {
  if (!integrationDatabaseUrl) return;
  const { pool } = await import("../../db/client");
  await pool.end();
});
