import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { env } from "../../config/env";
import { ACCOUNTING_EVENT_TYPES, ACCOUNTING_OUTBOX_STATUSES } from "../../db/schema/accounting";
import { recordAdminAction } from "../admin/admin-audit.repository";
import {
  acknowledgeAccountingEvent,
  countAccountingOutboxByStatus,
  listAccountingOutbox,
  listOrphanedPayments,
  resolveAccountingEvent,
} from "./accounting-outbox.repository";

const outboxListQuerySchema = z.object({
  status: z.enum(ACCOUNTING_OUTBOX_STATUSES).optional(),
  eventType: z.enum(ACCOUNTING_EVENT_TYPES).optional(),
});
const eventIdParamsSchema = z.object({ id: z.coerce.number().int().positive() });
const acknowledgeBodySchema = z.object({ note: z.string().trim().min(3).max(1000) });
const resolveBodySchema = z.object({ action: z.enum(["retry", "skip"]), note: z.string().trim().min(3).max(1000) });

// bkz. muhasebe denetim raporu §8.7: sağlayıcı seçilene kadar minimal admin
// görünürlüğü - outbox'ta biriken olaylar ve özellikle geç gelen (sipariş
// failed iken çekilmiş) ödemeler. Bu uçlar ASLA para hareketi tetiklemez ve
// sağlayıcıya istek atmaz; inceleme notu yalnız iz bırakır.
const adminAccountingRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/accounting/outbox", { preHandler: app.requireAdmin }, async (request, reply) => {
    const filter = outboxListQuerySchema.parse(request.query);
    const [items, counts] = await Promise.all([listAccountingOutbox(filter), countAccountingOutboxByStatus()]);
    return reply.send({
      items,
      counts,
      worker: { enabled: env.ACCOUNTING_ENABLED, provider: env.ACCOUNTING_PROVIDER ?? null, dryRun: env.ACCOUNTING_DRY_RUN },
    });
  });

  app.get("/admin/accounting/orphaned-payments", { preHandler: app.requireAdmin }, async (_request, reply) => {
    return reply.send({ items: await listOrphanedPayments() });
  });

  app.post("/admin/accounting/outbox/:id/acknowledge", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = eventIdParamsSchema.parse(request.params);
    const { note } = acknowledgeBodySchema.parse(request.body);
    const row = await acknowledgeAccountingEvent(id, request.session.adminId!, note);
    if (!row) {
      return reply.status(409).send({ error: { message: "Bu kayıt incelenecek durumda değil ya da zaten incelendi" } });
    }
    await recordAdminAction(request.session.adminId!, "acknowledge", "accounting_event", id, `#${id} numaralı muhasebe olayı (${row.eventType}) incelendi: ${note.slice(0, 200)}`);
    return reply.send(row);
  });

  // Takılan olayı çözer: "retry" yeniden kuyruğa alır, "skip" elle
  // halledildi olarak kapatır (bkz. resolveAccountingEvent). Para hareketi
  // tetiklemez; sağlayıcıya yalnız worker'ın normal akışı gider.
  app.post("/admin/accounting/outbox/:id/resolve", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = eventIdParamsSchema.parse(request.params);
    const { action, note } = resolveBodySchema.parse(request.body);
    const row = await resolveAccountingEvent(id, request.session.adminId!, action, note);
    if (!row) {
      return reply.status(409).send({ error: { message: "Bu kayıt çözülecek durumda değil (yalnız inceleme bekleyen, başarısız ya da sonucu belirsiz olaylar)" } });
    }
    await recordAdminAction(
      request.session.adminId!,
      action === "retry" ? "retry" : "resolve",
      "accounting_event",
      id,
      `#${id} numaralı muhasebe olayı (${row.eventType}) ${action === "retry" ? "yeniden kuyruğa alındı" : "elle halledildi olarak kapatıldı"}: ${note.slice(0, 200)}`,
    );
    return reply.send(row);
  });
};

export default adminAccountingRoutes;
