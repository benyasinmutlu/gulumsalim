import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findActiveVendorBySlugPublic: vi.fn(),
  incrementVendorViewCount: vi.fn(),
  listActiveProducts: vi.fn(),
  recordContentEvent: vi.fn(),
}));

vi.mock("../../db/client", () => ({ db: {} }));
vi.mock("../catalog/catalog.repository", () => ({ listActiveProducts: mocks.listActiveProducts }));
vi.mock("../../lib/view-history", () => ({}));
vi.mock("./vendor.repository", () => ({
  findActiveVendorBySlugPublic: mocks.findActiveVendorBySlugPublic,
  incrementVendorViewCount: mocks.incrementVendorViewCount,
}));
vi.mock("./vendor-follow.repository", () => ({ isFollowingVendor: vi.fn() }));
vi.mock("../questions/questions.repository", () => ({ getVendorQuestionCount: vi.fn().mockResolvedValue(0) }));
vi.mock("./vendor-reviews.repository", () => ({ getVendorReviewSummary: vi.fn().mockResolvedValue({ average: null, total: 0 }) }));
vi.mock("./vendor-store-content.repository", () => ({}));
vi.mock("./vendor-complaints.repository", () => ({ DuplicateOpenComplaintError: class extends Error {} }));
vi.mock("./vendor-promo-banners.repository", () => ({}));
vi.mock("../analytics/content-analytics.repository", () => ({ recordContentEvent: mocks.recordContentEvent }));
vi.mock("./vendor-orders.stats", () => ({ computeVendorSuccessRate: () => null }));

import publicVendorsRoutes from "./public-vendors.routes";

async function buildApp(session: Record<string, unknown>): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireCustomer", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.decorate("vendorComplaintRateLimit", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: Record<string, unknown> }).session = session;
    done();
  });
  await app.register(publicVendorsRoutes);
  await app.ready();
  return app;
}

const storefront = { id: 3, storeName: "Örnek", storeSlug: "ornek", deliveredCount: 0, refundedCount: 0 };

// Onay bekleyen/askıdaki satıcı kendi mağazasını panelden önizleyebilir
// (herkese açık değil) ve kendi ziyareti "Mağaza Ziyaretçisi"ne sayılmaz.
describe("GET /vendors/:slug owner preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.incrementVendorViewCount.mockResolvedValue(undefined);
    mocks.recordContentEvent.mockResolvedValue(undefined);
    mocks.listActiveProducts.mockResolvedValue([]);
  });

  it("passes the session vendor to the lookup and marks a pending store as a preview", async () => {
    mocks.findActiveVendorBySlugPublic.mockResolvedValue({ ...storefront, status: "pending" });
    const app = await buildApp({ vendorId: 3 });
    const response = await app.inject({ method: "GET", url: "/vendors/ornek" });
    expect(response.statusCode).toBe(200);
    expect(mocks.findActiveVendorBySlugPublic).toHaveBeenCalledWith("ornek", 3);
    expect(response.json().vendor).toMatchObject({ ownerPreview: true, ownerPreviewStatus: "pending" });
    expect(response.json().vendor.status).toBeUndefined();
    expect(mocks.listActiveProducts).toHaveBeenCalledWith(expect.objectContaining({ vendorId: 3, includeInactiveVendor: true }));
    expect(mocks.incrementVendorViewCount).not.toHaveBeenCalled();
    expect(mocks.recordContentEvent).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not count the owner's own visit to an active store", async () => {
    mocks.findActiveVendorBySlugPublic.mockResolvedValue({ ...storefront, status: "active" });
    const app = await buildApp({ vendorId: 3 });
    const response = await app.inject({ method: "GET", url: "/vendors/ornek" });
    expect(response.json().vendor.ownerPreview).toBeUndefined();
    expect(mocks.listActiveProducts).toHaveBeenCalledWith(expect.objectContaining({ includeInactiveVendor: false }));
    expect(mocks.incrementVendorViewCount).not.toHaveBeenCalled();
    await app.close();
  });

  it("counts other visitors and gives them no owner context", async () => {
    mocks.findActiveVendorBySlugPublic.mockResolvedValue({ ...storefront, status: "active" });
    const app = await buildApp({ customerId: 9 });
    const response = await app.inject({ method: "GET", url: "/vendors/ornek" });
    expect(response.statusCode).toBe(200);
    expect(mocks.findActiveVendorBySlugPublic).toHaveBeenCalledWith("ornek", undefined);
    expect(mocks.incrementVendorViewCount).toHaveBeenCalledWith(3);
    expect(mocks.recordContentEvent).toHaveBeenCalledWith("vendor", 3, "view");
    await app.close();
  });
});
