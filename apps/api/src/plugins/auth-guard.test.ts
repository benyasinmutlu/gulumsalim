import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../modules/vendors/vendor.repository", () => ({ findVendorAccessStatus: vi.fn() }));

import { findVendorAccessStatus } from "../modules/vendors/vendor.repository";
import authGuardPlugin from "./auth-guard";

// Gerçek oturum yerine her isteğe vendorId=5 koyan sahte "session" eklentisi.
const fakeSession = fp(async (app) => {
  app.addHook("onRequest", async (request) => {
    (request as unknown as { session: Record<string, unknown> }).session = { vendorId: 5 };
  });
}, { name: "session" });

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(fakeSession);
  await app.register(authGuardPlugin);
  app.get("/vendor/orders", { preHandler: app.requireVendor }, async () => ({ ok: true }));
  app.patch("/vendor/orders/:id", { preHandler: app.requireVendor }, async () => ({ ok: true }));
  app.post("/vendor/products", { preHandler: app.requireVendor }, async () => ({ ok: true }));
  await app.ready();
  return app;
}

let app: FastifyInstance | undefined;
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await app?.close();
  app = undefined;
});

// bkz. mağaza denetimi VU-16: askı modu.
describe("requireVendor for a suspended vendor", () => {
  it("allows reads and order fulfilment but blocks other writes", async () => {
    vi.mocked(findVendorAccessStatus).mockResolvedValue("suspended" as never);
    app = await buildApp();
    expect((await app.inject({ method: "GET", url: "/vendor/orders" })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: "/vendor/orders/3" })).statusCode).toBe(200);
    const blocked = await app.inject({ method: "POST", url: "/vendor/products" });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("vendor_suspended_readonly");
  });

  it("keeps active vendors unrestricted and banned vendors out", async () => {
    vi.mocked(findVendorAccessStatus).mockResolvedValue("active" as never);
    app = await buildApp();
    expect((await app.inject({ method: "POST", url: "/vendor/products" })).statusCode).toBe(200);
    await app.close();

    vi.mocked(findVendorAccessStatus).mockResolvedValue("banned" as never);
    app = await buildApp();
    expect((await app.inject({ method: "GET", url: "/vendor/orders" })).statusCode).toBe(403);
  });
});
