import { FastifyPluginAsync } from "fastify";
import {
  AdminItemCancelNotAllowedError,
  AdminOrderItemNotFoundError,
  cancelOrderItemByAdmin,
  findOrderDetail,
  listAllOrders,
} from "./admin-orders.repository";
import { adminCancelOrderItemSchema, adminDeliverOrderItemSchema, orderIdParamsSchema, orderListQuerySchema } from "./admin-orders.schemas";
import { confirmDeliveryByAdmin, DeliveryItemNotFoundError, DeliveryNotAllowedError } from "../vendors/delivery-confirmation";
import { recordAdminAction } from "./admin-audit.repository";
import { createNotification } from "../notifications/notifications.repository";
import { notifyCustomerItemCancelled } from "../orders/cancellation-notifications";
import { releasePttRegistrationIfUnused } from "../shipping/ptt-shipment.service";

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

      const { item, orderNumber, customerId, pttProviderStatus, pttReleaseShipmentId, refundAmount, shippingRefundAmount } = result;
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
        // Müşteri iade bilgisiyle site içi bildirim + e-posta alır.
        notifyCustomerItemCancelled({
          vendorId: item.vendorId,
          customerId,
          orderNumber,
          productNameSnapshot: item.productNameSnapshot,
          quantity: item.quantity,
          total: item.total,
          paidAmount: item.paidAmount,
          refundAmount,
          shippingRefundAmount,
        }, "admin"),
      ]).then((results) => {
        for (const failed of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) {
          request.log.warn({ err: failed.reason, orderItemId: id }, "Admin kalem iptali bildirimi yazılamadı");
        }
      });

      // bkz. satıcı denetimi I3: paketteki son kalem iptal edildiyse PTT ön
      // kaydı (registered, henüz kabul edilmemiş) PTT'den silinir; silinemezse
      // takip turu yeniden dener ve yönetici elle iptal uyarısını görür.
      let released = false;
      if (pttReleaseShipmentId) {
        released = await releasePttRegistrationIfUnused(pttReleaseShipmentId).catch((err) => {
          request.log.warn({ err, shipmentId: pttReleaseShipmentId }, "Admin iptali sonrası PTT ön kaydı silinemedi");
          return false;
        });
      }
      return reply.send({
        item: { id: item.id, vendorStatus: item.vendorStatus, cancelledAt: item.cancelledAt },
        warning: pttProviderStatus && !released ? PTT_MANUAL_CANCEL_WARNING : null,
      });
    },
  );

  // Owner kararı (2026-12-15): teslimi satıcı işaretleyemez; PTT takibi,
  // müşteri onayı ya da otomatik onay işaretler. Bunlar çalışmadığında (ör.
  // PTT teslim kaydı hiç gelmedi ama teslim belgelendi) yöneticinin gerekçeli
  // elle düzeltmesi: aynı hakediş/muhasebe/bildirim yolu, denetim günlüğüne
  // yazılır. delivered_at = işlem anı.
  app.post(
    "/admin/order-items/:id/mark-delivered",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = orderIdParamsSchema.parse(request.params);
      const { reason } = adminDeliverOrderItemSchema.parse(request.body);
      let result: Awaited<ReturnType<typeof confirmDeliveryByAdmin>>;
      try {
        result = await confirmDeliveryByAdmin(id);
      } catch (err) {
        if (err instanceof DeliveryItemNotFoundError) {
          return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
        }
        if (err instanceof DeliveryNotAllowedError) {
          return reply.status(409).send({ error: { message: err.message } });
        }
        throw err;
      }
      try {
        await recordAdminAction(
          request.session.adminId!,
          "order_item_mark_delivered",
          "order_item",
          id,
          `#${result.orderNumber} siparişindeki "${result.productNameSnapshot}" kalemi elle teslim edildi sayıldı. Gerekçe: ${reason}`,
        );
      } catch (err) {
        request.log.error({ err, orderItemId: id }, "Admin teslim düzeltmesi denetim günlüğüne yazılamadı");
      }
      return reply.send({ item: { id: result.item.id, vendorStatus: result.item.vendorStatus, deliveredAt: result.item.deliveredAt } });
    },
  );

  app.get("/admin/orders", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { status, attention } = orderListQuerySchema.parse(request.query);
    return reply.send(await listAllOrders(status, attention));
  });

  app.get("/admin/orders/:id", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { id } = orderIdParamsSchema.parse(request.params);
    const order = await findOrderDetail(id);
    if (!order) return reply.status(404).send({ error: { message: "Sipariş bulunamadı" } });
    return reply.send(order);
  });
};

export default adminOrdersRoutes;
