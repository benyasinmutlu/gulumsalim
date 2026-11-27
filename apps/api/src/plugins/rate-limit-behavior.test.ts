import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { describe, expect, it } from "vitest";
import loginRateLimitPlugin, {
  ACCOUNT_IP_LOGIN_FAILURE_MAX,
  ACCOUNT_LOGIN_RATE_LIMIT_MAX,
  CHECKOUT_BUYER_RATE_LIMIT_MAX,
  CHECKOUT_RATE_LIMIT_MAX,
  knownLoginIpsKey,
  loginAccountIpRateLimitKey,
  LOGIN_RATE_LIMIT_MAX,
  VENDOR_COMPLAINT_RATE_LIMIT_MAX,
  VENDOR_PTT_RATE_LIMIT_MAX,
} from "./login-rate-limit";

// Eklentinin kullandığı Redis komutlarının (INCR+EXPIRE ve geri alma Lua
// betikleri, küme komutları) bellek içi karşılığı.
function fakeRedis() {
  const counters = new Map<string, number>();
  const sets = new Map<string, Set<string>>();
  return {
    counters,
    sets,
    async eval(script: string, _numKeys: number, key: string) {
      if (script.includes("DECR")) {
        if (!counters.has(key)) return 0;
        counters.set(key, counters.get(key)! - 1);
        return counters.get(key);
      }
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return [next, 900];
    },
    async del(key: string) {
      counters.delete(key);
      return 1;
    },
    async sadd(key: string, member: string) {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key)!.add(member);
      return 1;
    },
    async sismember(key: string, member: string) {
      return sets.get(key)?.has(member) ? 1 : 0;
    },
    async expire() {
      return 1;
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
  app.post("/vendor/shipments/:id/ptt/refresh", { preHandler: app.vendorPttRateLimit }, async () => ({ ok: true }));
  app.post("/vendors/:slug/complaints", { preHandler: app.vendorComplaintRateLimit }, async () => ({ ok: true }));
  // Gerçek admin girişinin yanıt kodlarını taklit eder: doğru şifre 200,
  // yanlış 401, "unverified" doğru şifre ama başka bir engel (403).
  app.post("/admin/auth/login", { preHandler: app.loginRateLimit }, async (request, reply) => {
    const { password } = request.body as { password: string };
    if (password === "correct") return { ok: true };
    if (password === "unverified") return reply.status(403).send({ error: { message: "engel" } });
    return reply.status(401).send({ error: { message: "hatalı" } });
  });
  await app.ready();
  return app;
}

async function login(app: FastifyInstance, ip: string, password: string, username = "admin") {
  const response = await app.inject({ method: "POST", url: "/admin/auth/login", remoteAddress: ip, payload: { username, password } });
  return response.statusCode;
}

// bkz. güvenlik denetimi M6: hesap kilitleme DoS'u.
describe("loginRateLimit account quotas", () => {
  it("keeps the real admin able to log in from a known IP while attackers burn the account quota", async () => {
    const app = await buildApp(() => ({}));
    expect(await login(app, "192.0.2.10", "correct")).toBe(200);

    const attackerIps = Math.ceil((ACCOUNT_LOGIN_RATE_LIMIT_MAX + 1) / ACCOUNT_IP_LOGIN_FAILURE_MAX) + 1;
    for (let ip = 0; ip < attackerIps; ip += 1) {
      for (let attempt = 0; attempt < ACCOUNT_IP_LOGIN_FAILURE_MAX; attempt += 1) await login(app, `203.0.113.${ip}`, "guess");
    }

    expect(await login(app, "192.0.2.10", "correct")).toBe(200);
    // yeni (hiç başarılı girişi olmamış) IP'ler hesap kotası dolunca durur
    expect(await login(app, "198.51.100.77", "correct")).toBe(429);
    await app.close();
  });

  it("hard-blocks an account+IP pair after repeated failures", async () => {
    const app = await buildApp(() => ({}));
    for (let attempt = 0; attempt < ACCOUNT_IP_LOGIN_FAILURE_MAX; attempt += 1) {
      expect(await login(app, "203.0.113.50", "guess")).toBe(401);
    }
    expect(await login(app, "203.0.113.50", "correct")).toBe(429);
    // aynı IP başka hesabı, başka IP aynı hesabı deneyebilir
    expect(await login(app, "203.0.113.50", "correct", "other-admin")).toBe(200);
    expect(await login(app, "192.0.2.20", "correct")).toBe(200);
    await app.close();
  });

  it("resets the account+IP failure counter after a successful login", async () => {
    const app = await buildApp(() => ({}));
    for (let attempt = 0; attempt < ACCOUNT_IP_LOGIN_FAILURE_MAX - 1; attempt += 1) await login(app, "192.0.2.30", "typo");
    expect(await login(app, "192.0.2.30", "correct")).toBe(200);
    for (let attempt = 0; attempt < ACCOUNT_IP_LOGIN_FAILURE_MAX - 1; attempt += 1) {
      expect(await login(app, "192.0.2.30", "typo")).toBe(401);
    }
    expect(await login(app, "192.0.2.30", "correct")).toBe(200);
    await app.close();
  });

  it("does not count non-401 outcomes against the account", async () => {
    const app = await buildApp(() => ({}));
    for (let attempt = 0; attempt < ACCOUNT_IP_LOGIN_FAILURE_MAX + 2; attempt += 1) {
      expect(await login(app, "192.0.2.40", "unverified")).toBe(403);
    }
    expect(await login(app, "192.0.2.40", "correct")).toBe(200);
    await app.close();
  });

  it("keeps raw identifiers and IPs out of the new Redis keys", () => {
    const keys = [
      loginAccountIpRateLimitKey("/admin/auth/login", "Admin@Example.com", "203.0.113.10"),
      knownLoginIpsKey("/admin/auth/login", "Admin@Example.com"),
    ];
    for (const key of keys) {
      expect(key).not.toContain("203.0.113.10");
      expect(key.toLowerCase()).not.toContain("admin@example.com");
    }
    expect(loginAccountIpRateLimitKey("/admin/auth/login", "admin", "203.0.113.10")).not.toBe(
      loginAccountIpRateLimitKey("/admin/auth/login", "admin", "203.0.113.11"),
    );
  });

  it("still enforces the per-IP limit across accounts", async () => {
    const app = await buildApp(() => ({}));
    const codes: number[] = [];
    for (let attempt = 0; attempt <= LOGIN_RATE_LIMIT_MAX; attempt += 1) codes.push(await login(app, "203.0.113.99", "guess", `user${attempt}`));
    expect(codes[LOGIN_RATE_LIMIT_MAX]).toBe(429);
    await app.close();
  });
});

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

// bkz. mağaza denetimi VB-17.
describe("vendorPttRateLimit", () => {
  it("limits PTT calls per vendor regardless of IP, without affecting other vendors", async () => {
    let vendorId = 7;
    const app = await buildApp(() => ({ vendorId }));
    const refresh = (ip: string) =>
      app.inject({ method: "POST", url: "/vendor/shipments/1/ptt/refresh", remoteAddress: ip }).then((r) => r.statusCode);
    for (let index = 0; index < VENDOR_PTT_RATE_LIMIT_MAX; index += 1) {
      expect(await refresh(`198.51.100.${index}`)).toBe(200);
    }
    expect(await refresh("198.51.100.250")).toBe(429);
    vendorId = 8;
    expect(await refresh("198.51.100.250")).toBe(200);
    await app.close();
  });
});

// bkz. mağaza denetimi VB-18.
describe("vendorComplaintRateLimit", () => {
  it("limits complaints per customer across stores", async () => {
    let customerId = 11;
    const app = await buildApp(() => ({ customerId }));
    const complain = (slug: string) =>
      app.inject({ method: "POST", url: `/vendors/${slug}/complaints`, remoteAddress: "203.0.113.20" }).then((r) => r.statusCode);
    for (let index = 0; index < VENDOR_COMPLAINT_RATE_LIMIT_MAX; index += 1) {
      expect(await complain(`magaza-${index}`)).toBe(200);
    }
    expect(await complain("baska-magaza")).toBe(429);
    customerId = 12;
    expect(await complain("baska-magaza")).toBe(200);
    await app.close();
  });
});
