import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../db/client", () => ({ db: {}, pool: {} }));

import vendorAuthRoutes from "./vendor-auth.routes";

// GET /vendor/auth/logout kaldırıldı: oturum çerezi SameSite=None olduğundan
// başka bir sitedeki <img src="/api/vendor/auth/logout"> satıcıyı zorla
// çıkışa atabiliyordu. Çıkış yalnız CSRF korumalı POST ile yapılır.
async function buildApp(regenerate: () => Promise<void>, csrf: () => Promise<void>): Promise<FastifyInstance> {
  const app = Fastify();
  for (const name of ["loginRateLimit", "requireCustomer", "requireVendor"]) {
    app.decorate(name, async () => undefined);
  }
  app.decorate("csrfProtection", csrf);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: Record<string, unknown> }).session = { vendorId: 5, regenerate };
    done();
  });
  await app.register(vendorAuthRoutes);
  await app.ready();
  return app;
}

describe("vendor logout", () => {
  it("has no GET route that logs the seller out", async () => {
    const regenerate = vi.fn(async () => undefined);
    const app = await buildApp(regenerate, async () => undefined);
    const response = await app.inject({ method: "GET", url: "/vendor/auth/logout" });
    expect(response.statusCode).toBe(404);
    expect(regenerate).not.toHaveBeenCalled();
    await app.close();
  });

  it("logs out with a CSRF-protected POST", async () => {
    const regenerate = vi.fn(async () => undefined);
    const csrf = vi.fn(async () => undefined);
    const app = await buildApp(regenerate, csrf);
    const response = await app.inject({ method: "POST", url: "/vendor/auth/logout" });
    expect(response.statusCode).toBe(200);
    expect(csrf).toHaveBeenCalledOnce();
    expect(regenerate).toHaveBeenCalledOnce();
    await app.close();
  });
});
