import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { accountingExternalRefs, accountingOutbox, orders } from "../../db/schema/index";
import type { AccountingEventInput, AccountingEventType, AccountingOutboxStatus } from "./accounting-events";
import { paymentOrphanedEvent } from "./accounting-events";
import type { AccountingExternalRefInput, AccountingOutboxEvent } from "./accounting.provider";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// İş transaction'ı ile AYNI bağlantıda outbox olayı yazar (bkz.
// inventory-sync.service.ts enqueueStockSyncTx). İş işlemi rollback olursa olay
// da rollback olur; commit olursa ikisi birlikte kalıcılaşır. Aynı
// idempotency anahtarı ikinci kez gelirse (tekrarlı callback, backfill) sessizce
// no-op: dönüş değeri satırın bu çağrıda yazılıp yazılmadığıdır.
export async function enqueueAccountingEventTx(tx: Tx, event: AccountingEventInput): Promise<boolean> {
  const rows = await tx
    .insert(accountingOutbox)
    .values({
      eventType: event.eventType,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      orderId: event.orderId,
      vendorId: event.vendorId,
      idempotencyKey: event.idempotencyKey,
      payload: event.payload,
      status: event.initialStatus,
    })
    .onConflictDoNothing({ target: accountingOutbox.idempotencyKey })
    .returning({ id: accountingOutbox.id });
  return rows.length === 1;
}

// bkz. muhasebe denetim raporu H1: siparişi "failed" bulan geç başarılı ödeme.
// Kendi kısa transaction'ında yazılır (bağlı bir iş durumu değişikliği yok).
export async function recordOrphanedPayment(input: Parameters<typeof paymentOrphanedEvent>[0]): Promise<boolean> {
  return db.transaction((tx) => enqueueAccountingEventTx(tx, paymentOrphanedEvent(input)));
}

export type ClaimedAccountingEvent = AccountingOutboxEvent & {
  claimToken: string;
  previousStatus: AccountingOutboxStatus;
};

// Bu durumlardaki daha eski bir olay, aynı siparişin (ya da aynı aggregate'in)
// yeni olaylarını bekletir: iade belgesi satış belgesinden, iptal ödeme
// kaydından önce sağlayıcıya gidemez. failed/needs_review da bekletir; admin
// karar verene kadar sıra bozulmaz.
const ORDERING_BLOCKING_STATUSES = sql.raw("'pending', 'processing', 'unknown_outcome', 'failed', 'needs_review'");

// İşlenmeye hazır olayları atomik claim eder (bkz. inventory-sync.repository.ts
// claimDueOutbox). FOR UPDATE SKIP LOCKED: iki worker aynı satırı alamaz.
// Lease'i dolmuş processing satırı (worker çöktü) yeniden alınabilir ama
// sonucu bilinmediği için previousStatus ile birlikte döner; çağıran taraf
// bunu mustReconcile olarak adapter'a iletir (kör tekrar gönderim yok).
export async function claimDueAccountingEvents(limit: number, leaseMs = 120_000): Promise<ClaimedAccountingEvent[]> {
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
  const safeLeaseMs = Math.max(30_000, Math.min(Math.trunc(leaseMs), 15 * 60_000));
  const claimToken = randomUUID();

  return db.transaction(async (tx) => {
    const claimed = await tx.execute<{ id: string | number; previous_status: AccountingOutboxStatus }>(sql`
      WITH candidates AS (
        SELECT candidate.id, candidate.status AS previous_status
        FROM ${accountingOutbox} AS candidate
        WHERE (
          (candidate.status IN ('pending', 'unknown_outcome') AND candidate.next_attempt_at <= now())
          OR (candidate.status = 'processing' AND candidate.lease_expires_at <= now())
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ${accountingOutbox} AS older
          WHERE older.id < candidate.id
            AND older.status IN (${ORDERING_BLOCKING_STATUSES})
            AND (
              (candidate.order_id IS NOT NULL AND older.order_id = candidate.order_id)
              OR (older.aggregate_type = candidate.aggregate_type AND older.aggregate_id = candidate.aggregate_id)
            )
        )
        ORDER BY candidate.id
        FOR UPDATE OF candidate SKIP LOCKED
        LIMIT ${safeLimit}
      )
      UPDATE ${accountingOutbox} AS target
      SET status = 'processing',
          claim_token = ${claimToken},
          lease_expires_at = now() + (${safeLeaseMs} * interval '1 millisecond'),
          updated_at = now()
      FROM candidates
      WHERE target.id = candidates.id
      RETURNING target.id, candidates.previous_status
    `);
    if (claimed.rows.length === 0) return [];
    const previousById = new Map(claimed.rows.map((row) => [Number(row.id), row.previous_status]));

    const rows = await tx
      .select({
        id: accountingOutbox.id,
        eventType: accountingOutbox.eventType,
        aggregateType: accountingOutbox.aggregateType,
        aggregateId: accountingOutbox.aggregateId,
        orderId: accountingOutbox.orderId,
        vendorId: accountingOutbox.vendorId,
        idempotencyKey: accountingOutbox.idempotencyKey,
        payload: accountingOutbox.payload,
        attempts: accountingOutbox.attempts,
        createdAt: accountingOutbox.createdAt,
      })
      .from(accountingOutbox)
      .where(inArray(accountingOutbox.id, [...previousById.keys()]))
      .orderBy(accountingOutbox.id);
    return rows.map((row) => ({
      ...row,
      eventType: row.eventType as AccountingEventType,
      aggregateType: row.aggregateType as ClaimedAccountingEvent["aggregateType"],
      claimToken,
      previousStatus: previousById.get(row.id) ?? "pending",
    }));
  });
}

function fenced(id: number, claimToken: string) {
  return and(eq(accountingOutbox.id, id), eq(accountingOutbox.status, "processing"), eq(accountingOutbox.claimToken, claimToken));
}

const RELEASED_CLAIM = { claimToken: null, leaseExpiresAt: null } as const;

function safeError(error: string): string {
  return error.slice(0, 500);
}

// Başarılı sonuç + sağlayıcı referansları tek transaction'da yazılır; lease'i
// kaybetmiş (fencing token'ı eskimiş) worker hiçbir şey yazamaz.
export async function markAccountingEventDone(
  id: number,
  claimToken: string,
  provider: string,
  refs: AccountingExternalRefInput[] = [],
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(accountingOutbox)
      .set({ ...RELEASED_CLAIM, status: "done", lastError: null, processedAt: new Date(), updatedAt: new Date() })
      .where(fenced(id, claimToken))
      .returning({ id: accountingOutbox.id });
    if (updated.length !== 1) return false;
    for (const ref of refs) {
      await tx
        .insert(accountingExternalRefs)
        .values({
          provider,
          entityType: ref.entityType,
          entityId: ref.entityId,
          documentKind: ref.documentKind,
          externalId: ref.externalId,
          externalNumber: ref.externalNumber ?? null,
          outboxEventId: id,
          metadata: ref.metadata ?? {},
        })
        .onConflictDoUpdate({
          target: [accountingExternalRefs.provider, accountingExternalRefs.entityType, accountingExternalRefs.entityId, accountingExternalRefs.documentKind],
          set: {
            externalId: ref.externalId,
            externalNumber: ref.externalNumber ?? null,
            outboxEventId: id,
            metadata: ref.metadata ?? {},
            updatedAt: new Date(),
          },
        });
    }
    return true;
  });
}

export type AccountingFailureTransition =
  | { status: "pending" | "unknown_outcome"; error: string; nextAttemptAt: Date }
  | { status: "failed"; error: string };

// Geçici hata -> pending (geri çekilmeli), belirsiz sonuç -> unknown_outcome
// (bir sonraki claim'de mustReconcile), kalıcı -> failed. Hepsi fenced.
export async function markAccountingEventFailure(id: number, claimToken: string, transition: AccountingFailureTransition): Promise<boolean> {
  const rows = await db
    .update(accountingOutbox)
    .set({
      ...RELEASED_CLAIM,
      status: transition.status,
      attempts: sql`${accountingOutbox.attempts} + 1`,
      lastError: safeError(transition.error),
      ...(transition.status === "failed" ? { processedAt: new Date() } : { nextAttemptAt: transition.nextAttemptAt }),
      updatedAt: new Date(),
    })
    .where(fenced(id, claimToken))
    .returning({ id: accountingOutbox.id });
  return rows.length === 1;
}

// Adapter "bu olay için belge yok" (skipped) ya da "insan kararı gerekli"
// (needs_review) dediğinde.
export async function markAccountingEventSettled(
  id: number,
  claimToken: string,
  status: Extract<AccountingOutboxStatus, "skipped" | "needs_review">,
  reason: string,
): Promise<boolean> {
  const rows = await db
    .update(accountingOutbox)
    .set({ ...RELEASED_CLAIM, status, lastError: safeError(reason), processedAt: new Date(), updatedAt: new Date() })
    .where(fenced(id, claimToken))
    .returning({ id: accountingOutbox.id });
  return rows.length === 1;
}

// Dry-run worker'ı için: claim ETMEDEN (durum değiştirmeden) sıradaki pending
// olayları okur. Böylece dry-run kapatılıp canlıya geçildiğinde hiçbir olay
// "işlenmiş" sayılıp atlanmaz.
export async function peekPendingAccountingEvents(afterId: number, limit: number): Promise<AccountingOutboxEvent[]> {
  const rows = await db
    .select({
      id: accountingOutbox.id,
      eventType: accountingOutbox.eventType,
      aggregateType: accountingOutbox.aggregateType,
      aggregateId: accountingOutbox.aggregateId,
      orderId: accountingOutbox.orderId,
      vendorId: accountingOutbox.vendorId,
      idempotencyKey: accountingOutbox.idempotencyKey,
      payload: accountingOutbox.payload,
      attempts: accountingOutbox.attempts,
      createdAt: accountingOutbox.createdAt,
    })
    .from(accountingOutbox)
    .where(and(eq(accountingOutbox.status, "pending"), gt(accountingOutbox.id, afterId)))
    .orderBy(accountingOutbox.id)
    .limit(Math.max(1, Math.min(Math.trunc(limit), 100)));
  return rows.map((row) => ({
    ...row,
    eventType: row.eventType as AccountingEventType,
    aggregateType: row.aggregateType as AccountingOutboxEvent["aggregateType"],
  }));
}

// ---------- Admin görünürlüğü ----------

export async function listAccountingOutbox(filter: { status?: AccountingOutboxStatus; eventType?: AccountingEventType; limit?: number }) {
  const conditions = [
    filter.status ? eq(accountingOutbox.status, filter.status) : undefined,
    filter.eventType ? eq(accountingOutbox.eventType, filter.eventType) : undefined,
  ].filter((condition) => condition !== undefined);
  return db
    .select({
      id: accountingOutbox.id,
      eventType: accountingOutbox.eventType,
      aggregateType: accountingOutbox.aggregateType,
      aggregateId: accountingOutbox.aggregateId,
      orderId: accountingOutbox.orderId,
      vendorId: accountingOutbox.vendorId,
      idempotencyKey: accountingOutbox.idempotencyKey,
      status: accountingOutbox.status,
      attempts: accountingOutbox.attempts,
      nextAttemptAt: accountingOutbox.nextAttemptAt,
      lastError: accountingOutbox.lastError,
      reviewedAt: accountingOutbox.reviewedAt,
      reviewNote: accountingOutbox.reviewNote,
      processedAt: accountingOutbox.processedAt,
      createdAt: accountingOutbox.createdAt,
    })
    .from(accountingOutbox)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(accountingOutbox.id))
    .limit(Math.max(1, Math.min(filter.limit ?? 100, 200)));
}

export async function countAccountingOutboxByStatus(): Promise<Record<string, number>> {
  const rows = await db
    .select({ status: accountingOutbox.status, count: sql<number>`count(*)`.mapWith(Number) })
    .from(accountingOutbox)
    .groupBy(accountingOutbox.status);
  return Object.fromEntries(rows.map((row) => [row.status, row.count]));
}

// Geç gelen (sipariş failed iken çekilmiş) ödemeler. İncelenmemişler önce.
export async function listOrphanedPayments(limit = 100) {
  return db
    .select({
      id: accountingOutbox.id,
      orderId: accountingOutbox.orderId,
      status: accountingOutbox.status,
      payload: accountingOutbox.payload,
      reviewedAt: accountingOutbox.reviewedAt,
      reviewNote: accountingOutbox.reviewNote,
      createdAt: accountingOutbox.createdAt,
      orderNumber: orders.orderNumber,
      orderStatus: orders.status,
      orderPaymentStatus: orders.paymentStatus,
      orderTotal: orders.total,
    })
    .from(accountingOutbox)
    .leftJoin(orders, eq(accountingOutbox.orderId, orders.id))
    .where(eq(accountingOutbox.eventType, "payment.orphaned"))
    .orderBy(sql`${accountingOutbox.reviewedAt} IS NOT NULL`, desc(accountingOutbox.id))
    .limit(Math.max(1, Math.min(limit, 200)));
}

export async function countUnreviewedOrphanedPayments(): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(accountingOutbox)
    .where(and(eq(accountingOutbox.eventType, "payment.orphaned"), isNull(accountingOutbox.reviewedAt)));
  return row?.count ?? 0;
}

// Takılan bir olayın admin çözümü. needs_review/failed/unknown_outcome
// olaylar aynı siparişin sonraki olaylarını bekletir (ORDERING_BLOCKING_
// STATUSES); bu iki işlem kuyruğu açar:
//  - retry: sorun giderildi (ör. Mikro'da hizmet kartı açıldı) -> pending,
//    deneme sayacı sıfır. Adapter göndermeden önce sağlayıcıda referansla
//    aradığı için tekrar deneme çift belge üretmez.
//  - skip: belge sağlayıcıda elle düzenlendi (ör. iade faturası Mikro'da
//    kesildi) -> skipped, admin notu last_error/review_note'a yazılır.
// payment.orphaned bu akışın dışındadır (worker onu hiç işlemez; inceleme
// notu acknowledge ile tutulur).
export type AccountingResolution = "retry" | "skip";
export const RESOLVABLE_STATUSES = ["needs_review", "failed", "unknown_outcome"] as const;

export function accountingResolutionPatch(action: AccountingResolution, adminId: number, note: string, now = new Date()) {
  const review = { reviewedAt: now, reviewedBy: adminId, reviewNote: note.slice(0, 1000), updatedAt: now };
  if (action === "retry") {
    return { ...RELEASED_CLAIM, ...review, status: "pending" as const, attempts: 0, nextAttemptAt: now, lastError: null, processedAt: null };
  }
  return { ...RELEASED_CLAIM, ...review, status: "skipped" as const, lastError: safeError(`ADMIN_ELLE_HALLEDILDI: ${note}`), processedAt: now };
}

export async function resolveAccountingEvent(id: number, adminId: number, action: AccountingResolution, note: string) {
  const [row] = await db
    .update(accountingOutbox)
    .set(accountingResolutionPatch(action, adminId, note))
    .where(and(
      eq(accountingOutbox.id, id),
      inArray(accountingOutbox.status, [...RESOLVABLE_STATUSES]),
      ne(accountingOutbox.eventType, "payment.orphaned"),
    ))
    .returning({ id: accountingOutbox.id, eventType: accountingOutbox.eventType, status: accountingOutbox.status });
  return row ?? null;
}

// Admin incelemesini kaydeder (ör. "iyzico panelinden elle iade edildi").
// Olayın durumu DEĞİŞMEZ: muhasebe tarafında nasıl kaydedileceği sağlayıcı/
// muhasebeci kararıdır; burada yalnız uyarının görüldüğü ve ne yapıldığı izlenir.
export async function acknowledgeAccountingEvent(id: number, adminId: number, note: string) {
  const [row] = await db
    .update(accountingOutbox)
    .set({ reviewedAt: new Date(), reviewedBy: adminId, reviewNote: note.slice(0, 1000), updatedAt: new Date() })
    .where(and(
      eq(accountingOutbox.id, id),
      isNull(accountingOutbox.reviewedAt),
      inArray(accountingOutbox.status, ["needs_review", "failed", "unknown_outcome"]),
    ))
    .returning({ id: accountingOutbox.id, eventType: accountingOutbox.eventType, reviewedAt: accountingOutbox.reviewedAt });
  return row ?? null;
}
