import { afterAll, beforeAll, describe, expect, it } from "vitest";

// bkz. satıcı paneli denetimi (2026-12-22): I4 sayfalı liste / tek ürün,
// I7 firstPublishedAt, I8 ayrı galeri/kusur fotoğrafı sınırı, M2 kapak
// silinince sıradaki fotoğrafın kapak olması. Yalnız INTEGRATION_DATABASE_URL
// verildiğinde (CI) koşar.
const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(integrationDatabaseUrl))("vendor product panel repository", () => {
  let pool: (typeof import("../../db/client"))["pool"];
  let repo: typeof import("./vendor-products.repository");
  let vendorId: number;
  let categoryId: number;
  const suffix = `panel-${Date.now()}`;
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl!;
    ({ pool } = await import("../../db/client"));
    repo = await import("./vendor-products.repository");

    const category = await pool.query<{ id: string }>("INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id", ["Panel test", suffix]);
    categoryId = Number(category.rows[0]!.id);
    const vendor = await pool.query<{ id: string }>(
      "INSERT INTO vendors (store_name, store_slug, email, password_hash, full_name, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      ["Panel test", suffix, `${suffix}@test.invalid`, "test", "Panel Test"],
    );
    vendorId = Number(vendor.rows[0]!.id);
    const insert = async (key: string, name: string, status: string, stock: number, brand: string | null = null) => {
      const row = await pool.query<{ id: string }>(
        "INSERT INTO products (vendor_id, category_id, name, slug, base_price, stock, status, brand) VALUES ($1, $2, $3, $4, 100, $5, $6, $7) RETURNING id",
        [vendorId, categoryId, name, `${suffix}-${key}`, stock, status, brand],
      );
      ids[key] = Number(row.rows[0]!.id);
    };
    for (let index = 0; index < 5; index += 1) await insert(`draft${index}`, `İpek Şal ${index}`, "draft", 3);
    await insert("active", "Pamuk Elbise", "active", 2, "Gülüm");
    await insert("variant", "Varyantlı Bluz", "active", 0);
    await pool.query(
      "INSERT INTO product_variants (product_id, sku, size, stock) VALUES ($1, $2, 'S', 4), ($1, $3, 'M', 6)",
      [ids.variant, `${suffix}-v-s`, `${suffix}-v-m`],
    );
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("pages, searches, filters and counts on the server", async () => {
    const first = await repo.listVendorProductsPage(vendorId, { sort: "oldest", page: 1, pageSize: 2 });
    expect(first.total).toBe(7);
    expect(first.items.map((item) => item.id)).toEqual([ids.draft0, ids.draft1]);
    expect(first.counts).toMatchObject({ draft: 5, active: 2, all: 7 });

    const third = await repo.listVendorProductsPage(vendorId, { sort: "oldest", page: 3, pageSize: 2 });
    expect(third.items.map((item) => item.id)).toEqual([ids.draft4, ids.active]);

    const drafts = await repo.listVendorProductsPage(vendorId, { status: "draft", sort: "newest", page: 1, pageSize: 25 });
    expect(drafts.total).toBe(5);
    expect(drafts.items.every((item) => item.status === "draft")).toBe(true);

    const search = await repo.listVendorProductsPage(vendorId, { search: "şal 3", sort: "newest", page: 1, pageSize: 25 });
    expect(search.items.map((item) => item.id)).toEqual([ids.draft3]);
    const byBrand = await repo.listVendorProductsPage(vendorId, { search: "gülüm", sort: "newest", page: 1, pageSize: 25 });
    expect(byBrand.items.map((item) => item.id)).toEqual([ids.active]);
    const wildcard = await repo.listVendorProductsPage(vendorId, { search: "%", sort: "newest", page: 1, pageSize: 25 });
    expect(wildcard.total).toBe(0);

    const low = await repo.listVendorProductsPage(vendorId, { stock: "low", sort: "newest", page: 1, pageSize: 25 });
    expect(low.items.map((item) => item.id)).toEqual([ids.active]);
    const variant = (await repo.listVendorProductsPage(vendorId, { search: "Varyantlı", sort: "newest", page: 1, pageSize: 25 })).items[0]!;
    expect(variant.totalStock).toBe(10);
    expect(variant.hasVariants).toBe(true);
  });

  it("returns one product with firstPublishedAt (I7) and never another vendor's", async () => {
    const draft = await repo.getVendorProductDetail(vendorId, ids.draft0!);
    expect(draft?.firstPublishedAt).toBeNull();
    const active = await repo.getVendorProductDetail(vendorId, ids.active!);
    expect(active?.firstPublishedAt).toBeInstanceOf(Date);
    expect(await repo.getVendorProductDetail(vendorId + 1_000_000, ids.draft0!)).toBeNull();
    const picker = await repo.listVendorProductPicker(vendorId, { search: "bluz", limit: 10 });
    expect(picker).toEqual([expect.objectContaining({ id: ids.variant, hasVariants: true })]);
  });

  it("caps gallery and defect photos separately and keeps defect photos off the cover (I8)", async () => {
    const productId = ids.draft1!;
    const defectFirst = await repo.insertProductImageWithinCap(productId, `/uploads/${suffix}/defect-0.webp`, true);
    expect(defectFirst?.isPrimary).toBe(false);
    for (let index = 0; index < 8; index += 1) {
      const image = await repo.insertProductImageWithinCap(productId, `/uploads/${suffix}/g-${index}.webp`, false);
      expect(image?.isPrimary).toBe(index === 0);
    }
    expect(await repo.insertProductImageWithinCap(productId, `/uploads/${suffix}/g-9.webp`, false)).toBeNull();
    expect(await repo.insertProductImageWithinCap(productId, `/uploads/${suffix}/defect-1.webp`, true)).not.toBeNull();
    expect(await repo.insertProductImageWithinCap(productId, `/uploads/${suffix}/defect-2.webp`, true)).not.toBeNull();
    expect(await repo.insertProductImageWithinCap(productId, `/uploads/${suffix}/defect-3.webp`, true)).toBeNull();
  });

  it("promotes the next gallery photo when the cover is deleted (M2)", async () => {
    const productId = ids.draft1!;
    const before = await repo.listProductImages(productId);
    const cover = before.find((image) => image.isPrimary)!;
    await repo.deleteProductImageById(cover.id, { productId, vendorType: "business" });
    const after = await repo.listProductImages(productId);
    const covers = after.filter((image) => image.isPrimary);
    expect(covers).toHaveLength(1);
    expect(covers[0]!.isDefectPhoto).toBe(false);
    expect(covers[0]!.url).toBe(`/uploads/${suffix}/g-1.webp`);
    expect((await repo.getVendorProductDetail(vendorId, productId))?.primaryImageUrl).toBe(`/uploads/${suffix}/g-1.webp`);
  });
});
