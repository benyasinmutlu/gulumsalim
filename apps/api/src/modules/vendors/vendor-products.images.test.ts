import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findVendorProduct: vi.fn(),
  listProductImages: vi.fn(),
  insertProductImageWithinCap: vi.fn(),
  saveProductImage: vi.fn(),
  deleteObject: vi.fn(async () => undefined),
}));

vi.mock("./vendor-products.repository", () => ({
  DuplicateVariantError: class extends Error {},
  MAX_PRODUCT_IMAGES: 8,
  deleteProductImageById: vi.fn(),
  deleteProductVariant: vi.fn(),
  deleteVendorProduct: vi.fn(),
  findProductBySlugAnyVendor: vi.fn(),
  findVendorProductFingerprints: vi.fn(),
  findProductImageOwnedByVendor: vi.fn(),
  findVariantOwnedByVendor: vi.fn(),
  findVendorProduct: mocks.findVendorProduct,
  hasDefectPhoto: vi.fn(),
  insertProductImageWithinCap: mocks.insertProductImageWithinCap,
  insertProductVariant: vi.fn(),
  insertVendorProduct: vi.fn(),
  listProductImages: mocks.listProductImages,
  recordProductSlugChange: vi.fn(),
  listProductVariants: vi.fn(async () => []),
  listVendorProducts: vi.fn(),
  setPrimaryProductImage: vi.fn(),
  updateProductVariant: vi.fn(),
  updateVendorProduct: vi.fn(),
}));
vi.mock("./vendor.repository", () => ({ findVendorById: vi.fn() }));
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
vi.mock("./image-upload.service", () => ({ InvalidImageError: class extends Error {}, saveProductImage: mocks.saveProductImage }));
vi.mock("../../lib/storage", () => ({ deleteObject: mocks.deleteObject }));
vi.mock("../product-intelligence/enrichment/pipeline", () => ({ enrichProduct: vi.fn() }));
vi.mock("../product-intelligence/category-resolver", () => ({ resolveCategoryValue: vi.fn() }));

import vendorProductsRoutes from "./vendor-products.routes";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(multipart);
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

const boundary = "----gulumsalim-test";
const upload = (app: FastifyInstance) =>
  app.inject({
    method: "POST",
    url: "/vendor/products/55/images",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload:
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n` +
      `fake-image-bytes\r\n--${boundary}--\r\n`,
  });

// bkz. listeleme denetimi PL-26.
describe("POST /vendor/products/:id/images cap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findVendorProduct.mockResolvedValue({ id: 55, vendorId: 7, status: "draft" });
    mocks.saveProductImage.mockResolvedValue("/uploads/products/7/a.webp");
  });

  it("refuses before reading or storing the file when the cap is already reached", async () => {
    mocks.listProductImages.mockResolvedValue(Array.from({ length: 8 }, (_, i) => ({ id: i })));
    const app = await buildApp();
    const res = await upload(app);
    expect(res.statusCode).toBe(409);
    expect(mocks.saveProductImage).not.toHaveBeenCalled();
    expect(mocks.insertProductImageWithinCap).not.toHaveBeenCalled();
    await app.close();
  });

  it("deletes the stored file when a concurrent upload filled the last slot", async () => {
    mocks.listProductImages.mockResolvedValue(Array.from({ length: 7 }, (_, i) => ({ id: i })));
    mocks.insertProductImageWithinCap.mockResolvedValue(null);
    const app = await buildApp();
    const res = await upload(app);
    expect(res.statusCode).toBe(409);
    expect(mocks.insertProductImageWithinCap).toHaveBeenCalledWith(55, "/uploads/products/7/a.webp", false, { vendorType: undefined });
    expect(mocks.deleteObject).toHaveBeenCalledWith("/uploads/products/7/a.webp");
    await app.close();
  });

  it("inserts under the cap and returns 201", async () => {
    mocks.listProductImages.mockResolvedValue([]);
    mocks.insertProductImageWithinCap.mockResolvedValue({ id: 99, url: "/uploads/products/7/a.webp", isPrimary: true });
    const app = await buildApp();
    const res = await upload(app);
    expect(res.statusCode).toBe(201);
    expect(mocks.deleteObject).not.toHaveBeenCalled();
    await app.close();
  });
});
