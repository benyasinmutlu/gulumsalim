import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findVendorProduct: vi.fn(),
  updateVendorProduct: vi.fn(),
  updateVendorProductWithReview: vi.fn(),
  listProductVariants: vi.fn(async () => []),
  hasDefectPhoto: vi.fn(async () => true),
  findVendorById: vi.fn(),
  isProductUnderAdminTakedown: vi.fn(),
  duplicateVendorProduct: vi.fn(),
}));

vi.mock("./vendor-products.repository", () => ({
  DuplicateVariantError: class extends Error {},
  deleteProductImageById: vi.fn(),
  deleteProductVariant: vi.fn(),
  deleteVendorProduct: vi.fn(),
  duplicateVendorProduct: mocks.duplicateVendorProduct,
  findProductBySlugAnyVendor: vi.fn(),
  findVendorProductFingerprints: vi.fn(),
  findProductImageOwnedByVendor: vi.fn(),
  findVariantOwnedByVendor: vi.fn(),
  findVendorProduct: mocks.findVendorProduct,
  hasDefectPhoto: mocks.hasDefectPhoto,
  insertProductImage: vi.fn(),
  insertProductVariant: vi.fn(),
  insertVendorProduct: vi.fn(),
  listProductImages: vi.fn(),
  recordProductSlugChange: vi.fn(),
  listProductVariants: mocks.listProductVariants,
  listVendorProducts: vi.fn(),
  setPrimaryProductImage: vi.fn(),
  updateProductVariant: vi.fn(),
  updateVendorProduct: mocks.updateVendorProduct,
  updateVendorProductWithReview: mocks.updateVendorProductWithReview,
}));
vi.mock("./vendor.repository", () => ({ findVendorById: mocks.findVendorById }));
vi.mock("../catalog/product-moderation.repository", () => ({ isProductUnderAdminTakedown: mocks.isProductUnderAdminTakedown }));
vi.mock("../catalog/product-readiness.repository", () => ({
  assertProductReadyForPublication: vi.fn(async () => undefined),
  ProductNotReadyError: class extends Error {},
}));
vi.mock("../catalog/search-index.service", () => ({
  removeProductFromIndex: vi.fn(async () => undefined),
  syncProductToIndex: vi.fn(async () => undefined),
  syncProductToIndexInBackground: vi.fn(),
}));
vi.mock("../notifications/product-notification-triggers", () => ({
  notifyFavoritersOfPriceDrop: vi.fn(async () => undefined),
  notifyFollowersOfNewProduct: vi.fn(async () => undefined),
}));
vi.mock("./image-upload.service", () => ({ InvalidImageError: class extends Error {}, saveProductImage: vi.fn() }));
vi.mock("../product-intelligence/enrichment/pipeline", () => ({ enrichProduct: vi.fn() }));
vi.mock("../product-intelligence/category-resolver", () => ({ resolveCategoryValue: vi.fn() }));

import vendorProductsRoutes from "./vendor-products.routes";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(vendorProductsRoutes);
  await app.ready();
  return app;
}

const product = { id: 55, vendorId: 7, slug: "sal", stock: 3, hasDefect: false, basePrice: "100.00", compareAtPrice: null, name: "Şal" };

// bkz. güvenlik denetimi M2: satıcı admin moderasyonunu geri alamamalı.
describe("PATCH /vendor/products/:id moderation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateVendorProduct.mockImplementation(async (_vendorId: number, _id: number, data: object) => ({ ...product, ...data }));
    // Bireysel satıcı düzenlemesi kilitli satıra göre karar veren yoldan yazılır.
    mocks.updateVendorProductWithReview.mockImplementation(
      async (_vendorId: number, _id: number, data: object, decide: (locked: object) => string | null) => {
        const locked = await mocks.findVendorProduct();
        const reReviewStatus = decide(locked);
        return { product: { ...locked, ...data, ...(reReviewStatus ? { status: reReviewStatus } : {}) }, reReviewStatus };
      },
    );
  });

  it.each([
    ["business", "rejected"],
    ["business", "inactive"],
    ["individual", "inactive"],
  ])("refuses to republish a %s vendor's product taken down by an admin (%s)", async (vendorType, status) => {
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType });
    mocks.findVendorProduct.mockResolvedValue({ ...product, status });
    mocks.isProductUnderAdminTakedown.mockResolvedValue(true);
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/products/55", payload: { status: "active" } });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe("admin_takedown");
    expect(mocks.updateVendorProduct).not.toHaveBeenCalled();
    await app.close();
  });

  it("still lets the vendor send a taken-down product back for review", async () => {
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "individual" });
    mocks.findVendorProduct.mockResolvedValue({ ...product, status: "inactive" });
    mocks.isProductUnderAdminTakedown.mockResolvedValue(true);
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/products/55", payload: { status: "pending" } });
    expect(response.statusCode).toBe(200);
    expect(mocks.updateVendorProductWithReview).toHaveBeenCalledWith(7, 55, expect.objectContaining({ status: "pending" }), expect.any(Function));
    expect(response.json().status).toBe("pending");
    await app.close();
  });

  it("lets a vendor reactivate a product it paused itself", async () => {
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "individual" });
    mocks.findVendorProduct.mockResolvedValue({ ...product, status: "inactive" });
    mocks.isProductUnderAdminTakedown.mockResolvedValue(false);
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/products/55", payload: { status: "active" } });
    expect(response.statusCode).toBe(200);
    expect(mocks.isProductUnderAdminTakedown).toHaveBeenCalledWith(55);
    await app.close();
  });
});

// Kopyalama, admin'in ret/yayından kaldırma kararını yeni bir taslakla atlatmamalı.
describe("POST /vendor/products/:id/duplicate moderation", () => {
  const requestId = "0b5a4a7e-7c2f-4a39-9d3a-2a9c1c7e5f10";

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "business" });
    mocks.duplicateVendorProduct.mockResolvedValue({ id: 99, status: "draft" });
  });

  it("refuses to copy a rejected product", async () => {
    mocks.findVendorProduct.mockResolvedValue({ ...product, status: "rejected" });
    mocks.isProductUnderAdminTakedown.mockResolvedValue(false);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/55/duplicate", payload: { requestId } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("admin_takedown");
    expect(mocks.duplicateVendorProduct).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses to copy a product an admin took down", async () => {
    mocks.findVendorProduct.mockResolvedValue({ ...product, status: "inactive" });
    mocks.isProductUnderAdminTakedown.mockResolvedValue(true);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/55/duplicate", payload: { requestId } });
    expect(response.statusCode).toBe(409);
    expect(mocks.duplicateVendorProduct).not.toHaveBeenCalled();
    await app.close();
  });

  it("copies a product with no admin takedown", async () => {
    mocks.findVendorProduct.mockResolvedValue({ ...product, status: "active" });
    mocks.isProductUnderAdminTakedown.mockResolvedValue(false);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/55/duplicate", payload: { requestId } });
    expect(response.statusCode).toBe(201);
    expect(mocks.duplicateVendorProduct).toHaveBeenCalledWith(7, 55, requestId);
    await app.close();
  });

  it("returns 404 for a product the vendor does not own", async () => {
    mocks.findVendorProduct.mockResolvedValue(null);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/55/duplicate", payload: { requestId } });
    expect(response.statusCode).toBe(404);
    expect(mocks.duplicateVendorProduct).not.toHaveBeenCalled();
    await app.close();
  });
});
