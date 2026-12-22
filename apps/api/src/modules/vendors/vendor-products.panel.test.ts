import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { beforeEach, describe, expect, it, vi } from "vitest";

// bkz. satıcı paneli denetimi (2026-12-22): I3 toplu durum, I4 sayfalı liste /
// tek ürün / hafif liste, I8 ayrı kusur fotoğrafı sınırı, M3 Türkçe 413,
// M8 kargo ölçülerini ve beden tablosunu temizleme.

const mocks = vi.hoisted(() => ({
  findVendorProduct: vi.fn(),
  getVendorProductDetail: vi.fn(),
  listVendorProducts: vi.fn(),
  listVendorProductsPage: vi.fn(),
  listVendorProductPicker: vi.fn(),
  updateVendorProduct: vi.fn(),
  updateVendorProductWithReview: vi.fn(),
  listProductVariants: vi.fn(async () => [] as unknown[]),
  listProductImages: vi.fn(async () => [] as unknown[]),
  insertProductImageWithinCap: vi.fn(),
  hasDefectPhoto: vi.fn(async () => true),
  findVendorById: vi.fn(),
  isProductUnderAdminTakedown: vi.fn(async (_id: number) => false),
  assertProductReadyForPublication: vi.fn(async (_id: number, _overrides?: unknown): Promise<void> => undefined),
  saveProductImage: vi.fn(),
  deleteObject: vi.fn(async () => undefined),
  notifyFollowersOfNewProduct: vi.fn(async () => undefined),
}));

const ProductNotReadyError = vi.hoisted(
  () =>
    class ProductNotReadyError extends Error {
      issues: string[];
      constructor(issues: string[]) {
        super(`Ürün yayına hazır değil: ${issues.join(", ")}`);
        this.issues = issues;
      }
    },
);

vi.mock("./vendor-products.repository", () => ({
  DuplicateVariantError: class extends Error {},
  deleteProductImageById: vi.fn(),
  deleteProductVariant: vi.fn(),
  deleteVendorProduct: vi.fn(),
  duplicateVendorProduct: vi.fn(),
  findProductBySlugAnyVendor: vi.fn(),
  findVendorProductFingerprints: vi.fn(),
  findProductImageOwnedByVendor: vi.fn(),
  findVariantOwnedByVendor: vi.fn(),
  findVendorProduct: mocks.findVendorProduct,
  getVendorProductDetail: mocks.getVendorProductDetail,
  hasDefectPhoto: mocks.hasDefectPhoto,
  insertProductImageWithinCap: mocks.insertProductImageWithinCap,
  insertProductVariant: vi.fn(),
  insertVendorProduct: vi.fn(),
  listProductImages: mocks.listProductImages,
  recordProductSlugChange: vi.fn(),
  listProductVariants: mocks.listProductVariants,
  listVendorProductPicker: mocks.listVendorProductPicker,
  listVendorProducts: mocks.listVendorProducts,
  listVendorProductsPage: mocks.listVendorProductsPage,
  setPrimaryProductImage: vi.fn(),
  setVendorProductVideo: vi.fn(),
  updateProductVariant: vi.fn(),
  updateVendorProduct: mocks.updateVendorProduct,
  updateVendorProductWithReview: mocks.updateVendorProductWithReview,
}));
vi.mock("./vendor.repository", () => ({ findVendorById: mocks.findVendorById }));
vi.mock("../catalog/product-moderation.repository", () => ({ isProductUnderAdminTakedown: mocks.isProductUnderAdminTakedown }));
vi.mock("../catalog/product-readiness.repository", () => ({
  assertProductReadyForPublication: mocks.assertProductReadyForPublication,
  ProductNotReadyError,
}));
vi.mock("../catalog/search-index.service", () => ({
  removeProductFromIndex: vi.fn(async () => undefined),
  syncProductToIndex: vi.fn(async () => undefined),
  syncProductToIndexInBackground: vi.fn(),
}));
vi.mock("../notifications/product-notification-triggers", () => ({
  notifyFavoritersOfPriceDrop: vi.fn(async () => undefined),
  notifyFollowersOfNewProduct: mocks.notifyFollowersOfNewProduct,
}));
vi.mock("./image-upload.service", () => ({ InvalidImageError: class extends Error {}, saveProductImage: mocks.saveProductImage }));
vi.mock("../../lib/storage", () => ({ deleteObject: mocks.deleteObject }));
vi.mock("../product-intelligence/enrichment/pipeline", () => ({ enrichProduct: vi.fn() }));
vi.mock("../product-intelligence/category-resolver", () => ({ resolveCategoryValue: vi.fn() }));
vi.mock("../../lib/cart-product-index", () => ({
  getCartCounts: vi.fn(async (_redis: unknown, ids: number[]) => new Map(ids.map((id) => [id, 2]))),
}));

import vendorProductsRoutes from "./vendor-products.routes";
import errorHandlerPlugin from "../../plugins/error-handler";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(errorHandlerPlugin);
  await app.register(multipart);
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.decorate("redis", {} as never);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(vendorProductsRoutes);
  await app.ready();
  return app;
}

const businessVendor = { id: 7, vendorType: "business", storeName: "Mağaza" };
const draft = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, vendorId: 7, name: `Ürün ${id}`, slug: `urun-${id}`, status: "draft", stock: 5, hasDefect: false,
  basePrice: "100.00", compareAtPrice: null, packageUnits: 1, firstPublishedAt: null, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findVendorById.mockResolvedValue(businessVendor);
});

describe("GET /vendor/products (I4)", () => {
  it("keeps the legacy array for requests without list parameters", async () => {
    mocks.listVendorProducts.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/vendor/products" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ id: 1, cartCount: 2 }, { id: 2, cartCount: 2 }]);
    expect(mocks.listVendorProductsPage).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns a paginated, filtered envelope when list parameters are given", async () => {
    mocks.listVendorProductsPage.mockResolvedValue({
      items: [{ id: 3 }], total: 41, page: 2, pageSize: 20,
      counts: { draft: 41, pending: 0, active: 0, inactive: 0, rejected: 0, all: 41 },
    });
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/vendor/products?page=2&pageSize=20&status=draft&search=%20%C5%9Fal%20&stock=low" });
    expect(res.statusCode).toBe(200);
    expect(mocks.listVendorProductsPage).toHaveBeenCalledWith(7, {
      page: 2, pageSize: 20, status: "draft", search: "şal", stock: "low", sort: "newest",
    });
    expect(res.json()).toMatchObject({ total: 41, items: [{ id: 3, cartCount: 2 }] });
    expect(mocks.listVendorProducts).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects an oversized page", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/vendor/products?page=1&pageSize=1000" });
    expect(res.statusCode).toBe(400);
    expect(mocks.listVendorProductsPage).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("GET /vendor/products/:id and /picker (I4/I7)", () => {
  it("returns one product with firstPublishedAt and cart count", async () => {
    mocks.getVendorProductDetail.mockResolvedValue({ id: 9, firstPublishedAt: null, status: "draft" });
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/vendor/products/9" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 9, firstPublishedAt: null, status: "draft", cartCount: 2 });
    expect(mocks.getVendorProductDetail).toHaveBeenCalledWith(7, 9);
    await app.close();
  });

  it("404s for another vendor's product", async () => {
    mocks.getVendorProductDetail.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/vendor/products/9" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("serves the light picker without colliding with /:id", async () => {
    mocks.listVendorProductPicker.mockResolvedValue([{ id: 1, name: "Şal", hasVariants: true }]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/vendor/products/picker?search=%C5%9Fal&limit=50" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [{ id: 1, name: "Şal", hasVariants: true }] });
    expect(mocks.listVendorProductPicker).toHaveBeenCalledWith(7, { search: "şal", limit: 50 });
    expect(mocks.getVendorProductDetail).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("POST /vendor/products/bulk-status (I3)", () => {
  it("activates ready drafts and reports per-product failures in one request", async () => {
    mocks.findVendorProduct.mockImplementation(async (_vendorId: number, id: number) => (id === 404 ? null : draft(id)));
    mocks.assertProductReadyForPublication.mockImplementation(async (id: number) => {
      if (id === 2) throw new ProductNotReadyError(["en az bir ürün fotoğrafı"]);
    });
    mocks.updateVendorProduct.mockImplementation(async (_vendorId: number, id: number, patch: { status: string }) => ({ ...draft(id), ...patch }));
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/products/bulk-status", payload: { productIds: [1, 2, 404, 1], status: "active" } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.updated).toBe(1);
    expect(body.failed).toBe(2);
    expect(body.results).toEqual([
      { id: 1, name: "Ürün 1", ok: true, status: "active" },
      expect.objectContaining({ id: 2, ok: false, message: expect.stringContaining("fotoğraf") }),
      { id: 404, ok: false, message: "Ürün bulunamadı" },
    ]);
    expect(mocks.updateVendorProduct).toHaveBeenCalledTimes(1);
    expect(mocks.updateVendorProduct).toHaveBeenCalledWith(7, 1, { status: "active" });
    // Toplu yayında takipçilere en fazla bir bildirim.
    expect(mocks.notifyFollowersOfNewProduct).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("applies the same rules as the single PATCH (stock, takedown, individual approval)", async () => {
    mocks.findVendorProduct.mockImplementation(async (_vendorId: number, id: number) =>
      id === 1 ? draft(1, { stock: 0 }) : id === 2 ? draft(2, { status: "inactive" }) : draft(3, { status: "pending" }));
    mocks.isProductUnderAdminTakedown.mockImplementation(async (id: number) => id === 2);
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/products/bulk-status", payload: { productIds: [1, 2, 3], status: "active" } });
    const results = res.json().results as { id: number; ok: boolean; message?: string }[];
    expect(results.map((row) => row.ok)).toEqual([false, false, false]);
    expect(results[0]!.message).toContain("stok");
    expect(results[1]!.message).toContain("yönetici");
    expect(results[2]!.message).toContain("onay");
    expect(mocks.updateVendorProduct).not.toHaveBeenCalled();

    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "individual", storeName: "Kişi" });
    mocks.findVendorProduct.mockResolvedValue(draft(5));
    const individual = await app.inject({ method: "POST", url: "/vendor/products/bulk-status", payload: { productIds: [5], status: "active" } });
    expect(individual.json().results[0]).toMatchObject({ ok: false, message: expect.stringContaining("admin onayından") });
    await app.close();
  });

  it("pauses live products and treats already-paused ones as done", async () => {
    mocks.findVendorProduct.mockImplementation(async (_vendorId: number, id: number) => draft(id, { status: id === 1 ? "active" : "inactive" }));
    mocks.updateVendorProduct.mockImplementation(async (_vendorId: number, id: number, patch: { status: string }) => ({ ...draft(id), ...patch }));
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/products/bulk-status", payload: { productIds: [1, 2], status: "inactive" } });
    expect(res.json()).toMatchObject({ updated: 2, failed: 0 });
    expect(mocks.updateVendorProduct).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("limits a request to 200 products", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST", url: "/vendor/products/bulk-status",
      payload: { productIds: Array.from({ length: 201 }, (_, i) => i + 1), status: "active" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain("en fazla 200 ürün");
    expect(mocks.findVendorProduct).not.toHaveBeenCalled();
    await app.close();
  });
});

const boundary = "----gulumsalim-panel-test";
const upload = (app: FastifyInstance, query = "", size = 16) =>
  app.inject({
    method: "POST",
    url: `/vendor/products/55/images${query}`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
      Buffer.alloc(size, 1),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });

describe("product photos (I8, M3)", () => {
  beforeEach(() => {
    mocks.findVendorProduct.mockResolvedValue(draft(55));
    mocks.saveProductImage.mockResolvedValue("/uploads/products/7/d.webp");
  });

  it("lets a defect photo in when the 8-photo gallery is full", async () => {
    mocks.listProductImages.mockResolvedValue(Array.from({ length: 8 }, (_, i) => ({ id: i, isDefectPhoto: false })));
    mocks.insertProductImageWithinCap.mockResolvedValue({ id: 99, url: "/uploads/products/7/d.webp", isDefectPhoto: true, reReviewStatus: null });
    const app = await buildApp();
    const res = await upload(app, "?isDefectPhoto=true");
    expect(res.statusCode).toBe(201);
    expect(mocks.insertProductImageWithinCap).toHaveBeenCalledWith(55, "/uploads/products/7/d.webp", true, { vendorType: "business" });
    await app.close();
  });

  it("caps defect photos separately at 3", async () => {
    mocks.listProductImages.mockResolvedValue(Array.from({ length: 3 }, (_, i) => ({ id: i, isDefectPhoto: true })));
    const app = await buildApp();
    const res = await upload(app, "?isDefectPhoto=true");
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toContain("en fazla 3 kusur fotoğrafı");
    expect(mocks.saveProductImage).not.toHaveBeenCalled();
    await app.close();
  });

  it("answers an oversized photo with a Turkish 413 instead of the raw Fastify text", async () => {
    mocks.listProductImages.mockResolvedValue([]);
    const app = await buildApp();
    const res = await upload(app, "", 12 * 1024 * 1024 + 10);
    expect(res.statusCode).toBe(413);
    expect(res.json().error.message).toContain("12 MB");
    expect(mocks.saveProductImage).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("PATCH clearing optional fields (M1, M8)", () => {
  it("clears weight/dimensions and the size chart with null and drops emptied attributes", async () => {
    mocks.findVendorProduct.mockResolvedValue(draft(8));
    mocks.updateVendorProduct.mockImplementation(async (_vendorId: number, id: number, patch: Record<string, unknown>) => ({ ...draft(id), ...patch }));
    const app = await buildApp();
    const res = await app.inject({
      method: "PATCH",
      url: "/vendor/products/8",
      payload: { weightGrams: null, widthCm: null, heightCm: 12.25, lengthCm: null, sizeChart: null, attributes: { Materyal: "İpek", Desen: "" } },
    });
    expect(res.statusCode).toBe(200);
    const patch = mocks.updateVendorProduct.mock.calls[0]![2] as Record<string, unknown>;
    expect(patch).toMatchObject({ weightGrams: null, widthCm: null, heightCm: "12.3", lengthCm: null, sizeChart: null, attributes: { Materyal: "İpek" } });
    await app.close();
  });

  it("refuses prices that do not fit numeric(10,2)", async () => {
    mocks.findVendorProduct.mockResolvedValue(draft(8));
    const app = await buildApp();
    const res = await app.inject({ method: "PATCH", url: "/vendor/products/8", payload: { basePrice: 100_000_000 } });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain("99.999.999,99");
    expect(mocks.updateVendorProduct).not.toHaveBeenCalled();
    await app.close();
  });
});
