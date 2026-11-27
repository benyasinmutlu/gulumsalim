import { createHash } from "node:crypto";
import fp from "fastify-plugin";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";

export const LOGIN_RATE_LIMIT_MAX = 10;
// bkz. güvenlik denetimi M6: hesap kotaları artık yalnızca BAŞARISIZ
// (401) denemeleri sayar. Hesap+IP çifti sert engellenir ve başarılı
// girişte sıfırlanır; hesap geneli kota ise yalnızca o hesaba daha önce
// başarıyla girilmemiş IP'leri durdurur - böylece birkaç IP'den sahte
// denemeyle gerçek kullanıcı (ör. admin) kilitlenemez, dağıtık kaba kuvvet
// yine yeni IP'lerden kesilir.
export const ACCOUNT_IP_LOGIN_FAILURE_MAX = 5;
export const ACCOUNT_LOGIN_RATE_LIMIT_MAX = 30;
const KNOWN_LOGIN_IP_TTL_SECONDS = 30 * 24 * 60 * 60;
export const PUBLIC_ANALYTICS_RATE_LIMIT_MAX = 120;
// bkz. güvenlik denetimi H2: POST /checkout misafire açık ve her çağrı
// stok rezerve edip iyzico'ya istek atıyor. IP başına sınır, ortak IP'li
// (CGNAT/ofis) gerçek alıcılara pay bırakır; oturum/müşteri/misafir
// e-postası başına sınır daha sıkıdır.
export const CHECKOUT_RATE_LIMIT_MAX = 30;
export const CHECKOUT_BUYER_RATE_LIMIT_MAX = 5;
// bkz. mağaza denetimi VB-17: PTT kayıt/sorgu uçları platformun ORTAK PTT
// hesabına 15 sn'ye kadar süren senkron SOAP çağrısı yapar; betikle
// dövülürse PTT tüm platformu kısıtlayabilir. Satıcı başına, uç başına
// dakikada 10 çağrı.
export const VENDOR_PTT_RATE_LIMIT_MAX = 10;
export const VENDOR_PTT_RATE_LIMIT_WINDOW_SECONDS = 60;
// bkz. mağaza denetimi VB-18: mağaza şikayeti müşteri başına saatte 5.
export const VENDOR_COMPLAINT_RATE_LIMIT_MAX = 5;
export const VENDOR_COMPLAINT_RATE_LIMIT_WINDOW_SECONDS = 60 * 60;
const LOGIN_RATE_LIMIT_WINDOW_SECONDS = 15 * 60;

const INCREMENT_WITH_EXPIRY = `
local attempts = redis.call("INCR", KEYS[1])
if attempts == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("TTL", KEYS[1])
return { attempts, ttl }
`;

// Başarısız sayılmayan denemenin (başarılı giriş, doğrulama/CSRF hatası,
// 429) sayaçtaki payını geri alır; süresi dolmuş anahtarı yeniden yaratmaz.
const REFUND_ATTEMPT = `
if redis.call("EXISTS", KEYS[1]) == 1 then
  return redis.call("DECR", KEYS[1])
end
return 0
`;

declare module "fastify" {
  interface FastifyInstance {
    loginRateLimit: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    publicAnalyticsRateLimit: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    checkoutRateLimit: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    vendorPttRateLimit: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    vendorComplaintRateLimit: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

function rateLimitKey(scope: string, route: string, ip: string): string {
  const clientHash = createHash("sha256").update(ip).digest("hex");
  return `${scope}-rate:${route}:${clientHash}`;
}

export function loginRateLimitKey(route: string, ip: string): string {
  return rateLimitKey("login", route, ip);
}

function normalizeIdentifier(identifier: string): string {
  return identifier.trim().normalize("NFKC").toLowerCase();
}

export function loginAccountRateLimitKey(route: string, identifier: string): string {
  return rateLimitKey("login-account", route, normalizeIdentifier(identifier));
}

export function loginAccountIpRateLimitKey(route: string, identifier: string, ip: string): string {
  return rateLimitKey("login-account-ip", route, `${normalizeIdentifier(identifier)}\n${ip}`);
}

// Hesaba daha önce başarıyla girilmiş IP'lerin (hash'li) kümesi.
export function knownLoginIpsKey(route: string, identifier: string): string {
  return rateLimitKey("login-known-ips", route, normalizeIdentifier(identifier));
}

function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex");
}

export function publicAnalyticsRateLimitKey(route: string, ip: string): string {
  return rateLimitKey("public-analytics", route, ip);
}

async function increment(
  app: FastifyInstance,
  key: string,
  windowSeconds = LOGIN_RATE_LIMIT_WINDOW_SECONDS,
): Promise<{ attempts: number; ttl: number }> {
  const result = await app.redis.eval(
    INCREMENT_WITH_EXPIRY,
    1,
    key,
    windowSeconds,
  ) as [number, number];
  return { attempts: Number(result[0]), ttl: Math.max(1, Number(result[1])) };
}

async function rejectTooManyAttempts(reply: FastifyReply, ttl: number): Promise<void> {
  reply.header("Retry-After", String(ttl));
  await reply.status(429).send({
    error: { message: "Çok fazla deneme yaptınız, lütfen daha sonra tekrar deneyin" },
  });
}

async function incrementAndEnforce(
  app: FastifyInstance,
  reply: FastifyReply,
  key: string,
  maximum: number,
  windowSeconds = LOGIN_RATE_LIMIT_WINDOW_SECONDS,
): Promise<boolean> {
  const { attempts, ttl } = await increment(app, key, windowSeconds);
  if (attempts <= maximum) return true;
  await rejectTooManyAttempts(reply, ttl);
  return false;
}

// preHandler'da sayılan hesap anahtarları; yanıt kodu belli olunca
// (onResponse) başarısız değilse geri alınır, başarılıysa sıfırlanır.
interface PendingLoginAttempt {
  accountIpKey: string;
  accountKey?: string;
  knownIpsKey: string;
  ipHash: string;
}

const pendingLoginAttempts = new WeakMap<FastifyRequest, PendingLoginAttempt>();

async function enforceAccountLimits(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, route: string, identifier: string) {
  const attempt: PendingLoginAttempt = {
    accountIpKey: loginAccountIpRateLimitKey(route, identifier, request.ip),
    knownIpsKey: knownLoginIpsKey(route, identifier),
    ipHash: hashIp(request.ip),
  };
  pendingLoginAttempts.set(request, attempt);

  const accountIp = await increment(app, attempt.accountIpKey);
  if (accountIp.attempts > ACCOUNT_IP_LOGIN_FAILURE_MAX) return rejectTooManyAttempts(reply, accountIp.ttl);

  attempt.accountKey = loginAccountRateLimitKey(route, identifier);
  const account = await increment(app, attempt.accountKey);
  if (account.attempts > ACCOUNT_LOGIN_RATE_LIMIT_MAX && !(await app.redis.sismember(attempt.knownIpsKey, attempt.ipHash))) {
    return rejectTooManyAttempts(reply, account.ttl);
  }
}

async function settleLoginAttempt(app: FastifyInstance, attempt: PendingLoginAttempt, statusCode: number) {
  // 401 = gerçekten yanlış şifre/kod: sayılmış olarak kalır.
  if (statusCode === 401) return;
  const keys = [attempt.accountIpKey, attempt.accountKey].filter((key): key is string => Boolean(key));
  for (const key of keys) await app.redis.eval(REFUND_ATTEMPT, 1, key);
  if (statusCode >= 200 && statusCode < 300) {
    await app.redis.del(attempt.accountIpKey);
    await app.redis.sadd(attempt.knownIpsKey, attempt.ipHash);
    await app.redis.expire(attempt.knownIpsKey, KNOWN_LOGIN_IP_TTL_SECONDS);
  }
}

function accountIdentifier(request: FastifyRequest): string | null {
  const route = request.routeOptions.url ?? "";
  if (route === "/admin/auth/mfa/verify" || route === "/admin/auth/mfa/enable") {
    return request.session.pendingAdminId ? `admin:${request.session.pendingAdminId}` : null;
  }
  if (!["/auth/login", "/vendor/auth/login", "/admin/auth/login"].includes(route)) return null;
  if (!request.body || typeof request.body !== "object") return null;
  const body = request.body as Record<string, unknown>;
  const value = typeof body.email === "string" ? body.email : typeof body.username === "string" ? body.username : null;
  return value?.trim() || null;
}

function buildRateLimiter(app: FastifyInstance, scope: string, maximum: number) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions.url ?? "unknown-route";
    const ipKey = rateLimitKey(scope, route, request.ip);
    if (!await incrementAndEnforce(app, reply, ipKey, maximum)) return;

    if (scope === "login") {
      const identifier = accountIdentifier(request);
      if (identifier) await enforceAccountLimits(app, request, reply, route, identifier);
    }
  };
}

// Oturum, giriş yapmış müşteri veya misafir e-postası - her biri ayrı kota.
function checkoutBuyerIdentifiers(request: FastifyRequest): string[] {
  const identifiers: string[] = [];
  if (request.session?.sessionId) identifiers.push(`session:${request.session.sessionId}`);
  if (request.session?.customerId) {
    identifiers.push(`customer:${request.session.customerId}`);
  } else if (request.body && typeof request.body === "object") {
    const email = (request.body as Record<string, unknown>).email;
    if (typeof email === "string" && email.trim()) identifiers.push(`email:${email.trim().normalize("NFKC").toLowerCase()}`);
  }
  return identifiers;
}

function buildCheckoutRateLimiter(app: FastifyInstance) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions.url ?? "unknown-route";
    if (!await incrementAndEnforce(app, reply, rateLimitKey("checkout", route, request.ip), CHECKOUT_RATE_LIMIT_MAX)) return;
    for (const identifier of checkoutBuyerIdentifiers(request)) {
      const key = rateLimitKey("checkout-buyer", route, identifier);
      if (!await incrementAndEnforce(app, reply, key, CHECKOUT_BUYER_RATE_LIMIT_MAX)) return;
    }
  };
}

// bkz. mağaza denetimi VB-17 / VB-18: giriş yapmış hesap (satıcı/müşteri)
// başına kota - requireVendor/requireCustomer SONRASINDA çalışmalı; oturumda
// hesap yoksa IP'ye düşer.
function buildPrincipalRateLimiter(
  app: FastifyInstance,
  scope: string,
  maximum: number,
  windowSeconds: number,
  principal: (request: FastifyRequest) => string | null,
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions.url ?? "unknown-route";
    const identifier = principal(request) ?? `ip:${request.ip}`;
    await incrementAndEnforce(app, reply, rateLimitKey(scope, route, identifier), maximum, windowSeconds);
  };
}

const loginRateLimitPlugin: FastifyPluginAsync = async (app) => {
  app.decorate("loginRateLimit", buildRateLimiter(app, "login", LOGIN_RATE_LIMIT_MAX));
  app.decorate(
    "publicAnalyticsRateLimit",
    buildRateLimiter(app, "public-analytics", PUBLIC_ANALYTICS_RATE_LIMIT_MAX),
  );
  app.decorate("checkoutRateLimit", buildCheckoutRateLimiter(app));
  app.decorate(
    "vendorPttRateLimit",
    buildPrincipalRateLimiter(app, "vendor-ptt", VENDOR_PTT_RATE_LIMIT_MAX, VENDOR_PTT_RATE_LIMIT_WINDOW_SECONDS, (request) =>
      request.session?.vendorId ? `vendor:${request.session.vendorId}` : null),
  );
  app.decorate(
    "vendorComplaintRateLimit",
    buildPrincipalRateLimiter(
      app,
      "vendor-complaint",
      VENDOR_COMPLAINT_RATE_LIMIT_MAX,
      VENDOR_COMPLAINT_RATE_LIMIT_WINDOW_SECONDS,
      (request) => (request.session?.customerId ? `customer:${request.session.customerId}` : null),
    ),
  );
  app.addHook("onResponse", async (request, reply) => {
    const attempt = pendingLoginAttempts.get(request);
    if (!attempt) return;
    pendingLoginAttempts.delete(request);
    try {
      await settleLoginAttempt(app, attempt, reply.statusCode);
    } catch (err) {
      request.log.warn({ err }, "Giriş deneme sayacı güncellenemedi");
    }
  });
};

export default fp(loginRateLimitPlugin, {
  name: "login-rate-limit",
  dependencies: ["redis"],
});
