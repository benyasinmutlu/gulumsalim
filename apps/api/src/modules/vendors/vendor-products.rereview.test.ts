import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PRODUCT_RE_REVIEW_DRAFT_MESSAGE, PRODUCT_RE_REVIEW_PENDING_MESSAGE } from "./vendor-products.review";

// bkz. vendor-products.review.ts: bireysel satıcıda onaylanmış ürünün
// denetlenen içeriği değişince ürün yeniden onaya düşer.
const mocks = vi.hoisted(() => ({
  findVendorProduct: vi.fn(),
  updateVendorProduct: vi.fn(),
  updateVendorProductWithReview: vi.fn(),
  listProductImages: vi.fn(),
  insertProductImageWithinCap: vi.fn(),
  deleteProductImageById: vi.fn(),
  findProductImageOwnedByVendor: vi.fn(),
  reorderVendorProductImages: vi.fn(),
  setVendorProductVideo: vi.fn(),
  saveProductImage: vi.fn(),
  saveVideo: vi.fn(),
  findVendorById: vi.fn(),
  isProductUnderAdminTakedown: vi.fn(async () => false),
  syncProductToIndex: vi.fn(async () => undefined),
  syncProductToIndexInBackground: vi.fn(),
  notifyFavoritersOfPriceDrop: vi.fn(async () => undefined),
  deleteObject: vi.fn(async () => undefined),
}));

vi.mock("./vendor-products.repository", () => ({
  DuplicateVariantError: class extends Error {},
  MAX_PRODUCT_IMAGES: 8,
  deleteProductImageById: mocks.deleteProductImageById,
  deleteProductVariant: vi.fn(),
  deleteVendorProduct: vi.fn(),
  duplicateVendorProduct: vi.fn(),
  findProductBySlugAnyVendor: vi.fn(),
  findVendorProductFingerprints: vi.fn(),
  findProductImageOwnedByVendor: mocks.findProductImageOwnedByVendor,
  findVariantOwnedByVendor: vi.fn(),
  findVendorProduct: mocks.findVendorProduct,
  hasDefectPhoto: vi.fn(async () => true),
  insertProductImageWithinCap: mocks.insertProductImageWithinCap,
  insertProductVariant: vi.fn(),
  insertVendorProduct: vi.fn(),
  listProductImages: mocks.listProductImages,
  recordProductSlugChange: vi.fn(),
  reorderVendorProductImages: mocks.reorderVendorProductImages,
  listProductVariants: vi.fn(async () => []),
  listVendorProducts: vi.fn(),
  setPrimaryProductImage: vi.fn(),
  setVendorProductVideo: mocks.setVendorProductVideo,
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
  syncProductToIndex: mocks.syncProductToIndex,
  syncProductToIndexInBackground: mocks.syncProductToIndexInBackground,
}));
vi.mock("../notifications/product-notification-triggers", () => ({
  notifyFavoritersOfPriceDrop: mocks.notifyFavoritersOfPriceDrop,
  notifyFollowersOfNewProduct: vi.fn(async () => undefined),
}));
vi.mock("./image-upload.service", () => ({ InvalidImageError: class extends Error {}, saveProductImage: mocks.saveProductImage }));
vi.mock("../../lib/video-upload", () => ({ InvalidVideoError: class extends Error {}, saveVideo: mocks.saveVideo }));
vi.mock("../../lib/storage", () => ({ deleteObject: mocks.deleteObject }));
vi.mock("../../lib/media-references", () => ({ deleteUnreferencedMedia: vi.fn(async () => undefined), productMediaPrefixes: vi.fn(() => []) }));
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

const approvedBag = {
  id: 55,
  vendorId: 7,
  status: "active",
  name: "Kahverengi deri çanta",
  slug: "kahverengi-deri-canta",
  brand: "Markasız",
  categoryId: 12,
  description: "Az kullanılmış.",
  attributes: { Renk: "Kahverengi" },
  condition: "very_good",
  isSecondHand: true,
  hasDefect: false,
  defectDescription: null,
  basePrice: "150.00",
  compareAtPrice: null,
  stock: 1,
  packageUnits: 1,
  firstPublishedAt: new Date("2026-11-01T10:00:00.000Z"),
  videoUrl: null,
};

let lockedRow: Record<string, unknown> = approvedBag;

function useVendor(vendorType: "individual" | "business") {
  mocks.findVendorById.mockResolvedValue({ id: 7, vendorType, storeName: "Dükkan" });
}

function useProduct(overrides: Record<string, unknown> = {}) {
  lockedRow = { ...approvedBag, ...overrides };
  mocks.findVendorProduct.mockResolvedValue(lockedRow);
}

const patch = (app: FastifyInstance, payload: object) => app.inject({ method: "PATCH", url: "/vendor/products/55", payload });

beforeEach(() => {
  vi.clearAllMocks();
  useProduct();
  mocks.updateVendorProduct.mockImplementation(async (_vendorId: number, _id: number, data: object) => ({ ...lockedRow, ...data, status: (data as { status?: string }).status ?? lockedRow.status }));
  // Gerçek repository gibi: karar KİLİTLİ satıra göre verilir, durumla birlikte yazılır.
  mocks.updateVendorProductWithReview.mockImplementation(
    async (_vendorId: number, _id: number, data: { status?: string }, decide: (locked: object) => string | null) => {
      const reReviewStatus = decide(lockedRow);
      return {
        product: { ...lockedRow, ...data, status: reReviewStatus ?? data.status ?? lockedRow.status },
        reReviewStatus,
      };
    },
  );
});

describe("PATCH /vendor/products/:id re-review (individual seller)", () => {
  it("sends the counterfeit-rename abuse back to admin review and hides it", async () => {
    useVendor("individual");
    const app = await buildApp();
    const response = await patch(app, { name: "Louis Vuitton Neverfull", brand: "Louis Vuitton", basePrice: 1500 });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe("pending");
    expect(body.reReviewRequired).toBe(true);
    expect(body.reReviewMessage).toBe(PRODUCT_RE_REVIEW_PENDING_MESSAGE);
    expect(mocks.updateVendorProduct).not.toHaveBeenCalled();
    // Aynı arama senkronu "visible=false" dokümanı yazar (pending ürün gizli).
    expect(mocks.syncProductToIndex).toHaveBeenCalledWith(55);
    // first_published_at istemci tarafından hiç yazılmaz (0083 tetikleyicisi korur).
    expect(mocks.updateVendorProductWithReview.mock.calls[0]![2]).not.toHaveProperty("firstPublishedAt");
    await app.close();
  });

  it.each([
    ["a price change within 30%", { basePrice: 190 }],
    ["an unchanged form re-save", { name: approvedBag.name, brand: "markasız", categoryId: 12, basePrice: 150, compareAtPrice: null, isSecondHand: true, condition: "very_good", hasDefect: false, attributes: { Renk: "Kahverengi" } }],
    ["a shipping-info change", { weightGrams: 800, widthCm: 30, freeShipping: true }],
    ["a stock-only change", { stock: 5 }],
  ])("keeps the product live for %s", async (_label, payload) => {
    useVendor("individual");
    const app = await buildApp();
    const response = await patch(app, payload);
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe("active");
    expect(response.json().reReviewRequired).toBe(false);
    await app.close();
  });

  it.each([[196], [104]])("re-queues a price change beyond 30%% (150 -> %d)", async (basePrice) => {
    useVendor("individual");
    const app = await buildApp();
    const response = await patch(app, { basePrice });
    expect(response.json().status).toBe("pending");
    expect(response.json().reReviewRequired).toBe(true);
    // Gizlenen ürün için fiyat düşüşü bildirimi gönderilmez.
    expect(mocks.notifyFavoritersOfPriceDrop).not.toHaveBeenCalled();
    await app.close();
  });

  it("decides on the locked row, not the earlier read", async () => {
    useVendor("individual");
    const app = await buildApp();
    // Okumadan sonra admin ürünü yayına aldı: karar kilitli satırda verilmeli.
    mocks.findVendorProduct.mockResolvedValue({ ...approvedBag, status: "pending" });
    lockedRow = { ...approvedBag, status: "active" };
    const response = await patch(app, { description: "Orijinal, faturalı." });
    expect(response.json().status).toBe("pending");
    await app.close();
  });

  it("moves a seller-paused product to draft so it cannot be reactivated unreviewed", async () => {
    useVendor("individual");
    useProduct({ status: "inactive" });
    const app = await buildApp();
    const response = await patch(app, { name: "Siyah deri çanta" });
    expect(response.json().status).toBe("draft");
    expect(response.json().reReviewMessage).toBe(PRODUCT_RE_REVIEW_DRAFT_MESSAGE);
    await app.close();
  });

  it("re-queues instead of reactivating when a paused product is edited and resumed together", async () => {
    useVendor("individual");
    useProduct({ status: "inactive" });
    const app = await buildApp();
    const response = await patch(app, { status: "active", name: "Siyah deri çanta" });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe("pending");
    await app.close();
  });

  it("still lets the seller resume a paused product without moderated changes", async () => {
    useVendor("individual");
    useProduct({ status: "inactive" });
    const app = await buildApp();
    const response = await patch(app, { status: "active" });
    expect(response.json().status).toBe("active");
    expect(response.json().reReviewRequired).toBe(false);
    await app.close();
  });

  it.each(["draft", "pending", "rejected"])("still refuses %s -> active for individual sellers", async (status) => {
    useVendor("individual");
    useProduct({ status });
    const app = await buildApp();
    const response = await patch(app, { status: "active" });
    expect(response.statusCode).toBe(403);
    expect(mocks.updateVendorProductWithReview).not.toHaveBeenCalled();
    await app.close();
  });

  it.each(["draft", "pending", "rejected"])("refuses %s -> inactive (the old detour to active)", async (status) => {
    useVendor("individual");
    useProduct({ status });
    const app = await buildApp();
    const response = await patch(app, { status: "inactive" });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe("individual_pause_requires_live");
    expect(mocks.updateVendorProductWithReview).not.toHaveBeenCalled();
    await app.close();
  });

  it("lets an individual seller pause a live product", async () => {
    useVendor("individual");
    const app = await buildApp();
    const response = await patch(app, { status: "inactive" });
    expect(response.json().status).toBe("inactive");
    await app.close();
  });
});

describe("PATCH /vendor/products/:id business seller", () => {
  it("keeps today's behaviour: moderated edits stay live", async () => {
    useVendor("business");
    const app = await buildApp();
    const response = await patch(app, { name: "Yeni ad", brand: "Yeni marka", basePrice: 1500 });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe("active");
    expect(response.json().reReviewRequired).toBe(false);
    expect(mocks.updateVendorProductWithReview).not.toHaveBeenCalled();
    expect(mocks.updateVendorProduct).toHaveBeenCalledWith(7, 55, expect.not.objectContaining({ status: "pending" }));
    await app.close();
  });

  it("can still move a draft to inactive", async () => {
    useVendor("business");
    useProduct({ status: "draft" });
    const app = await buildApp();
    const response = await patch(app, { status: "inactive" });
    expect(response.statusCode).toBe(200);
    await app.close();
  });
});

const boundary = "----gulumsalim-rereview";
const multipartBody = (filename: string, type: string) =>
  `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n` +
  `fake-bytes\r\n--${boundary}--\r\n`;

describe("media changes", () => {
  it("re-queues on image upload for individual sellers and reports it", async () => {
    useVendor("individual");
    mocks.listProductImages.mockResolvedValue([{ id: 1 }]);
    mocks.saveProductImage.mockResolvedValue("/uploads/products/7/b.webp");
    mocks.insertProductImageWithinCap.mockResolvedValue({ id: 99, url: "/uploads/products/7/b.webp", isPrimary: false, reReviewStatus: "pending" });
    const app = await buildApp();
    const response = await app.inject({
      method: "POST",
      url: "/vendor/products/55/images",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody("b.jpg", "image/jpeg"),
    });
    expect(response.statusCode).toBe(201);
    expect(mocks.insertProductImageWithinCap).toHaveBeenCalledWith(55, "/uploads/products/7/b.webp", false, { vendorType: "individual" });
    expect(response.json()).toMatchObject({ id: 99, reReviewRequired: true, productStatus: "pending", reReviewMessage: PRODUCT_RE_REVIEW_PENDING_MESSAGE });
    expect(mocks.syncProductToIndexInBackground).toHaveBeenCalledWith(55, "görsel yükleme");
    await app.close();
  });

  it("re-queues on image delete for individual sellers", async () => {
    useVendor("individual");
    mocks.findProductImageOwnedByVendor.mockResolvedValue({ id: 3, productId: 55, url: "/uploads/products/7/c.webp", isDefectPhoto: false });
    mocks.listProductImages.mockResolvedValue([{ id: 3, isDefectPhoto: false }, { id: 4, isDefectPhoto: false }]);
    mocks.deleteProductImageById.mockResolvedValue("pending");
    const app = await buildApp();
    const response = await app.inject({ method: "DELETE", url: "/vendor/products/55/images/3" });
    expect(response.statusCode).toBe(200);
    expect(mocks.deleteProductImageById).toHaveBeenCalledWith(3, { productId: 55, vendorType: "individual" });
    expect(response.json()).toMatchObject({ ok: true, reReviewRequired: true, productStatus: "pending" });
    await app.close();
  });

  it("does not re-queue on image reorder", async () => {
    useVendor("individual");
    mocks.reorderVendorProductImages.mockResolvedValue("ok");
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/products/55/images/order", payload: { imageIds: [2, 1] } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(mocks.updateVendorProductWithReview).not.toHaveBeenCalled();
    expect(mocks.updateVendorProduct).not.toHaveBeenCalled();
    await app.close();
  });

  it("re-queues on a seller video upload and hides it from search", async () => {
    useVendor("individual");
    mocks.saveVideo.mockResolvedValue("/uploads/videos/7/v.mp4");
    mocks.setVendorProductVideo.mockResolvedValue({ product: { ...approvedBag, status: "pending", videoUrl: "/uploads/videos/7/v.mp4" }, reReviewStatus: "pending" });
    const app = await buildApp();
    const response = await app.inject({
      method: "POST",
      url: "/vendor/products/55/video",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody("v.mp4", "video/mp4"),
    });
    expect(response.statusCode).toBe(201);
    expect(mocks.setVendorProductVideo).toHaveBeenCalledWith(7, 55, "/uploads/videos/7/v.mp4", "individual");
    expect(response.json()).toMatchObject({ status: "pending", reReviewRequired: true });
    expect(mocks.syncProductToIndexInBackground).toHaveBeenCalledWith(55, "video yükleme");
    await app.close();
  });

  it("passes the business vendor type through so media edits stay live", async () => {
    useVendor("business");
    mocks.findProductImageOwnedByVendor.mockResolvedValue({ id: 3, productId: 55, url: "/uploads/products/7/c.webp", isDefectPhoto: false });
    mocks.listProductImages.mockResolvedValue([{ id: 3, isDefectPhoto: false }, { id: 4, isDefectPhoto: false }]);
    mocks.deleteProductImageById.mockResolvedValue(null);
    const app = await buildApp();
    const response = await app.inject({ method: "DELETE", url: "/vendor/products/55/images/3" });
    expect(response.json()).toEqual({ ok: true, reReviewRequired: false });
    await app.close();
  });
});
