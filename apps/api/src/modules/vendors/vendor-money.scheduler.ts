import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { releaseEligibleEarnings } from "./vendor-escrow";
import { applyLateShipmentPenalties } from "./late-shipment-penalty";
import { runPayoutCycle } from "./vendor-payout-cycle";
import { autoConfirmShippedItems, notifyStuckPttShipments, syncPttDeliveredShipments } from "./delivery-confirmation";

// Hakediş işleri (order-reconciliation.scheduler.ts ile aynı desen: süreç içi
// interval + Redis kilidi; birden fazla API instance'ı aynı turu iki kez
// çalıştırmaz). Her tur sırasıyla:
//   0) teslimler: PTT'nin teslim ettiği ama kalemi kargoda kalan gönderileri
//      tamamlar, PTT dışı kargoda N gündür kargoda olan kalemleri otomatik
//      teslim sayar, takılan PTT gönderilerini satıcıya bir kez bildirir
//      (bkz. delivery-confirmation.ts),
//   1) cayma süresi dolan kazançları serbest bırakır (escrow),
//   2) 48 iş saatinde kargolanmayan kalemlere geç kargo cezası yazar,
//   3) 15 günlük dönemin hakediş taleplerini hazırlar.
const LOCK_KEY = "vendor-money:lock";
const RELEASE_LOCK_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

interface SchedulerOptions {
  intervalMs?: number;
  lockTtlSec?: number;
  kickoffMs?: number;
}

export async function runVendorMoneyTick(app: Pick<FastifyInstance, "log">, now = new Date()) {
  const pttDeliveries = await syncPttDeliveredShipments(now);
  const autoDeliveries = await autoConfirmShippedItems(now);
  const pttAttention = await notifyStuckPttShipments(now, { log: app.log }).catch((error) => {
    app.log.warn({ error }, "Takılan PTT gönderileri taranamadı");
    return { notified: 0 };
  });
  if (pttDeliveries.delivered > 0 || pttDeliveries.failed > 0 || autoDeliveries.confirmed > 0 || autoDeliveries.failed > 0 || pttAttention.notified > 0) {
    app.log.info({ pttDeliveries, autoDeliveries, pttAttention }, "Teslim turu tamamlandı");
  }
  let released = 0;
  for (let round = 0; round < 10; round++) {
    const count = await releaseEligibleEarnings(now);
    released += count;
    if (count === 0) break;
  }
  const penalties = await applyLateShipmentPenalties(now);
  const payouts = await runPayoutCycle(now);
  if (released > 0 || penalties.applied > 0 || payouts.created > 0) {
    app.log.info({ released, penalties, payouts }, "Hakediş turu tamamlandı");
  }
  return { released, penalties, payouts };
}

export function startVendorMoneyJob(app: FastifyInstance, options: SchedulerOptions = {}) {
  const { intervalMs = 15 * 60 * 1000, lockTtlSec = 600, kickoffMs = 90_000 } = options;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    const lockToken = randomUUID();
    let acquired = false;
    try {
      acquired = (await app.redis.set(LOCK_KEY, lockToken, "EX", lockTtlSec, "NX")) === "OK";
      if (!acquired) return;
      await runVendorMoneyTick(app);
    } catch (error) {
      app.log.error({ error }, "Hakediş zamanlayıcı hatası");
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
