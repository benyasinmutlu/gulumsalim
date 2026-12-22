import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { aiGenerationJobs, productImages, products, vendors } from "../../db/schema/index";
import { IN_FLIGHT_STATUSES } from "./job-state";
import { reReviewStatus } from "../vendors/vendor-products.review";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type AiGenerationJob = typeof aiGenerationJobs.$inferSelect;
export type NewAiGenerationJob = typeof aiGenerationJobs.$inferInsert;

// Satıcının kendi ürünü + o ürüne ait görsel (yalnız kendi görselinden video).
export async function findVendorProductImage(vendorId: number, productId: number, imageId: number) {
  const [row] = await db
    .select({
      productId: products.id,
      productName: products.name,
      productStatus: products.status,
      imageUrl: productImages.url,
      isDefectPhoto: productImages.isDefectPhoto,
    })
    .from(productImages)
    .innerJoin(products, eq(productImages.productId, products.id))
    .where(and(eq(productImages.id, imageId), eq(products.id, productId), eq(products.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

export async function findVendorStatus(vendorId: number): Promise<string | null> {
  const [row] = await db.select({ status: vendors.status }).from(vendors).where(eq(vendors.id, vendorId)).limit(1);
  return row?.status ?? null;
}

// Satıcı başına iş oluşturmayı serileştirir: eşzamanlı iki istek aynı anda
// sınırı/aktif iş sayısını okuyup ikisi de geçemez.
export async function lockVendorAiJobsTx(tx: Tx, vendorId: number) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('ai_generation_jobs'), ${vendorId}::int)`);
}

export async function countActiveJobsTx(tx: Tx, vendorId: number): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(aiGenerationJobs)
    .where(and(eq(aiGenerationJobs.vendorId, vendorId), inArray(aiGenerationJobs.status, [...IN_FLIGHT_STATUSES])));
  return row?.count ?? 0;
}

// Bu ay ücretlenen (succeeded: charge_try) + devam eden işlerin tahmini
// tutarı (estimated_charge_try). Kuruş hesabı çağıranda yapılır.
export async function sumCommittedChargesTx(tx: Tx | typeof db, vendorId: number, since: Date): Promise<string> {
  const [row] = await tx
    .select({
      total: sql<string>`COALESCE(SUM(CASE
        WHEN ${aiGenerationJobs.status} = 'succeeded' THEN ${aiGenerationJobs.chargeTry}
        WHEN ${aiGenerationJobs.status} IN ('pending', 'submitted', 'running') THEN ${aiGenerationJobs.estimatedChargeTry}
        ELSE 0 END), 0)::text`,
    })
    .from(aiGenerationJobs)
    .where(and(eq(aiGenerationJobs.vendorId, vendorId), gte(aiGenerationJobs.createdAt, since)));
  return row?.total ?? "0";
}

export async function insertJobTx(tx: Tx, values: NewAiGenerationJob): Promise<AiGenerationJob> {
  const [row] = await tx.insert(aiGenerationJobs).values(values).returning();
  if (!row) throw new Error("ai_generation_jobs insert döndürmedi");
  return row;
}

export async function markJobSubmitted(id: number, values: { falRequestId: string; statusUrl: string; responseUrl: string; submittedAt: Date; nextPollAt: Date }) {
  const [row] = await db
    .update(aiGenerationJobs)
    .set({ ...values, status: "submitted" })
    .where(and(eq(aiGenerationJobs.id, id), eq(aiGenerationJobs.status, "pending")))
    .returning();
  return row ?? null;
}

// Ücretsiz sonlandırma (failed/cancelled). Yalnız hâlâ devam eden iş.
export async function markJobFailed(id: number, error: string, status: "failed" | "cancelled" = "failed") {
  const [row] = await db
    .update(aiGenerationJobs)
    .set({ status, error: error.slice(0, 500), completedAt: new Date(), nextPollAt: null })
    .where(and(eq(aiGenerationJobs.id, id), inArray(aiGenerationJobs.status, [...IN_FLIGHT_STATUSES])))
    .returning();
  return row ?? null;
}

export async function updateJobPolling(id: number, values: { status?: "submitted" | "running"; nextPollAt: Date; pollAttempts: number; error?: string | null }) {
  await db
    .update(aiGenerationJobs)
    .set(values)
    .where(and(eq(aiGenerationJobs.id, id), inArray(aiGenerationJobs.status, ["submitted", "running"])));
}

export async function listDueJobs(now: Date, limit: number): Promise<AiGenerationJob[]> {
  return db
    .select()
    .from(aiGenerationJobs)
    .where(and(inArray(aiGenerationJobs.status, ["submitted", "running"]), lte(aiGenerationJobs.nextPollAt, now)))
    .orderBy(asc(aiGenerationJobs.nextPollAt))
    .limit(limit);
}

// Takılı kalmış "pending" (submit sırasında süreç çöktü): fal'a gidip
// gitmediği bilinmez; ücretsiz düşürülür.
export async function failStalePendingJobs(olderThan: Date): Promise<number> {
  const rows = await db
    .update(aiGenerationJobs)
    .set({ status: "failed", error: "Gönderim tamamlanamadı", completedAt: new Date() })
    .where(and(eq(aiGenerationJobs.status, "pending"), lte(aiGenerationJobs.createdAt, olderThan)))
    .returning({ id: aiGenerationJobs.id });
  return rows.length;
}

export async function lockJobForFinalizeTx(tx: Tx, id: number): Promise<AiGenerationJob | null> {
  const [row] = await tx.select().from(aiGenerationJobs).where(eq(aiGenerationJobs.id, id)).for("update").limit(1);
  return row ?? null;
}

export async function markJobSucceededTx(tx: Tx, id: number, values: { outputUrl: string; chargeTry: string; completedAt: Date }) {
  const [row] = await tx
    .update(aiGenerationJobs)
    .set({ ...values, status: "succeeded", nextPollAt: null, error: null })
    .where(and(eq(aiGenerationJobs.id, id), inArray(aiGenerationJobs.status, ["submitted", "running"])))
    .returning();
  return row ?? null;
}

export async function findVendorJob(vendorId: number, jobId: number): Promise<AiGenerationJob | null> {
  const [row] = await db
    .select()
    .from(aiGenerationJobs)
    .where(and(eq(aiGenerationJobs.id, jobId), eq(aiGenerationJobs.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

const vendorJobColumns = {
  id: aiGenerationJobs.id,
  productId: aiGenerationJobs.productId,
  status: aiGenerationJobs.status,
  prompt: aiGenerationJobs.prompt,
  sourceImageUrl: aiGenerationJobs.sourceImageUrl,
  outputUrl: aiGenerationJobs.outputUrl,
  estimatedChargeTry: aiGenerationJobs.estimatedChargeTry,
  chargeTry: aiGenerationJobs.chargeTry,
  error: aiGenerationJobs.error,
  createdAt: aiGenerationJobs.createdAt,
  completedAt: aiGenerationJobs.completedAt,
  attachedAt: aiGenerationJobs.attachedAt,
};

export async function listVendorJobs(vendorId: number, productId?: number) {
  return db
    .select(vendorJobColumns)
    .from(aiGenerationJobs)
    .where(productId ? and(eq(aiGenerationJobs.vendorId, vendorId), eq(aiGenerationJobs.productId, productId)) : eq(aiGenerationJobs.vendorId, vendorId))
    .orderBy(desc(aiGenerationJobs.createdAt))
    .limit(50);
}

export async function isAiJobOutput(url: string): Promise<boolean> {
  const [row] = await db.select({ id: aiGenerationJobs.id }).from(aiGenerationJobs).where(eq(aiGenerationJobs.outputUrl, url)).limit(1);
  return Boolean(row);
}

// bkz. satıcı paneli denetimi M7: yapay zekâ videosu da satıcının ürüne
// eklediği yeni video - bireysel satıcının onaylanmış ürünü, elle yüklenen
// videodaki gibi (vendor-products.review.ts "video") aynı transaction'da
// yeniden incelemeye düşer. Önceden bu yol kuralı atlıyordu.
export async function attachJobVideoTx(tx: Tx, input: { vendorId: number; productId: number; jobId: number; outputUrl: string; now: Date }) {
  const [product] = await tx
    .select({ id: products.id, videoUrl: products.videoUrl, status: products.status, vendorType: vendors.vendorType })
    .from(products)
    .innerJoin(vendors, eq(vendors.id, products.vendorId))
    .where(and(eq(products.id, input.productId), eq(products.vendorId, input.vendorId)))
    .for("update", { of: products })
    .limit(1);
  if (!product) return null;
  const status = product.videoUrl === input.outputUrl
    ? null
    : reReviewStatus({ vendorType: product.vendorType, currentStatus: product.status, reasons: ["video"] });
  await tx
    .update(products)
    .set({ videoUrl: input.outputUrl, videoAiGenerated: true, ...(status ? { status } : {}), updatedAt: input.now })
    .where(eq(products.id, input.productId));
  await tx.update(aiGenerationJobs).set({ attachedAt: input.now }).where(eq(aiGenerationJobs.id, input.jobId));
  return { previousVideoUrl: product.videoUrl, reReviewStatus: status };
}

// ---- admin ----
export async function listJobsForAdmin(filter: { vendorId?: number; status?: string; limit: number }) {
  const conditions = [
    filter.vendorId ? eq(aiGenerationJobs.vendorId, filter.vendorId) : undefined,
    filter.status ? eq(aiGenerationJobs.status, filter.status) : undefined,
  ].filter((c): c is NonNullable<typeof c> => Boolean(c));
  return db
    .select({
      ...vendorJobColumns,
      vendorId: aiGenerationJobs.vendorId,
      storeName: vendors.storeName,
      model: aiGenerationJobs.model,
      costUsd: aiGenerationJobs.costUsd,
      fxRate: aiGenerationJobs.fxRate,
      fxSource: aiGenerationJobs.fxSource,
      costTry: aiGenerationJobs.costTry,
      markup: aiGenerationJobs.markup,
      falRequestId: aiGenerationJobs.falRequestId,
    })
    .from(aiGenerationJobs)
    .innerJoin(vendors, eq(aiGenerationJobs.vendorId, vendors.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(aiGenerationJobs.createdAt))
    .limit(filter.limit);
}

// Dönem içindeki başarılı üretimlerin satıcı bazında maliyet/tahsilat özeti.
export async function summarizeChargesByVendor(since: Date, until: Date) {
  return db
    .select({
      vendorId: aiGenerationJobs.vendorId,
      storeName: vendors.storeName,
      succeeded: sql<number>`count(*) FILTER (WHERE ${aiGenerationJobs.status} = 'succeeded')`.mapWith(Number),
      failed: sql<number>`count(*) FILTER (WHERE ${aiGenerationJobs.status} = 'failed')`.mapWith(Number),
      costTry: sql<string>`COALESCE(SUM(${aiGenerationJobs.costTry}) FILTER (WHERE ${aiGenerationJobs.status} = 'succeeded'), 0)::text`,
      chargeTry: sql<string>`COALESCE(SUM(${aiGenerationJobs.chargeTry}) FILTER (WHERE ${aiGenerationJobs.status} = 'succeeded'), 0)::text`,
    })
    .from(aiGenerationJobs)
    .innerJoin(vendors, eq(aiGenerationJobs.vendorId, vendors.id))
    .where(and(gte(aiGenerationJobs.createdAt, since), lt(aiGenerationJobs.createdAt, until)))
    .groupBy(aiGenerationJobs.vendorId, vendors.storeName)
    .orderBy(desc(sql`3`));
}
