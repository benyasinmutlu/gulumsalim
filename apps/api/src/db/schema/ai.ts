import { sql } from "drizzle-orm";
import { bigint, check, index, integer, jsonb, numeric, pgTable, text, timestamp, unique } from "drizzle-orm/pg-core";
import { products } from "./catalog";
import { vendors } from "./vendors";

// Satıcının kullandıkça öde yapay zekâ üretimleri (bkz. modules/ai-media).
// Her satır tek bir fal.ai isteğidir; satıcıdan alınan tutarın (charge_try)
// TEK doğruluk kaynağı bu tablodur. Yalnız "succeeded" satırlar ücretlendirilir;
// pending/submitted/running satırların estimated_charge_try değeri aylık
// harcama sınırına (AI_VENDOR_MONTHLY_CAP_TRY) önceden sayılır.
export const AI_GENERATION_JOB_STATUSES = ["pending", "submitted", "running", "succeeded", "failed", "cancelled"] as const;
export const AI_GENERATION_JOB_KINDS = ["product_video"] as const;

function sqlList(values: readonly string[]) {
  return sql.raw(values.map((value) => `'${value}'`).join(", "));
}

export const aiGenerationJobs = pgTable(
  "ai_generation_jobs",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
    // Ürün silinirse ücret kaydı kalır (muhasebe izi); bağ boşa düşer.
    productId: bigint("product_id", { mode: "number" }).references(() => products.id, { onDelete: "set null" }),
    kind: text("kind").notNull().default("product_video"),
    model: text("model").notNull(),
    status: text("status").notNull().default("pending"),
    falRequestId: text("fal_request_id"),
    statusUrl: text("status_url"),
    responseUrl: text("response_url"),
    sourceImageUrl: text("source_image_url").notNull(),
    prompt: text("prompt"),
    // fal'a giden girdinin özeti (anahtar/secret içermez).
    inputSummary: jsonb("input_summary"),
    // Üretilen videonun BİZİM depomuzdaki URL'i (fal URL'i değil).
    outputUrl: text("output_url"),
    durationSeconds: integer("duration_seconds").notNull(),
    priceUsdPerSecond: numeric("price_usd_per_second", { precision: 10, scale: 6 }).notNull(),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull(),
    fxRate: numeric("fx_rate", { precision: 12, scale: 4 }).notNull(),
    fxSource: text("fx_source").notNull(),
    costTry: numeric("cost_try", { precision: 12, scale: 2 }).notNull(),
    markup: numeric("markup", { precision: 6, scale: 4 }).notNull(),
    estimatedChargeTry: numeric("estimated_charge_try", { precision: 12, scale: 2 }).notNull(),
    // Yalnız succeeded olunca dolar; satıcının ödemesinden düşülen tutar.
    chargeTry: numeric("charge_try", { precision: 12, scale: 2 }),
    pollAttempts: integer("poll_attempts").notNull().default(0),
    nextPollAt: timestamp("next_poll_at", { withTimezone: true, precision: 3 }),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    submittedAt: timestamp("submitted_at", { withTimezone: true, precision: 3 }),
    completedAt: timestamp("completed_at", { withTimezone: true, precision: 3 }),
    attachedAt: timestamp("attached_at", { withTimezone: true, precision: 3 }),
  },
  (t) => ({
    vendorCreatedIdx: index("idx_ai_jobs_vendor_created").on(t.vendorId, t.createdAt),
    statusPollIdx: index("idx_ai_jobs_status_poll").on(t.status, t.nextPollAt),
    productIdx: index("idx_ai_jobs_product").on(t.productId),
    falRequestUnique: unique("ai_jobs_fal_request_unique").on(t.falRequestId),
    statusCheck: check("ai_jobs_status_check", sql`${t.status} IN (${sqlList(AI_GENERATION_JOB_STATUSES)})`),
    kindCheck: check("ai_jobs_kind_check", sql`${t.kind} IN (${sqlList(AI_GENERATION_JOB_KINDS)})`),
    moneyCheck: check(
      "ai_jobs_money_check",
      sql`${t.costUsd} >= 0 AND ${t.costTry} >= 0 AND ${t.estimatedChargeTry} >= 0 AND (${t.chargeTry} IS NULL OR ${t.chargeTry} >= 0) AND ${t.markup} >= 1`,
    ),
    chargedOnlyOnSuccess: check(
      "ai_jobs_charge_success_check",
      sql`(${t.status} = 'succeeded') = (${t.chargeTry} IS NOT NULL)`,
    ),
  }),
);
