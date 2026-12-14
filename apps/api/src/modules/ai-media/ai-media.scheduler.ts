import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { processDueJobs } from "./ai-media.service";

// order-reconciliation / payment-postmortem zamanlayıcılarıyla aynı desen:
// in-process interval + Redis kilidi (birden fazla API instance'ı aynı işi
// iki kez yoklamaz; finalize ayrıca satır kilidiyle korunur).
const LOCK_KEY = "ai-media:poll:lock";
const RELEASE_LOCK_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

export function startAiMediaJob(app: FastifyInstance, options: { intervalMs?: number; lockTtlSec?: number } = {}) {
  const { intervalMs = 15_000, lockTtlSec = 300 } = options;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    const token = randomUUID();
    let acquired = false;
    try {
      acquired = (await app.redis.set(LOCK_KEY, token, "EX", lockTtlSec, "NX")) === "OK";
      if (!acquired) return;
      await processDueJobs({ redis: app.redis, log: app.log });
    } catch (error) {
      app.log.warn({ error }, "Yapay zekâ üretim yoklaması hatası");
    } finally {
      if (acquired) await app.redis.eval(RELEASE_LOCK_SCRIPT, 1, LOCK_KEY, token).catch(() => undefined);
      running = false;
    }
  };

  const interval = setInterval(tick, intervalMs);
  interval.unref?.();
  return {
    stop() {
      clearInterval(interval);
    },
  };
}
