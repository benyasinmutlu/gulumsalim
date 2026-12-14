import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repositories = vi.hoisted(() => ({
  insertVendorSocialPost: vi.fn(),
}));

vi.mock("./vendor-store-content.repository", () => ({
  deleteVendorSocialPost: vi.fn(),
  deleteVendorStoreSlide: vi.fn(),
  insertVendorSocialPost: repositories.insertVendorSocialPost,
  insertVendorStoreSlide: vi.fn(),
  listVendorSocialPosts: vi.fn(),
  listVendorStoreSlides: vi.fn(),
}));

import vendorStoreContentRoutes from "./vendor-store-content.routes";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(vendorStoreContentRoutes);
  await app.ready();
  return app;
}

// bkz. güvenlik denetimi C1: sosyal gönderi görseli başka bir ürünün
// görsel URL'si olursa satıcı hesabını silince o dosya da silinirdi.
describe("POST /vendor/social-posts image ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repositories.insertVendorSocialPost.mockImplementation(async (_vendorId: number, input: object) => ({ id: 1, ...input }));
  });

  const base = { platform: "instagram", postUrl: "https://www.instagram.com/p/abc/" };

  it.each([
    "/uploads/products/12/0f1e2d3c.webp",
    "/uploads/vendors/8/social/0f1e2d3c.webp",
    "/uploads/vendors/7/0f1e2d3c.webp",
    "/uploads/vendors/7/social/../../../products/12/a.webp",
    "https://evil.example/vendors/7/social/a.webp",
  ])("rejects an image that is not this vendor's social upload: %s", async (image) => {
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/social-posts", payload: { ...base, image } });
    expect(response.statusCode).toBe(400);
    expect(repositories.insertVendorSocialPost).not.toHaveBeenCalled();
    await app.close();
  });

  it("accepts the vendor's own uploaded social image and posts without an image", async () => {
    const app = await buildApp();
    const own = await app.inject({
      method: "POST",
      url: "/vendor/social-posts",
      payload: { ...base, image: "/uploads/vendors/7/social/0f1e2d3c.webp" },
    });
    expect(own.statusCode).toBe(201);
    const none = await app.inject({ method: "POST", url: "/vendor/social-posts", payload: base });
    expect(none.statusCode).toBe(201);
    expect(repositories.insertVendorSocialPost).toHaveBeenCalledTimes(2);
    await app.close();
  });
});
