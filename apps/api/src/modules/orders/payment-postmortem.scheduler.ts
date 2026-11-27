import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import {
  POSTMORTEM_MAX_CHECKS,
  POSTMORTEM_RECHECK_SPACING_MS,
  POSTMORTEM_WINDOW_MS,
  checkRecentlyFailedPayments,
} from "./payment-postmortem.service";

// bkz. satın alma denetimi PF-1 takibi: order-reconciliation.scheduler.ts ile
// aynı desen (in-process interval + Redis kilidi; birden fazla API instance'ı
// aynı turu iki kez çalıştırmaz).
const LOCK_KEY = "payment-postmortem:lock";
const RELEASE_LOCK_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

// Sipariş başına iki anahtar: "gate" son kontrolden sonra aralık dolana kadar
// yeniden sormayı engeller, "count" pencere boyunca toplam kontrol sayısını
// POSTMORTEM_MAX_CHECKS ile sınırlar. Redis silinirse en kötü ihtimalle
// birkaç ek sorgu yapılır; tur başına çağrı sınırı yine geçerlidir.
export async function claimPostmortemCheck(
  redis: Pick<Redis, "set" | "incr" | "expire">,
  orderId: number,
  { maxChecks = POSTMORTEM_MAX_CHECKS, spacingMs = POSTMORTEM_RECHECK_SPACING_MS, windowMs = POSTMORTEM_WINDOW_MS } = {},
): Promise<boolean> {
  const gate = await redis.set(`payment-postmortem:gate:${orderId}`, "1", "PX", spacingMs, "NX");
  if (gate !== "OK") return false;
  const countKey = `payment-postmortem:count:${orderId}`;
  const count = await redis.incr(countKey);
  if (count === 1) await redis.expire(countKey, Math.ceil((windowMs + spacingMs) / 1000));
  return count <= maxChecks;
}

interface SchedulerOptions {
  intervalMs?: number;
  lockTtlSec?: number;
  kickoffMs?: number;
}

export function startPaymentPostmortemJob(app: FastifyInstance, options: SchedulerOptions = {}) {
  const { intervalMs = 30 * 60 * 1000, lockTtlSec = 600, kickoffMs = 120_000 } = options;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    const lockToken = randomUUID();
    let acquired = false;
    try {
      acquired = (await app.redis.set(LOCK_KEY, lockToken, "EX", lockTtlSec, "NX")) === "OK";
      if (!acquired) return;
      await checkRecentlyFailedPayments(app, { claimCheck: (orderId) => claimPostmortemCheck(app.redis, orderId) });
    } catch (error) {
      app.log.warn({ error }, "Kapanmış sipariş ödeme kontrolü zamanlayıcı hatası");
    } finally {
      if (acquired) {
        await app.redis.eval(RELEASE_LOCK_SCRIPT, 1, LOCK_KEY, lockToken).catch(() => undefined);
      }
      running = false;
    }
  };

  const interval = setInterval(tick, intervalMs);
  interval.unref?.();
  const kickoff = setTimeout(tick, kickoffMs);
  kickoff.unref?.();

  return {
    stop() {
      clearInterval(interval);
      clearTimeout(kickoff);
    },
  };
}
