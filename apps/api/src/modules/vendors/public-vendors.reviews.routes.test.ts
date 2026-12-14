import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findActiveVendorBySlugPublic: vi.fn(),
  findReviewableVendor: vi.fn(),
  hasCustomerReviewedVendor: vi.fn(),
  insertVendorReview: vi.fn(),
}));

vi.mock("../../db/client", () => ({ db: {} }));
vi.mock("../catalog/catalog.repository", () => ({}));
vi.mock("../../lib/view-history", () => ({}));
vi.mock("./vendor.repository", () => ({ findActiveVendorBySlugPublic: mocks.findActiveVendorBySlugPublic }));
vi.mock("./vendor-follow.repository", () => ({}));
vi.mock("../questions/questions.repository", () => ({}));
vi.mock("./vendor-reviews.repository", () => ({
  findReviewableVendor: mocks.findReviewableVendor,
  getVendorReviewSummary: vi.fn(),
  hasCustomerReviewedVendor: mocks.hasCustomerReviewedVendor,
  insertVendorReview: mocks.insertVendorReview,
  listApprovedVendorReviews: vi.fn(),
}));
vi.mock("./vendor-store-content.repository", () => ({}));
vi.mock("./vendor-complaints.repository", () => ({ DuplicateOpenComplaintError: class extends Error {} }));
vi.mock("./vendor-promo-banners.repository", () => ({}));
vi.mock("../analytics/content-analytics.repository", () => ({}));
vi.mock("./vendor-orders.stats", () => ({}));

import publicVendorsRoutes from "./public-vendors.routes";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireCustomer", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.decorate("vendorComplaintRateLimit", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { customerId: number } }).session = { customerId: 9 };
    done();
  });
  await app.register(publicVendorsRoutes);
  await app.ready();
  return app;
}

// bkz. mağaza denetimi VU-23.
describe("POST /vendors/:slug/reviews eligibility message", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findActiveVendorBySlugPublic.mockResolvedValue({ id: 3, storeName: "Örnek" });
    mocks.findReviewableVendor.mockResolvedValue(null);
  });

  it("tells a customer who already reviewed the store so (409), not to receive an order first", async () => {
    mocks.hasCustomerReviewedVendor.mockResolvedValue(true);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendors/ornek/reviews", payload: { rating: 5 } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toBe("Bu mağazayı zaten değerlendirdiniz");
    expect(mocks.insertVendorReview).not.toHaveBeenCalled();
    await app.close();
  });

  it("keeps the delivered-order requirement message for a customer who never reviewed it", async () => {
    mocks.hasCustomerReviewedVendor.mockResolvedValue(false);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendors/ornek/reviews", payload: { rating: 5 } });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain("teslim almış olmalısınız");
    await app.close();
  });
});
