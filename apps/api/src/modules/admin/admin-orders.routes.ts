import { FastifyPluginAsync } from "fastify";
import {
  AdminItemCancelNotAllowedError,
  AdminOrderItemNotFoundError,
  cancelOrderItemByAdmin,
  findOrderDetail,
  listAllOrders,
} from "./admin-orders.repository";
import { adminCancelOrderItemSchema, orderIdParamsSchema, orderListQuerySchema } from "./admin-orders.schemas";
import { recordAdminAction } from "./admin-audit.repository";
import { createNotification } from "../notifications/notifications.repository";
import { createCustomerNotification } from "../notifications/customer-notifications.repository";

export const PTT_MANUAL_CANCEL_WARNING =
  "Bu kalemin gönderisi için PTT ön kabulü oluşturulmuş. Kalem iptal edildi; PTT ön kabulünü PTT tarafında elle iptal etmeyi unutmayın.";

const adminOrdersRoutes: FastifyPluginAsync = async (app) => {
  // bkz. satıcı denetimi VB-1: satıcı askıya alınmış/kapanmış ya da yanıt
  // vermiyorsa ödenmiş kalemin tek çıkış yolu. Para iadesi otomatik
  // YAPILMAZ; kalem "İadeler" ekranına "item_received" olarak düşer.
  app.post(
    "/admin/order-items/:id/cancel",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const { reason } = adminCancelOrderItemSchema.parse(request.body);
      let result: Awaited<ReturnType<typeof cancelOrderItemByAdmin>>;
      try {
        result = await cancelOrderItemByAdmin(id, reason);
      } catch (err) {
        if (err instanceof AdminOrderItemNotFoundError) {
          return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
        }
        if (err instanceof AdminItemCancelNotAllowedError) {
          return reply.status(409).send({ error: { message: err.message } });
        }
        throw err;
      }

      const { item, orderNumber, customerId, pttProviderStatus } = result;
      // Denetim kaydı bilerek beklenir (bkz. admin-audit.repository.ts); iptal
      // zaten commit edildiği için yazılamazsa yanıt bozulmaz, hata loglanır.
      try {
        await recordAdminAction(
          request.session.adminId!,
          "order_item_cancel",
          "order_item",
          id,
          `#${orderNumber} siparişindeki "${item.productNameSnapshot}" kalemi iptal edildi. Gerekçe: ${reason}${pttProviderStatus ? ` (PTT durumu: ${pttProviderStatus})` : ""}`,
        );
      } catch (err) {
        request.log.error({ err, orderItemId: id }, "Admin kalem iptali denetim günlüğüne yazılamadı");
      }

      // Satıcı ürünü kargolamasın; müşteri iptali öğrensin (ateşle-unut).
      void Promise.allSettled([
        createNotification(
          item.vendorId,
          "order_item_cancelled",
          "Sipariş Kalemi İptal Edildi",
          `#${orderNumber} siparişindeki "${item.productNameSnapshot}" kalemi yönetici tarafından iptal edildi. Lütfen bu ürünü kargolamayın.`,
          "/satici/panel/siparisler",
        ),
        customerId
          ? createCustomerNotification(
              customerId,
              "order_item_cancelled",
              "Sipariş Kaleminiz İptal Edildi",
              `#${orderNumber} numaralı siparişinizdeki "${item.productNameSnapshot}" iptal edildi. Ödemenizin iadesi başlatılacaktır.`,
              `/hesabim/siparisler/${orderNumber}`,
            )
          : Promise.resolve(),
      ]).then((results) => {
        for (const failed of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) {
          request.log.warn({ err: failed.reason, orderItemId: id }, "Admin kalem iptali bildirimi yazılamadı");
        }
      });

      return reply.send({
        item: { id: item.id, vendorStatus: item.vendorStatus, cancelledAt: item.cancelledAt },
        warning: pttProviderStatus ? PTT_MANUAL_CANCEL_WARNING : null,
      });
    },
  );

  app.get("/admin/orders", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { status } = orderListQuerySchema.parse(request.query);
    return reply.send(await listAllOrders(status));
  });

  app.get("/admin/orders/:id", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { id } = orderIdParamsSchema.parse(request.params);
    const order = await findOrderDetail(id);
    if (!order) return reply.status(404).send({ error: { message: "Sipariş bulunamadı" } });
    return reply.send(order);
  });
};

export default adminOrdersRoutes;
