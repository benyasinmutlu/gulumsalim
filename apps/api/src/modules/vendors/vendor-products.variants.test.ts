import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findVendorProduct: vi.fn(),
  findVendorById: vi.fn(),
  findVariantOwnedByVendor: vi.fn(),
  insertProductVariant: vi.fn(),
  updateProductVariant: vi.fn(),
  deleteProductVariant: vi.fn(),
  deleteVendorProduct: vi.fn(),
  DuplicateVariantError: class DuplicateVariantError extends Error {},
}));

vi.mock("./vendor-products.repository", () => ({
  DuplicateVariantError: mocks.DuplicateVariantError,
  deleteProductImageById: vi.fn(),
  deleteProductVariant: mocks.deleteProductVariant,
  deleteVendorProduct: mocks.deleteVendorProduct,
  findProductBySlugAnyVendor: vi.fn(),
  findVendorProductFingerprints: vi.fn(),
  findProductImageOwnedByVendor: vi.fn(),
  findVariantOwnedByVendor: mocks.findVariantOwnedByVendor,
  findVendorProduct: mocks.findVendorProduct,
  hasDefectPhoto: vi.fn(),
  insertProductImage: vi.fn(),
  insertProductVariant: mocks.insertProductVariant,
  insertVendorProduct: vi.fn(),
  listProductImages: vi.fn(),
  recordProductSlugChange: vi.fn(),
  listProductVariants: vi.fn(async () => []),
  listVendorProducts: vi.fn(),
  setPrimaryProductImage: vi.fn(),
  updateProductVariant: mocks.updateProductVariant,
  updateVendorProduct: vi.fn(),
}));
vi.mock("./vendor.repository", () => ({ findVendorById: mocks.findVendorById }));
vi.mock("../catalog/product-moderation.repository", () => ({ isProductUnderAdminTakedown: vi.fn(async () => false) }));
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

const product = { id: 55, vendorId: 7, slug: "elbise", stock: 3, basePrice: "520.00", compareAtPrice: null, name: "Elbise", status: "active" };

describe("POST /vendor/products/:id/variants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findVendorProduct.mockResolvedValue(product);
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "business" });
    mocks.insertProductVariant.mockImplementation(async (_id: number, data: object) => ({ id: 1, ...data }));
  });

  // bkz. listeleme denetimi PL-1: alan TAM birim fiyattır, fark değil.
  it("rejects a variant price below half of the product price (the '+20' mistake)", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/55/variants", payload: { size: "XL", priceOverride: 20, stock: 2 } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("variant_price");
    expect(response.json().error.message).toContain("TAM satış fiyatı");
    expect(mocks.insertProductVariant).not.toHaveBeenCalled();
    await app.close();
  });

  it("accepts a full variant price and an omitted price", async () => {
    const app = await buildApp();
    expect((await app.inject({ method: "POST", url: "/vendor/products/55/variants", payload: { size: "XL", priceOverride: 540, stock: 2 } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/vendor/products/55/variants", payload: { size: "L", stock: 2 } })).statusCode).toBe(201);
    await app.close();
  });

  it("rejects a variant price above the struck-through old price", async () => {
    mocks.findVendorProduct.mockResolvedValue({ ...product, basePrice: "100.00", compareAtPrice: "150.00" });
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/55/variants", payload: { size: "M", priceOverride: 160, stock: 1 } });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  // bkz. listeleme denetimi PL-16
  it("is forbidden for individual sellers", async () => {
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "individual" });
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/55/variants", payload: { size: "M", stock: 500 } });
    expect(response.statusCode).toBe(403);
    expect(mocks.insertProductVariant).not.toHaveBeenCalled();
    await app.close();
  });

  // bkz. listeleme denetimi PL-11
  it("requires a size or a colour and maps duplicates to 409", async () => {
    const app = await buildApp();
    expect((await app.inject({ method: "POST", url: "/vendor/products/55/variants", payload: { stock: 1 } })).statusCode).toBe(400);
    mocks.insertProductVariant.mockRejectedValueOnce(new mocks.DuplicateVariantError());
    expect((await app.inject({ method: "POST", url: "/vendor/products/55/variants", payload: { size: "M", stock: 1 } })).statusCode).toBe(409);
    await app.close();
  });
});

describe("PATCH/DELETE /vendor/products/:id/variants/:variantId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findVendorProduct.mockResolvedValue(product);
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "business" });
    mocks.findVariantOwnedByVendor.mockResolvedValue({ id: 9, productId: 55, size: "M", color: null });
    mocks.updateProductVariant.mockImplementation(async (id: number, data: object) => ({ id, ...data }));
  });

  // bkz. listeleme denetimi PL-26
  it("returns 404 when the variant belongs to another product of the same vendor", async () => {
    mocks.findVariantOwnedByVendor.mockResolvedValue({ id: 9, productId: 77, size: "M", color: null });
    const app = await buildApp();
    expect((await app.inject({ method: "PATCH", url: "/vendor/products/55/variants/9", payload: { stock: 3 } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/vendor/products/55/variants/9" })).statusCode).toBe(404);
    expect(mocks.updateProductVariant).not.toHaveBeenCalled();
    expect(mocks.deleteProductVariant).not.toHaveBeenCalled();
    await app.close();
  });

  it("applies the same price guard on PATCH", async () => {
    const app = await buildApp();
    expect((await app.inject({ method: "PATCH", url: "/vendor/products/55/variants/9", payload: { priceOverride: 10 } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url: "/vendor/products/55/variants/9", payload: { stock: 4 } })).statusCode).toBe(200);
    await app.close();
  });

  it("forbids individual sellers from patching variants", async () => {
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "individual" });
    const app = await buildApp();
    expect((await app.inject({ method: "PATCH", url: "/vendor/products/55/variants/9", payload: { stock: 400 } })).statusCode).toBe(403);
    await app.close();
  });

  // bkz. listeleme denetimi PL-9
  it("answers 409 with a Turkish hint when the variant is referenced", async () => {
    mocks.deleteProductVariant.mockResolvedValue({ status: "blocked", reason: "orders" });
    const app = await buildApp();
    const response = await app.inject({ method: "DELETE", url: "/vendor/products/55/variants/9" });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain("stoğunu 0");
    mocks.deleteProductVariant.mockResolvedValue({ status: "deleted" });
    expect((await app.inject({ method: "DELETE", url: "/vendor/products/55/variants/9" })).statusCode).toBe(200);
    await app.close();
  });
});

// bkz. listeleme denetimi PL-9: feed'e bağlı ürün 500 yerine açıklamalı 409 döner.
describe("DELETE /vendor/products/:id", () => {
  it("answers 409 for a product linked to an active feed source", async () => {
    mocks.deleteVendorProduct.mockResolvedValue({ deleted: false, blockedByFeed: true });
    const app = await buildApp();
    const response = await app.inject({ method: "DELETE", url: "/vendor/products/55" });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain("XML/feed");
    await app.close();
  });
});
