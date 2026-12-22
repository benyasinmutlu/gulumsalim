import { sql } from "drizzle-orm";
import { bigint, check, index, integer, jsonb, pgTable, text, timestamp, unique } from "drizzle-orm/pg-core";
import { adminUsers } from "./customers";

// bkz. muhasebe denetim raporu (2026-11-27) §6/§8: dış muhasebe/e-belge
// sağlayıcısı henüz seçilmedi. Finansal olaylar (ödeme, iptal, teslim/komisyon,
// iade, satıcı ödemesi) iş transaction'ı ile AYNI transaction'da buraya
// yazılır; böylece sağlayıcı seçildiği gün geriye dönük hiçbir olay kaybolmaz.
// Tasarım stock_sync_outbox ile aynı (claim_token fencing + SKIP LOCKED +
// lease) ama durumlar pgEnum yerine text + CHECK (bkz. integrations.ts
// enum/aynı-migration notu). Tutarlar payload içinde ASLA float değildir:
// numeric kolonlardan gelen kesin ondalık string'ler ("149.90") taşınır.
export const ACCOUNTING_EVENT_TYPES = [
  "order.paid",
  "order_item.cancelled_after_payment",
  "order_item.delivered",
  "refund.completed",
  "payout.paid",
  "payment.orphaned",
  // Satıcı kesinti defteri (ceza/AI bedeli/iade geri alımı) - satıcı carisine
  // borç kaydı; iptalinde ters kayıt.
  "vendor_adjustment.recorded",
  "vendor_adjustment.reversed",
  // Satıcıya kullandıkça öde yapay zekâ ücreti (bkz. modules/ai-media).
  "ai_usage.charged",
  // Ödeme sepeti v2: satıcının son kalemi iptal/iade olunca müşteriye iade
  // edilen kargo ücreti (bkz. order_shipping_charges). Kargo platformundur;
  // satıcı carisine dokunmaz.
  "shipping_refund.completed",
] as const;
export const ACCOUNTING_AGGREGATE_TYPES = ["order", "order_item", "refund", "payout", "vendor_adjustment", "ai_generation_job", "order_shipping_charge"] as const;
// pending: işlenmeyi bekliyor | processing: bir worker lease ile işliyor |
// done: sağlayıcıya yansıdı | failed: kalıcı hata, admin incelemeli |
// unknown_outcome: dış çağrının sonucu belirsiz, tekrar göndermeden ÖNCE
// sağlayıcıda idempotency anahtarıyla sorgulanmalı | needs_review: otomatik
// işlenmez, insan kararı gerekir | skipped: bilinçli olarak gönderilmedi.
export const ACCOUNTING_OUTBOX_STATUSES = ["pending", "processing", "done", "failed", "unknown_outcome", "needs_review", "skipped"] as const;

function sqlList(values: readonly string[]) {
  return sql.raw(values.map((value) => `'${value}'`).join(", "));
}

export const accountingOutbox = pgTable(
  "accounting_outbox",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    eventType: text("event_type").notNull(),
    aggregateType: text("aggregate_type").notNull(),
    aggregateId: bigint("aggregate_id", { mode: "number" }).notNull(),
    // Sıralama kapsamı: aynı siparişe ait olaylar (ödeme -> iptal/teslim ->
    // iade) sağlayıcıya oluşma sırasıyla gider; iade belgesi asıl satış
    // belgesinden önce kesilemez. Satıcı ödemesi gibi siparişe bağlı
    // olmayan olaylarda null.
    orderId: bigint("order_id", { mode: "number" }),
    vendorId: bigint("vendor_id", { mode: "number" }),
    // Deterministik anahtar (ör. "order.paid:123"). Geriye dönük doldurma
    // (backfill) aynı anahtarları üretir; tekrar çalıştırmak no-op olur.
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").notNull().default({}),
    status: text("status").notNull().default("pending"),
    // Birden fazla API instance'ı aynı olayı claim etse bile yalnız aktif
    // lease sahibi sonucu yazabilsin diye fencing token.
    claimToken: text("claim_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, precision: 3 }),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    // Yalnız güvenli hata kodu/açıklaması (≤500 karakter); secret veya
    // sağlayıcı istek gövdesi yazılmaz.
    lastError: text("last_error"),
    // needs_review/failed kayıtlarında admin incelemesinin izi (ör. geç gelen
    // ödeme için iyzico panelinde yapılan elle iade notu).
    reviewedAt: timestamp("reviewed_at", { withTimezone: true, precision: 3 }),
    reviewedBy: bigint("reviewed_by", { mode: "number" }).references(() => adminUsers.id),
    reviewNote: text("review_note"),
    processedAt: timestamp("processed_at", { withTimezone: true, precision: 3 }),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (t) => ({
    idempotencyKeyUnique: unique("uq_accounting_outbox_idempotency_key").on(t.idempotencyKey),
    // Worker sorgusu: zamanı gelmiş pending/unknown_outcome + lease'i dolmuş processing.
    dueIdx: index("idx_accounting_outbox_due")
      .on(t.status, t.nextAttemptAt)
      .where(sql`${t.status} IN ('pending', 'processing', 'unknown_outcome')`),
    orderQueueIdx: index("idx_accounting_outbox_order_queue").on(t.orderId, t.id).where(sql`${t.orderId} IS NOT NULL`),
    aggregateIdx: index("idx_accounting_outbox_aggregate").on(t.aggregateType, t.aggregateId, t.id),
    // Admin uyarı listesi (ör. payment.orphaned + needs_review).
    eventStatusIdx: index("idx_accounting_outbox_event_status").on(t.eventType, t.status, t.createdAt),
    eventTypeCheck: check("accounting_outbox_event_type_check", sql`${t.eventType} IN (${sqlList(ACCOUNTING_EVENT_TYPES)})`),
    aggregateTypeCheck: check("accounting_outbox_aggregate_type_check", sql`${t.aggregateType} IN (${sqlList(ACCOUNTING_AGGREGATE_TYPES)})`),
    statusCheck: check("accounting_outbox_status_check", sql`${t.status} IN (${sqlList(ACCOUNTING_OUTBOX_STATUSES)})`),
    attemptsCheck: check("accounting_outbox_attempts_check", sql`${t.attempts} >= 0`),
    idempotencyKeyCheck: check("accounting_outbox_idempotency_key_check", sql`length(${t.idempotencyKey}) BETWEEN 1 AND 200`),
  }),
);

// Yerel bir varlığın (sipariş, kalem, iade, satıcı ödemesi, satıcı/müşteri
// carisi...) sağlayıcıdaki karşılığı. Sağlayıcıya özel kolon YOK: hangi
// sağlayıcı seçilirse seçilsin aynı tablo kullanılır. document_kind aynı
// varlığın birden fazla belgesini ayırır (ör. bir kalem için satış faturası
// ve iade faturası). Bir varlık+belge türü sağlayıcı başına tek kayda, bir dış
// kimlik de sağlayıcı+belge türü içinde tek yerel varlığa bağlanabilir.
export const accountingExternalRefs = pgTable(
  "accounting_external_refs",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    provider: text("provider").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: bigint("entity_id", { mode: "number" }).notNull(),
    documentKind: text("document_kind").notNull().default("record"),
    externalId: text("external_id").notNull(),
    // Sağlayıcının insan tarafından okunan numarası (ör. fatura no) varsa.
    externalNumber: text("external_number"),
    // Bu eşlemeyi üreten outbox olayı (geriye dönük içe aktarmada null).
    outboxEventId: bigint("outbox_event_id", { mode: "number" }).references(() => accountingOutbox.id),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (t) => ({
    entityUnique: unique("uq_accounting_ref_entity").on(t.provider, t.entityType, t.entityId, t.documentKind),
    externalUnique: unique("uq_accounting_ref_external").on(t.provider, t.documentKind, t.externalId),
    outboxIdx: index("idx_accounting_refs_outbox_event").on(t.outboxEventId),
    nonEmptyCheck: check(
      "accounting_ref_non_empty_check",
      sql`length(${t.provider}) > 0 AND length(${t.entityType}) > 0 AND length(${t.documentKind}) > 0 AND length(${t.externalId}) > 0`,
    ),
  }),
);
