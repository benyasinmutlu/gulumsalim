import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { describe, expect, it } from "vitest";
import loginRateLimitPlugin, { CHECKOUT_BUYER_RATE_LIMIT_MAX, CHECKOUT_RATE_LIMIT_MAX } from "./login-rate-limit";

// INCR+EXPIRE Lua betiğinin bellek içi karşılığı.
function fakeRedis() {
  const counters = new Map<string, number>();
  return {
    counters,
    async eval(_script: string, _numKeys: number, key: string) {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return [next, 900];
    },
  };
}

async function buildApp(session: () => Record<string, unknown>): Promise<FastifyInstance> {
  const app = Fastify();
  const redis = fakeRedis();
  await app.register(fp(async (instance) => void instance.decorate("redis", redis as never), { name: "redis" }));
  await app.register(loginRateLimitPlugin);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: Record<string, unknown> }).session = session();
    done();
  });
  app.post("/checkout", { preHandler: app.checkoutRateLimit }, async () => ({ ok: true }));
  await app.ready();
  return app;
}

async function hit(app: FastifyInstance, ip: string, email?: string) {
  const response = await app.inject({ method: "POST", url: "/checkout", remoteAddress: ip, payload: email ? { email } : {} });
  return response.statusCode;
}

// bkz. güvenlik denetimi H2.
describe("checkoutRateLimit", () => {
  it("limits guest checkout attempts per IP even with fresh sessions and random emails", async () => {
    let counter = 0;
    const app = await buildApp(() => ({ sessionId: `fresh-${counter++}` }));
    const codes: number[] = [];
    for (let index = 0; index <= CHECKOUT_RATE_LIMIT_MAX; index += 1) codes.push(await hit(app, "203.0.113.9", `bot${index}@example.com`));
    expect(codes.slice(0, CHECKOUT_RATE_LIMIT_MAX).every((code) => code === 200)).toBe(true);
    expect(codes[CHECKOUT_RATE_LIMIT_MAX]).toBe(429);
    expect(await hit(app, "198.51.100.4", "real@example.com")).toBe(200);
    await app.close();
  });

  it("applies a tighter quota per session and per guest email", async () => {
    const app = await buildApp(() => ({ sessionId: "same-session" }));
    for (let index = 0; index < CHECKOUT_BUYER_RATE_LIMIT_MAX; index += 1) {
      expect(await hit(app, `198.51.100.${index}`, `user${index}@example.com`)).toBe(200);
    }
    expect(await hit(app, "198.51.100.200", "someone@example.com")).toBe(429);
    await app.close();

    let counter = 0;
    const emailApp = await buildApp(() => ({ sessionId: `s-${counter++}` }));
    for (let index = 0; index < CHECKOUT_BUYER_RATE_LIMIT_MAX; index += 1) {
      expect(await hit(emailApp, `192.0.2.${index}`, "Victim@Example.com")).toBe(200);
    }
    expect(await hit(emailApp, "192.0.2.200", "victim@example.com")).toBe(429);
    await emailApp.close();
  });
});
