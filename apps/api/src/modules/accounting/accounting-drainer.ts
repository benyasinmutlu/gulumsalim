import type { FastifyBaseLogger } from "fastify";
import { env } from "../../config/env";
import { resolveAccountingProvider, type AccountingProvider } from "./accounting.provider";
import {
  claimDueAccountingEvents,
  markAccountingEventDone,
  markAccountingEventFailure,
  markAccountingEventSettled,
  peekPendingAccountingEvents,
} from "./accounting-outbox.repository";
import { accountingDrainerMode, decideAccountingFailure, mustReconcileBeforeSend, type AccountingDrainerMode } from "./accounting-sync.service";

// accounting_outbox worker'ı (bkz. integrations/outbox-drainer.ts). Bugün hiçbir
// adapter kayıtlı olmadığı için startAccountingDrainer daima no-op'tur; olaylar
// outbox'ta birikir ve sağlayıcı bağlandığında sırayla işlenir. Dış çağrı hiçbir
// DB transaction'ının içinde yapılmaz: claim -> çağrı -> fenced commit.

// Tek olayın işlenme süresi için üst sınır (repository en çok 15 dk kabul eder).
export const ACCOUNTING_LEASE_MS = 10 * 60_000;

let timer: NodeJS.Timeout | null = null;
let running = false;
let dryRunCursor = 0;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : "bilinmeyen hata";
}

export async function drainAccountingOutboxOnce(
  provider: AccountingProvider,
  mode: Exclude<AccountingDrainerMode, "off">,
  log: Pick<FastifyBaseLogger, "info" | "warn">,
  batchSize: number,
): Promise<{ handled: number; failed: number }> {
  const result = { handled: 0, failed: 0 };

  if (mode === "dry_run") {
    // Claim yok, durum değişmez: canlıya geçildiğinde aynı olaylar yine işlenir.
    const events = await peekPendingAccountingEvents(dryRunCursor, batchSize);
    for (const event of events) {
      dryRunCursor = Math.max(dryRunCursor, event.id);
      result.handled++;
      try {
        const outcome = await provider.syncEvent(event, { dryRun: true, mustReconcile: false });
        log.info({ eventId: event.id, eventType: event.eventType, outcome: outcome.status }, "Muhasebe dry-run: olay eşlendi (sağlayıcıya gönderilmedi)");
      } catch (error) {
        result.failed++;
        log.warn({ eventId: event.id, eventType: event.eventType, err: errorMessage(error) }, "Muhasebe dry-run: olay eşlenemedi");
      }
    }
    return result;
  }

  // Olaylar TEK TEK claim edilir: bir olay birkaç dış çağrı sürebilir (Mikro:
  // ~10 çağrı x MIKRO_TIMEOUT_MS). Toplu claim'de sıradaki olayların lease'i
  // işlenmeden dolabilir ve başka bir süreç aynı olayı yeniden alabilirdi.
  for (let index = 0; index < batchSize; index++) {
    const [event] = await claimDueAccountingEvents(1, ACCOUNTING_LEASE_MS);
    if (!event) break;
    result.handled++;
    try {
      const outcome = await provider.syncEvent(event, { dryRun: false, mustReconcile: mustReconcileBeforeSend(event.previousStatus) });
      if (outcome.status === "done") {
        try {
          await markAccountingEventDone(event.id, event.claimToken, provider.name, outcome.refs ?? []);
        } catch (error) {
          // Sağlayıcıda belge oluştu ama yerel eşleme yazılamadı (ör. dış kimlik
          // çakışması). Tekrar göndermek çift belge üretir -> insan incelemesi.
          result.failed++;
          await markAccountingEventSettled(
            event.id,
            event.claimToken,
            "needs_review",
            `Sağlayıcı başarılı döndü ama referans kaydedilemedi (${errorMessage(error)}): ${JSON.stringify(outcome.refs ?? []).slice(0, 300)}`,
          );
        }
      } else {
        await markAccountingEventSettled(event.id, event.claimToken, outcome.status, outcome.reason);
      }
    } catch (error) {
      result.failed++;
      await markAccountingEventFailure(event.id, event.claimToken, decideAccountingFailure(error, event.attempts));
    }
  }
  return result;
}

export function startAccountingDrainer(log: FastifyBaseLogger): void {
  if (timer) return;
  let notConfigured: string | null = null;
  const provider = resolveAccountingProvider(env, undefined, (reason) => {
    notConfigured = reason;
  });
  const mode = accountingDrainerMode({ enabled: env.ACCOUNTING_ENABLED, dryRun: env.ACCOUNTING_DRY_RUN }, provider);
  if (mode === "off" || !provider) {
    if (env.ACCOUNTING_ENABLED) {
      log.warn({ provider: env.ACCOUNTING_PROVIDER ?? null, reason: notConfigured }, "ACCOUNTING_ENABLED=true ama muhasebe sağlayıcısı kullanılamıyor; olaylar outbox'ta birikiyor");
    }
    return;
  }
  log.info({ provider: provider.name, mode }, "Muhasebe outbox worker'ı başladı");
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const result = await drainAccountingOutboxOnce(provider, mode, log, env.ACCOUNTING_BATCH_SIZE);
      if (result.failed > 0) log.warn(result, "Muhasebe outbox turunda bazı olaylar işlenemedi");
    } catch (error) {
      log.warn({ err: errorMessage(error) }, "Muhasebe outbox turu tamamlanamadı");
    } finally {
      running = false;
    }
  }, env.ACCOUNTING_POLL_INTERVAL_MS);
  timer.unref();
}

export function stopAccountingDrainer(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
