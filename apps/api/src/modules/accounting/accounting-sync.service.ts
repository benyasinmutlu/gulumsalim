import { backoffSeconds } from "../integrations/inventory-sync";
import { AccountingError, type AccountingProvider } from "./accounting.provider";
import type { AccountingFailureTransition, ClaimedAccountingEvent } from "./accounting-outbox.repository";

export type AccountingDrainerMode = "off" | "dry_run" | "live";

export const ACCOUNTING_MAX_ATTEMPTS = 8;

// Worker yalnız (1) ACCOUNTING_ENABLED=true VE (2) ACCOUNTING_PROVIDER kayıtlı
// bir adapter'a çözülüyorsa çalışır. Dry-run'da olaylar claim EDİLMEZ, durum
// değişmez; yalnız adapter'ın eşleme sonucu loglanır.
export function accountingDrainerMode(config: { enabled: boolean; dryRun: boolean }, provider: AccountingProvider | null): AccountingDrainerMode {
  if (!config.enabled || !provider) return "off";
  return config.dryRun ? "dry_run" : "live";
}

// Belirsiz sonuç (unknown_outcome) ya da lease'i dolmuş processing kaydı tekrar
// ele alınırken adapter önce sağlayıcıda sorgulamalı.
export function mustReconcileBeforeSend(previousStatus: ClaimedAccountingEvent["previousStatus"]): boolean {
  return previousStatus === "unknown_outcome" || previousStatus === "processing";
}

// SAF karar: hata -> bir sonraki outbox durumu. AccountingError dışındaki her
// hata (adapter bug'ı, beklenmeyen istisna) ihtiyaten "sonucu belirsiz" sayılır:
// çift fatura riski, gecikmeli işlemeden daha pahalıdır.
export function decideAccountingFailure(error: unknown, attempts: number, now = new Date()): AccountingFailureTransition {
  const nextAttempt = attempts + 1;
  const message = error instanceof AccountingError
    ? `${error.code}: ${error.message}`
    : `ACCOUNTING_UNEXPECTED: ${error instanceof Error ? error.message : "bilinmeyen hata"}`;
  const nextAttemptAt = new Date(now.getTime() + backoffSeconds(nextAttempt) * 1000);

  if (error instanceof AccountingError && !error.unknownOutcome && !error.retryable) {
    return { status: "failed", error: message };
  }
  if (nextAttempt >= ACCOUNTING_MAX_ATTEMPTS) return { status: "failed", error: message };
  if (error instanceof AccountingError && !error.unknownOutcome) {
    return { status: "pending", error: message, nextAttemptAt };
  }
  return { status: "unknown_outcome", error: message, nextAttemptAt };
}
