import { env } from "../../config/env";
import { db } from "../../db/client";
import { deleteObject } from "../../lib/storage";
import { isSupportedVideoContent, saveVideo } from "../../lib/video-upload";
import { aiUsageChargedEvent } from "../accounting/accounting-events";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";
import { recordVendorAdjustmentTx } from "../vendors/vendor-adjustments";
import { reReviewResponseFields } from "../vendors/vendor-products.review";
import {
  attachJobVideoTx,
  countActiveJobsTx,
  failStalePendingJobs,
  findVendorJob,
  findVendorProductImage,
  findVendorStatus,
  insertJobTx,
  isAiJobOutput,
  listDueJobs,
  lockJobForFinalizeTx,
  lockVendorAiJobsTx,
  markJobFailed,
  markJobSubmitted,
  markJobSucceededTx,
  sumCommittedChargesTx,
  updateJobPolling,
  type AiGenerationJob,
} from "./ai-media.repository";
import { fitsMonthlyCap, formatKurusTry, istanbulDateKey, istanbulMonthStart, moneyToKurus, quoteAiVideo, type AiPriceQuote } from "./ai-pricing";
import { createFalClient, extractVideoUrl, FalError, type FalClient } from "./fal-client";
import { FxUnavailableError, getUsdTryRate } from "./fx-rate";
import { decideAfterError, decideAfterStatus, isInFlight } from "./job-state";
import { buildModelPrompt, checkAiPrompt } from "./prompt-filter";

// =============================================================================
// Satıcıya kullandıkça öde yapay zekâ video üretimi (fal.ai).
// =============================================================================
// 1) Satıcı fiyatı görür, "yapay zekâ ile üretildiği belirtilecek, ürünü
//    olduğundan farklı göstermeyecek" onayını verir ve kendi ürün görselini seçer.
// 2) Sınırlar (aylık tutar, aktif iş, saatlik istek, platform günlük kapasite)
//    satıcı başına kilit altında kontrol edilir; iş "pending" olarak yazılır.
// 3) fal kuyruğuna gönderilir ("submitted"); zamanlayıcı durumu yoklar.
// 4) COMPLETED: video bizim depoya indirilir, iş "succeeded" olur ve ücret
//    (charge_try) AYNI transaction'da satıcı kesinti defterine + muhasebe
//    outbox'ına yazılır. Hata/zaman aşımı ücretsizdir.
// 5) Video ürüne satıcı onaylayınca eklenir (products.video_ai_generated).

export class AiDisabledError extends Error {}
export class AiPromptRejectedError extends Error {}
export class AiSourceNotFoundError extends Error {}
export class AiVendorNotActiveError extends Error {}
export class AiAcknowledgementRequiredError extends Error {}
export class AiRateLimitedError extends Error {}
export class AiPlatformCapacityError extends Error {}
export class AiTooManyActiveJobsError extends Error {}
export class AiMonthlyCapError extends Error {
  constructor(readonly remainingTry: string) {
    super("Aylık yapay zekâ harcama sınırı aşılıyor");
  }
}
export class AiPricingUnavailableError extends Error {}
export class AiProviderError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}
export class AiJobNotReadyError extends Error {}

export interface AiRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", ttl: number): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface AiLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface AiMediaDeps {
  redis: AiRedis;
  falClient?: FalClient;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: AiLogger;
}

const VENDOR_HOURLY_LIMIT = 10;
const STALE_PENDING_MS = 5 * 60 * 1000;
const POLL_BATCH = 10;

const INCREMENT_WITH_EXPIRY = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
return count
`;

export function aiVideoEnabled(): boolean {
  return Boolean(env.FAL_KEY && env.FAL_MAGI_PRICE_USD_PER_SECOND);
}

function falClientFor(deps: AiMediaDeps): FalClient {
  if (deps.falClient) return deps.falClient;
  if (!env.FAL_KEY) throw new AiDisabledError("Yapay zekâ video üretimi kapalı");
  return createFalClient({ key: env.FAL_KEY, fetchImpl: deps.fetchImpl });
}

async function incrementWithExpiry(redis: AiRedis, key: string, ttlSec: number): Promise<number> {
  return Number(await redis.eval(INCREMENT_WITH_EXPIRY, 1, key, ttlSec));
}

// FAL_MAGI_EXTRA_INPUT: modele eklenecek alanlar (ör. çözünürlük/kare sayısı).
// prompt ve image_url bu yolla ezilemez.
export function parseExtraInput(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const { prompt: _prompt, image_url: _imageUrl, ...rest } = parsed as Record<string, unknown>;
    void _prompt;
    void _imageUrl;
    return rest;
  } catch {
    return {};
  }
}

// Yerel depodaki görsel "/uploads/..." biçimindedir; fal'ın indirebilmesi
// için sitenin herkese açık adresiyle mutlak URL'e çevrilir.
export function absoluteMediaUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `${env.SITE_URL.replace(/\/+$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
}

export async function quoteCurrentPrice(deps: AiMediaDeps): Promise<AiPriceQuote & { fxSource: string }> {
  const price = env.FAL_MAGI_PRICE_USD_PER_SECOND;
  if (!price) throw new AiDisabledError("Yapay zekâ video üretimi kapalı");
  let fx;
  try {
    fx = await getUsdTryRate({ redis: deps.redis, fetchImpl: deps.fetchImpl, fallback: env.FX_USD_TRY_FALLBACK, now: deps.now?.() });
  } catch (err) {
    if (err instanceof FxUnavailableError) throw new AiPricingUnavailableError("Döviz kuru alınamadığı için fiyat hesaplanamadı");
    throw err;
  }
  const quote = quoteAiVideo({
    priceUsdPerSecond: price,
    durationSeconds: env.FAL_MAGI_DURATION_SECONDS,
    fxRate: fx.rate,
    markup: env.AI_CHARGE_MARKUP,
  });
  return { ...quote, fxSource: fx.source };
}

export async function getVendorAiOverview(deps: AiMediaDeps, vendorId: number) {
  const now = deps.now?.() ?? new Date();
  const committed = moneyToKurus(await sumCommittedChargesTx(db, vendorId, istanbulMonthStart(now)));
  const capKurus = moneyToKurus(env.AI_VENDOR_MONTHLY_CAP_TRY.toFixed(2));
  const base = {
    enabled: aiVideoEnabled(),
    model: env.FAL_MAGI_ENDPOINT,
    durationSeconds: env.FAL_MAGI_DURATION_SECONDS,
    monthlyCapTry: formatKurusTry(capKurus),
    monthCommittedTry: formatKurusTry(committed),
    remainingTry: formatKurusTry(capKurus > committed ? capKurus - committed : 0n),
  };
  if (!base.enabled) return { ...base, estimatedChargeTry: null, priceMessage: null };
  try {
    const quote = await quoteCurrentPrice(deps);
    return { ...base, estimatedChargeTry: quote.chargeTry, priceMessage: `Bu üretim yaklaşık ${quote.chargeTry} TL, ödemenizden düşülecek` };
  } catch (err) {
    if (err instanceof AiPricingUnavailableError) return { ...base, estimatedChargeTry: null, priceMessage: err.message };
    throw err;
  }
}

export async function startProductVideoJob(
  deps: AiMediaDeps,
  input: { vendorId: number; productId: number; imageId: number; prompt?: string | null; acknowledged: boolean },
): Promise<AiGenerationJob> {
  if (!aiVideoEnabled()) throw new AiDisabledError("Yapay zekâ video üretimi şu an kapalı");
  if (!input.acknowledged) throw new AiAcknowledgementRequiredError("Onay kutusu işaretlenmeli");
  const promptCheck = checkAiPrompt(input.prompt);
  if (!promptCheck.ok) throw new AiPromptRejectedError(promptCheck.reason);

  if ((await findVendorStatus(input.vendorId)) !== "active") throw new AiVendorNotActiveError("Mağazanız aktif değil");
  const source = await findVendorProductImage(input.vendorId, input.productId, input.imageId);
  if (!source) throw new AiSourceNotFoundError("Ürün ya da görsel bulunamadı");

  const now = deps.now?.() ?? new Date();
  const hourKey = `ai:vendor:${input.vendorId}:hour:${Math.floor(now.getTime() / 3_600_000)}`;
  if ((await incrementWithExpiry(deps.redis, hourKey, 3_700)) > VENDOR_HOURLY_LIMIT) {
    throw new AiRateLimitedError("Saatlik üretim sınırına ulaştınız, lütfen daha sonra tekrar deneyin");
  }

  const quote = await quoteCurrentPrice(deps);
  const monthStart = istanbulMonthStart(now);

  const job = await db.transaction(async (tx) => {
    await lockVendorAiJobsTx(tx, input.vendorId);
    if ((await countActiveJobsTx(tx, input.vendorId)) >= env.AI_VENDOR_MAX_ACTIVE_JOBS) {
      throw new AiTooManyActiveJobsError("Devam eden üretimleriniz bitmeden yenisini başlatamazsınız");
    }
    const committed = moneyToKurus(await sumCommittedChargesTx(tx, input.vendorId, monthStart));
    if (!fitsMonthlyCap(committed, quote.chargeKurus, env.AI_VENDOR_MONTHLY_CAP_TRY)) {
      const capKurus = moneyToKurus(env.AI_VENDOR_MONTHLY_CAP_TRY.toFixed(2));
      throw new AiMonthlyCapError(formatKurusTry(capKurus > committed ? capKurus - committed : 0n));
    }
    return insertJobTx(tx, {
      vendorId: input.vendorId,
      productId: input.productId,
      kind: "product_video",
      model: env.FAL_MAGI_ENDPOINT,
      status: "pending",
      sourceImageUrl: source.imageUrl,
      prompt: promptCheck.value || null,
      inputSummary: { imageId: input.imageId, durationSeconds: quote.durationSeconds, extra: parseExtraInput(env.FAL_MAGI_EXTRA_INPUT) },
      durationSeconds: quote.durationSeconds,
      priceUsdPerSecond: quote.priceUsdPerSecond,
      costUsd: quote.costUsd,
      fxRate: quote.fxRate,
      fxSource: quote.fxSource,
      costTry: quote.costTry,
      markup: quote.markup,
      estimatedChargeTry: quote.chargeTry,
      createdAt: now,
    });
  });

  // Platform günlük kapasitesi (bütçe sigortası): iş yazıldıktan sonra sayılır
  // ki sınır reddi satıcının aylık kotasını boşa tüketmesin.
  const dayKey = `ai:platform:jobs:${istanbulDateKey(now)}`;
  if ((await incrementWithExpiry(deps.redis, dayKey, 26 * 3600)) > env.AI_PLATFORM_DAILY_JOB_CAP) {
    await markJobFailed(job.id, "Platform günlük kapasitesi doldu", "cancelled");
    throw new AiPlatformCapacityError("Yapay zekâ üretimi bugün için kapasiteye ulaştı, yarın tekrar deneyin");
  }

  try {
    const submitted = await falClientFor(deps).submit(env.FAL_MAGI_ENDPOINT, {
      ...parseExtraInput(env.FAL_MAGI_EXTRA_INPUT),
      prompt: buildModelPrompt(promptCheck.value),
      image_url: absoluteMediaUrl(source.imageUrl),
    });
    const updated = await markJobSubmitted(job.id, {
      falRequestId: submitted.requestId,
      statusUrl: submitted.statusUrl,
      responseUrl: submitted.responseUrl,
      submittedAt: now,
      nextPollAt: new Date(now.getTime() + 10_000),
    });
    return updated ?? job;
  } catch (err) {
    const message = err instanceof FalError ? err.message : "Yapay zekâ servisine ulaşılamadı";
    await markJobFailed(job.id, message);
    deps.log?.warn({ jobId: job.id, err: message }, "fal submit başarısız (ücret yok)");
    throw new AiProviderError("Yapay zekâ servisi isteği kabul etmedi, ücret alınmadı", err instanceof FalError ? err.retryable : true);
  }
}

async function finalizeJob(deps: AiMediaDeps, job: AiGenerationJob, fal: FalClient): Promise<AiGenerationJob | null> {
  const output = await fal.result(job.responseUrl!);
  const videoUrl = extractVideoUrl(output);
  if (!videoUrl) throw new FalError("fal çıktısında video yok", false);
  const buffer = await fal.downloadVideo(videoUrl);
  if (!isSupportedVideoContent(buffer, "video/mp4")) throw new FalError("Üretilen dosya geçerli bir MP4 değil", false);
  const storedUrl = await saveVideo(`videos/${job.vendorId}/ai`, buffer, "video/mp4");
  const now = deps.now?.() ?? new Date();
  try {
    const updated = await db.transaction(async (tx) => {
      const locked = await lockJobForFinalizeTx(tx, job.id);
      if (!locked || !isInFlight(locked.status) || locked.status === "pending") return null;
      const chargeTry = locked.estimatedChargeTry;
      const succeeded = await markJobSucceededTx(tx, job.id, { outputUrl: storedUrl, chargeTry, completedAt: now });
      if (!succeeded) return null;
      await recordVendorAdjustmentTx(tx, {
        vendorId: locked.vendorId,
        kind: "ai_usage",
        amount: chargeTry,
        refType: "ai_generation_job",
        refId: String(locked.id),
        reason: `Yapay zekâ ürün videosu #${locked.id}${locked.productId ? ` (ürün ${locked.productId})` : ""}`,
      });
      await enqueueAccountingEventTx(
        tx,
        aiUsageChargedEvent({
          jobId: locked.id,
          vendorId: locked.vendorId,
          productId: locked.productId,
          model: locked.model,
          costUsd: locked.costUsd,
          fxRate: locked.fxRate,
          costTry: locked.costTry,
          chargeTry,
          chargedAt: now,
        }),
      );
      return succeeded;
    });
    if (!updated) await deleteObject(storedUrl).catch(() => undefined);
    return updated;
  } catch (err) {
    await deleteObject(storedUrl).catch(() => undefined);
    throw err;
  }
}

// Tek işin bir yoklama turu. Hata fırlatmaz; sonucu DB'ye yazar.
export async function processJob(deps: AiMediaDeps, job: AiGenerationJob): Promise<"succeeded" | "waiting" | "failed" | "skipped"> {
  const now = deps.now?.() ?? new Date();
  const submittedAt = job.submittedAt ?? job.createdAt;
  if (!job.statusUrl || !job.responseUrl) {
    await markJobFailed(job.id, "fal istek bilgisi eksik");
    return "failed";
  }
  let fal: FalClient;
  try {
    fal = falClientFor(deps);
  } catch {
    // Anahtar kaldırıldı: iş bekletilmez, ücretsiz düşürülür.
    await markJobFailed(job.id, "Yapay zekâ servisi kapatıldı");
    return "failed";
  }
  try {
    const falStatus = await fal.status(job.statusUrl);
    const decision = decideAfterStatus({ falStatus, submittedAt, now });
    if (decision.action === "finalize") {
      const result = await finalizeJob(deps, job, fal);
      return result ? "succeeded" : "skipped";
    }
    if (decision.action === "fail") {
      await markJobFailed(job.id, decision.reason);
      return "failed";
    }
    if (decision.action === "wait") {
      // running'den geri submitted'a dönülmez.
      const status = job.status === "running" ? "running" : decision.status;
      await updateJobPolling(job.id, { status, nextPollAt: decision.nextPollAt, pollAttempts: 0, error: null });
    }
    return "waiting";
  } catch (err) {
    const retryable = err instanceof FalError ? err.retryable : true;
    const message = err instanceof FalError ? err.message : "İşlem hatası";
    if (!(err instanceof FalError)) deps.log?.error({ err, jobId: job.id }, "Yapay zekâ işi işlenemedi");
    const decision = decideAfterError({ retryable, submittedAt, now, pollAttempts: job.pollAttempts, message });
    if (decision.action === "fail") {
      await markJobFailed(job.id, decision.reason);
      deps.log?.warn({ jobId: job.id, reason: decision.reason }, "Yapay zekâ işi ücretsiz düşürüldü");
      return "failed";
    }
    if (decision.action === "retry") {
      await updateJobPolling(job.id, { nextPollAt: decision.nextPollAt, pollAttempts: job.pollAttempts + 1, error: message });
    }
    return "waiting";
  }
}

export async function processDueJobs(deps: AiMediaDeps): Promise<{ processed: number; staleFailed: number }> {
  const now = deps.now?.() ?? new Date();
  const staleFailed = await failStalePendingJobs(new Date(now.getTime() - STALE_PENDING_MS));
  const due = await listDueJobs(now, POLL_BATCH);
  for (const job of due) {
    await processJob(deps, job);
  }
  return { processed: due.length, staleFailed };
}

export async function attachJobVideo(vendorId: number, jobId: number) {
  const job = await findVendorJob(vendorId, jobId);
  if (!job) throw new AiSourceNotFoundError("Üretim bulunamadı");
  const productId = job.productId;
  if (!productId) throw new AiSourceNotFoundError("Ürün silinmiş");
  if (job.status !== "succeeded" || !job.outputUrl) throw new AiJobNotReadyError("Video henüz hazır değil");
  const outputUrl = job.outputUrl;
  const result = await db.transaction((tx) =>
    attachJobVideoTx(tx, { vendorId, productId, jobId, outputUrl, now: new Date() }),
  );
  if (!result) throw new AiSourceNotFoundError("Ürün bulunamadı");
  const previous = result.previousVideoUrl;
  // Önceki video başka bir üretimin çıktısıysa silinmez (satıcı geri dönebilir).
  if (previous && previous !== outputUrl && !(await isAiJobOutput(previous))) {
    deleteObject(previous).catch(() => undefined);
  }
  return { productId, videoUrl: outputUrl, videoAiGenerated: true, ...reReviewResponseFields(result.reReviewStatus) };
}
