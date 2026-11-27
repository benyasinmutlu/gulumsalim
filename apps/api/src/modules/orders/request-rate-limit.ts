import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";

// bkz. satın alma denetimi PF-2/PF-13: plugins/login-rate-limit.ts ile aynı
// desen - Redis INCR, ilk artışta EXPIRE (sabit pencere), anahtarda istemci
// kimliği yalnız SHA-256 özetiyle tutulur. Eklentiye dokunmadan, uç başına
// oturum ve IP kotası tanımlamak için küçük bir yardımcı.
const INCREMENT_WITH_EXPIRY = `
local attempts = redis.call("INCR", KEYS[1])
if attempts == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("TTL", KEYS[1])
return { attempts, ttl }
`;

export const RATE_LIMIT_WINDOW_SECONDS = 15 * 60;

export interface RequestRateLimitRule {
  // Anahtar ad alanı, ör. "session" / "ip".
  scope: string;
  max: number;
  windowSeconds?: number;
  // null dönerse bu kural o istek için uygulanmaz.
  subject: (request: FastifyRequest) => string | null | undefined;
}

type EvalRedis = Pick<Redis, "eval">;

function hashSubject(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function requestRateLimitKey(name: string, scope: string, subject: string): string {
  return `${name}-rate:${scope}:${hashSubject(subject)}`;
}

export function sessionSubject(request: FastifyRequest): string | null {
  return request.session?.sessionId ?? null;
}

export function ipSubject(request: FastifyRequest): string | null {
  return request.ip || null;
}

export function buildRequestRateLimiter(
  redis: EvalRedis,
  name: string,
  rules: RequestRateLimitRule[],
  message = "Çok fazla deneme yaptınız, lütfen daha sonra tekrar deneyin",
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    for (const rule of rules) {
      const subject = rule.subject(request);
      if (!subject) continue;
      const windowSeconds = rule.windowSeconds ?? RATE_LIMIT_WINDOW_SECONDS;
      const result = (await redis.eval(
        INCREMENT_WITH_EXPIRY,
        1,
        requestRateLimitKey(name, rule.scope, subject),
        windowSeconds,
      )) as [number, number];
      if (Number(result[0]) > rule.max) {
        reply.header("Retry-After", String(Math.max(1, Number(result[1]))));
        return reply.status(429).send({ error: { code: "rate_limited", message } });
      }
    }
  };
}
