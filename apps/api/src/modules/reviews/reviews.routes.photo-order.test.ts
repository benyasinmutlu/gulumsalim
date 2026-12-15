import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { beforeEach, describe, expect, it, vi } from "vitest";
import errorHandlerPlugin from "../../plugins/error-handler";

const mocks = vi.hoisted(() => ({
  normalizeReviewPhoto: vi.fn(),
  findReviewableOrderItem: vi.fn(),
  submitReview: vi.fn(),
}));

vi.mock("./review-photo", () => ({ maxReviewBytes: 5 * 1024 * 1024, normalizeReviewPhoto: mocks.normalizeReviewPhoto }));
vi.mock("./reviews.repository", () => ({
  findReviewableOrderItem: mocks.findReviewableOrderItem,
  getReviewSummary: vi.fn(),
  listApprovedReviews: vi.fn(),
  listPendingReviewItems: vi.fn(),
  listReviewsByCustomer: vi.fn(),
  reviewPhoto: vi.fn(),
}));
vi.mock("../catalog/catalog.repository", () => ({ findActiveProductIdBySlug: vi.fn(async () => ({ id: 55 })) }));
vi.mock("./reviews.service", () => ({
  AlreadyReviewedError: class extends Error {},
  NotPurchasedError: class extends Error {},
  submitReview: mocks.submitReview,
}));

import reviewsRoutes from "./reviews.routes";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(multipart);
  await app.register(errorHandlerPlugin);
  app.decorate("requireCustomer", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { customerId: number } }).session = { customerId: 7 };
    done();
  });
  await app.register(reviewsRoutes);
  await app.ready();
  return app;
}

const boundary = "----gulumsalim-review";
const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
const post = (app: FastifyInstance, rating: string, comment = "Güzel") =>
  app.inject({
    method: "POST",
    url: "/products/sal/reviews",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload:
      field("rating", rating) + field("comment", comment) +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n` +
      `fake-image-bytes\r\n--${boundary}--\r\n`,
  });

// Fotoğraf (sharp) yalnız kabul edilecek bir istek için çözülmeli.
describe("POST /products/:slug/reviews photo decoding order", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findReviewableOrderItem.mockResolvedValue({ id: 3 });
    mocks.normalizeReviewPhoto.mockResolvedValue("d2VicA==");
    mocks.submitReview.mockResolvedValue({ id: 1 });
  });

  it("does not decode the photo when the customer has nothing to review", async () => {
    mocks.findReviewableOrderItem.mockResolvedValue(null);
    const app = await buildApp();
    const res = await post(app, "5");
    expect(res.statusCode).toBe(403);
    expect(mocks.normalizeReviewPhoto).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not decode the photo when the rating is invalid", async () => {
    const app = await buildApp();
    const res = await post(app, "9");
    expect(res.statusCode).toBe(400);
    expect(mocks.normalizeReviewPhoto).not.toHaveBeenCalled();
    expect(mocks.submitReview).not.toHaveBeenCalled();
    await app.close();
  });

  it("decodes the photo for a valid, eligible review", async () => {
    const app = await buildApp();
    const res = await post(app, "4");
    expect(res.statusCode).toBe(201);
    expect(mocks.normalizeReviewPhoto).toHaveBeenCalledTimes(1);
    expect(mocks.submitReview).toHaveBeenCalledWith(7, 55, { rating: 4, comment: "Güzel", photoWebp: "d2VicA==" });
    await app.close();
  });
});
