import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  decideVendorMessage,
  deleteConversation,
  findVendorCustomerRelationship,
  hideConversationForVendor,
  listConversationsForCustomer,
  listConversationsForVendor,
  listThread,
  markThreadRead,
  notifyCustomerOfVendorMessage,
  notifyVendorOfCustomerMessage,
  sendMessage,
} from "./customer-messaging.repository";
import { sendMessageSchema } from "./messaging.schemas";
import { isForeignKeyViolation } from "../../lib/pg-errors";

const vendorIdParamsSchema = z.object({ vendorId: z.coerce.number().int().positive() });
const customerIdParamsSchema = z.object({ customerId: z.coerce.number().int().positive() });

export const SUSPENDED_NEW_THREAD_MESSAGE =
  "Mağazanız askıdayken yeni müşteri konuşması başlatılamaz; mevcut konuşmaları yanıtlayabilirsiniz.";

const customerMessagingRoutes: FastifyPluginAsync = async (app) => {
  // Satıcı tarafı: müşterilerinden gelen mesajlar.
  app.get("/vendor/customer-messages", { preHandler: app.requireVendor }, async (request, reply) => {
    return reply.send(await listConversationsForVendor(request.session.vendorId!));
  });

  app.get("/vendor/customer-messages/:customerId", { preHandler: app.requireVendor }, async (request, reply) => {
    const { customerId } = customerIdParamsSchema.parse(request.params);
    const vendorId = request.session.vendorId!;
    const thread = await listThread(vendorId, customerId, "vendor");
    await markThreadRead(vendorId, customerId, "vendor");
    return reply.send(thread);
  });

  // bkz. satıcı denetimi I6: satıcı yalnız konuşması olan ya da kendisinden
  // ödenmiş sipariş vermiş müşteriye yazabilir; başka her id aynı 404'ü alır
  // (müşterinin varlığı sızdırılmaz). I5: askıdaki satıcı yalnız MEVCUT
  // konuşmayı yanıtlayabilir (allowlist'te, kısıt burada).
  app.post(
    "/vendor/customer-messages/:customerId",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { customerId } = customerIdParamsSchema.parse(request.params);
      const { message } = sendMessageSchema.parse(request.body);
      const vendorId = request.session.vendorId!;
      const decision = decideVendorMessage(
        await findVendorCustomerRelationship(vendorId, customerId),
        request.vendorAccessStatus === "suspended",
      );
      if (decision === "not_found") return reply.status(404).send({ error: { message: "Müşteri bulunamadı" } });
      if (decision === "suspended_new_thread") {
        return reply.status(403).send({ error: { code: "vendor_suspended_readonly", message: SUSPENDED_NEW_THREAD_MESSAGE } });
      }
      let row: Awaited<ReturnType<typeof sendMessage>>;
      try {
        row = await sendMessage(vendorId, customerId, "vendor", message);
      } catch (err) {
        // bkz. mağaza denetimi VB-12: var olmayan müşteri id'si FK (23503) -> 404.
        if (isForeignKeyViolation(err)) return reply.status(404).send({ error: { message: "Müşteri bulunamadı" } });
        throw err;
      }
      // Mesaj yazıldı: bildirim hatası yanıtı bozmaz (yoksa satıcı tekrar gönderirdi).
      await notifyCustomerOfVendorMessage(vendorId, customerId, message).catch((err) => {
        request.log.warn({ err, vendorId, customerId }, "Müşteriye satıcı mesajı bildirimi yazılamadı");
      });
      return reply.status(201).send(row);
    },
  );

  // bkz. satıcı denetimi I6: satıcının silmesi tek taraflıdır - konuşma
  // yalnız satıcı görünümünden gizlenir, müşterinin kopyası silinmez.
  app.delete(
    "/vendor/customer-messages/:customerId",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { customerId } = customerIdParamsSchema.parse(request.params);
      await hideConversationForVendor(request.session.vendorId!, customerId);
      return reply.send({ ok: true });
    },
  );

  // Müşteri tarafı: satıcılarla olan konuşmaları.
  app.get("/my/vendor-messages", { preHandler: app.requireCustomer }, async (request, reply) => {
    return reply.send(await listConversationsForCustomer(request.session.customerId!));
  });

  app.get("/my/vendor-messages/:vendorId", { preHandler: app.requireCustomer }, async (request, reply) => {
    const { vendorId } = vendorIdParamsSchema.parse(request.params);
    const customerId = request.session.customerId!;
    const thread = await listThread(vendorId, customerId, "customer");
    await markThreadRead(vendorId, customerId, "customer");
    return reply.send(thread);
  });

  app.post(
    "/my/vendor-messages/:vendorId",
    { preHandler: [app.requireCustomer, app.csrfProtection] },
    async (request, reply) => {
      const { vendorId } = vendorIdParamsSchema.parse(request.params);
      const { message } = sendMessageSchema.parse(request.body);
      const customerId = request.session.customerId!;
      let row: Awaited<ReturnType<typeof sendMessage>>;
      try {
        row = await sendMessage(vendorId, customerId, "customer", message);
      } catch (err) {
        // bkz. mağaza denetimi VB-12: var olmayan satıcı id'si FK (23503) -> 404.
        if (isForeignKeyViolation(err)) return reply.status(404).send({ error: { message: "Mağaza bulunamadı" } });
        throw err;
      }
      await notifyVendorOfCustomerMessage(vendorId, customerId, message).catch((err) => {
        request.log.warn({ err, vendorId, customerId }, "Satıcıya müşteri mesajı bildirimi yazılamadı");
      });
      return reply.status(201).send(row);
    },
  );

  app.delete(
    "/my/vendor-messages/:vendorId",
    { preHandler: [app.requireCustomer, app.csrfProtection] },
    async (request, reply) => {
      const { vendorId } = vendorIdParamsSchema.parse(request.params);
      await deleteConversation(vendorId, request.session.customerId!);
      return reply.send({ ok: true });
    },
  );
};

export default customerMessagingRoutes;
