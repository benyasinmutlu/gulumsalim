// =============================================================================
// Muhasebe sağlayıcı sözleşmesi (provider-agnostic).
// =============================================================================
// Sağlayıcı (Paraşüt/Logo/Mikro/BizimHesap/Nilvera...) henüz seçilmedi. Seçildiği
// gün yapılacak iş: providers/<ad>.client.ts içinde bu arayüzü uygulayan TEK bir
// adapter yazmak (PttClient deseni: saf sınıf, enjekte edilebilir fetchImpl,
// AccountingError ile sınıflandırılmış hata, secret maskeleme) ve aşağıdaki
// ACCOUNTING_PROVIDERS kaydına bir satır eklemek. Outbox, claim/fencing,
// tekrar deneme, belirsiz-sonuç akışı ve admin görünürlüğü hazırdır.
import type { Env } from "../../config/env";
import type { AccountingAggregateType, AccountingEventType } from "./accounting-events";
import { createMikroProviderFromEnv } from "./providers/mikro.factory";

// code: güvenli, loglanabilir kısa kod (ör. "PARASUT_TIMEOUT").
// unknownOutcome: istek sağlayıcıya ulaşmış olabilir ama sonucu bilinmiyor
// (zaman aşımı, bağlantı kopması) -> otomatik TEKRAR GÖNDERİLMEZ; bir sonraki
// denemede adapter önce idempotencyKey ile sorgular (PTT registration_pending
// kuralı). retryable: sağlayıcı kesin olarak reddetti ama geçici (429/5xx).
export class AccountingError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly unknownOutcome = false,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "AccountingError";
  }
}

// Route'larda 503'e eşlenir (bkz. ptt-shipment.service.ts PttNotConfiguredError).
export class AccountingNotConfiguredError extends Error {}

export interface AccountingOutboxEvent {
  id: number;
  eventType: AccountingEventType;
  aggregateType: AccountingAggregateType;
  aggregateId: number;
  orderId: number | null;
  vendorId: number | null;
  idempotencyKey: string;
  // Olay tipine göre accounting-events.ts AccountingEventPayloadMap şekli.
  payload: unknown;
  attempts: number;
  createdAt: Date;
}

export interface AccountingSyncContext {
  // true iken adapter sağlayıcıda HİÇBİR yazma işlemi yapmamalı; yalnız
  // eşleme/doğrulama yapıp ne gönderileceğini raporlamalı.
  dryRun: boolean;
  // true: önceki denemenin sonucu belirsiz (unknown_outcome ya da lease'i dolmuş
  // processing). Adapter yeniden göndermeden ÖNCE idempotencyKey/ETTN ile
  // sağlayıcıda sorgulamalı; kayıt varsa onu "done" olarak döndürmeli.
  mustReconcile: boolean;
}

export interface AccountingExternalRefInput {
  // order | order_item | refund | payout | vendor | customer ...
  entityType: string;
  entityId: number;
  // ör. sales_invoice, return_invoice, commission_invoice, contact, receipt.
  documentKind: string;
  externalId: string;
  externalNumber?: string | null;
  metadata?: Record<string, unknown>;
}

export type AccountingSyncResult =
  | { status: "done"; refs?: AccountingExternalRefInput[] }
  | { status: "skipped"; reason: string }
  | { status: "needs_review"; reason: string };

export interface AccountingProvider {
  readonly name: string;
  testConnection(): Promise<{ ok: boolean; error?: string }>;
  // Bir outbox olayını sağlayıcıya yansıtır. İdempotent olmalı: aynı olay
  // birden fazla kez gelebilir (at-least-once). Hata durumunda AccountingError
  // fırlatır; başka bir hata tipi "sonucu belirsiz" sayılır (tekrar gönderim
  // yerine sorgu akışı).
  syncEvent(event: AccountingOutboxEvent, context: AccountingSyncContext): Promise<AccountingSyncResult>;
}

export type AccountingProviderFactory = (config: Env) => AccountingProvider;

// Kayıtlı adapter'lar. Fabrika AccountingNotConfiguredError fırlatırsa
// (eksik secret) worker çalışmaz, olaylar outbox'ta birikir.
// Fabrika ok fonksiyonla sarılır: döngüsel import'ta modül değerlendirme
// sırasında çağrılmasın.
export const ACCOUNTING_PROVIDERS: Readonly<Record<string, AccountingProviderFactory>> = {
  mikro: (config) => createMikroProviderFromEnv(config),
};

export function resolveAccountingProvider(
  config: Env,
  registry: Readonly<Record<string, AccountingProviderFactory>> = ACCOUNTING_PROVIDERS,
  onNotConfigured?: (reason: string) => void,
): AccountingProvider | null {
  const name = config.ACCOUNTING_PROVIDER;
  if (!name || name === "none") return null;
  const factory = Object.prototype.hasOwnProperty.call(registry, name) ? registry[name] : undefined;
  if (!factory) return null;
  try {
    return factory(config);
  } catch (error) {
    if (error instanceof AccountingNotConfiguredError) {
      onNotConfigured?.(error.message);
      return null;
    }
    throw error;
  }
}

export function getAccountingProvider(config: Env, registry = ACCOUNTING_PROVIDERS): AccountingProvider {
  const provider = resolveAccountingProvider(config, registry);
  if (!provider) throw new AccountingNotConfiguredError("Muhasebe entegrasyonu yapılandırılmamış");
  return provider;
}
