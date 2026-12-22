import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { AI_GENERATION_JOB_STATUSES } from "../../db/schema/ai";
import { listJobsForAdmin, listVendorJobs, summarizeChargesByVendor } from "./ai-media.repository";
import { istanbulMonthStart } from "./ai-pricing";
import {
  AiAcknowledgementRequiredError,
  AiDisabledError,
  AiJobNotReadyError,
  AiMonthlyCapError,
  AiPlatformCapacityError,
  AiPricingUnavailableError,
  AiPromptRejectedError,
  AiProviderError,
  AiRateLimitedError,
  AiSourceNotFoundError,
  AiTooManyActiveJobsError,
  AiVendorNotActiveError,
  attachJobVideo,
  getVendorAiOverview,
  startProductVideoJob,
} from "./ai-media.service";
import { AI_PROMPT_MAX_LENGTH } from "./prompt-filter";
import { syncProductToIndexInBackground } from "../catalog/search-index.service";

const idParams = z.object({ id: z.coerce.number().int().positive() });
const startBody = z
  .object({
    imageId: z.number().int().positive(),
    prompt: z.string().max(AI_PROMPT_MAX_LENGTH * 2).optional(),
    // "Videonun yapay zekâ ile üretildiği belirtilecek; ürünü olduğundan
    // farklı göstermeyecek" onayı (yanıltıcı sunum kuralı).
    acknowledged: z.literal(true, { message: "Onay kutusunu işaretleyin" }),
  })
  .strict();
const adminJobsQuery = z.object({
  vendorId: z.coerce.number().int().positive().optional(),
  status: z.enum(AI_GENERATION_JOB_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
const adminSummaryQuery = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() });

function sendAiError(reply: FastifyReply, err: unknown) {
  const send = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
    reply.status(status).send({ error: { code, message, ...extra } });
  if (err instanceof AiDisabledError) return send(503, "ai_disabled", err.message);
  if (err instanceof AiPromptRejectedError) return send(400, "ai_prompt_rejected", err.message);
  if (err instanceof AiAcknowledgementRequiredError) return send(400, "ai_ack_required", err.message);
  if (err instanceof AiSourceNotFoundError) return send(404, "ai_not_found", err.message);
  if (err instanceof AiVendorNotActiveError) return send(403, "vendor_not_active", err.message);
  if (err instanceof AiRateLimitedError) return send(429, "ai_rate_limited", err.message);
  if (err instanceof AiTooManyActiveJobsError) return send(429, "ai_too_many_active", err.message);
  if (err instanceof AiPlatformCapacityError) return send(503, "ai_capacity", err.message);
  if (err instanceof AiMonthlyCapError) {
    return send(402, "ai_monthly_cap", `Aylık yapay zekâ harcama sınırınız aşılıyor (kalan ${err.remainingTry} TL)`, { remainingTry: err.remainingTry });
  }
  if (err instanceof AiPricingUnavailableError) return send(503, "ai_pricing_unavailable", err.message);
  if (err instanceof AiProviderError) return send(502, "ai_provider_error", err.message);
  if (err instanceof AiJobNotReadyError) return send(409, "ai_not_ready", err.message);
  throw err;
}

const aiMediaRoutes: FastifyPluginAsync = async (app) => {
  const deps = () => ({ redis: app.redis, log: app.log });

  app.get("/vendor/ai/video", { preHandler: app.requireVendor }, async (request, reply) => {
    return reply.send(await getVendorAiOverview(deps(), request.session.vendorId!));
  });

  app.get("/vendor/products/:id/ai-videos", { preHandler: app.requireVendor }, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    return reply.send({ items: await listVendorJobs(request.session.vendorId!, id) });
  });

  app.post("/vendor/products/:id/ai-video", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const body = startBody.parse(request.body);
    try {
      const job = await startProductVideoJob(deps(), {
        vendorId: request.session.vendorId!,
        productId: id,
        imageId: body.imageId,
        prompt: body.prompt,
        acknowledged: body.acknowledged,
      });
      return reply.status(202).send({
        id: job.id,
        status: job.status,
        estimatedChargeTry: job.estimatedChargeTry,
        message: `Üretim başladı. Başarılı olursa ${job.estimatedChargeTry} TL ödemenizden düşülecek; başarısız üretim ücretsizdir.`,
      });
    } catch (err) {
      return sendAiError(reply, err);
    }
  });

  app.post("/vendor/ai/jobs/:id/attach", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    try {
      const attached = await attachJobVideo(request.session.vendorId!, id);
      // Yeniden incelemeye düşen ürün aramadan da gizlensin.
      if (attached.reReviewRequired) syncProductToIndexInBackground(attached.productId, "yapay zekâ videosu");
      return reply.send(attached);
    } catch (err) {
      return sendAiError(reply, err);
    }
  });

  app.get("/admin/ai/jobs", { preHandler: app.requireAdmin }, async (request, reply) => {
    const filter = adminJobsQuery.parse(request.query);
    return reply.send({ items: await listJobsForAdmin(filter) });
  });

  // Satıcı bazında fal maliyeti (TL) / satıcıdan alınan tutar / marj.
  app.get("/admin/ai/summary", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { month } = adminSummaryQuery.parse(request.query);
    const since = month ? new Date(`${month}-01T00:00:00+03:00`) : istanbulMonthStart(new Date());
    // Bir sonraki ayın başı (İstanbul): ayın 1i + 32 gün sonrası ayın başına yuvarlanır.
    const until = istanbulMonthStart(new Date(since.getTime() + 32 * 24 * 60 * 60 * 1000));
    const rows = await summarizeChargesByVendor(since, until);
    return reply.send({ since: since.toISOString(), until: until.toISOString(), items: rows });
  });
};

export default aiMediaRoutes;
