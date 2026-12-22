import { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { orders } from "../../db/schema/index";
import { verifyOrderAccessToken } from "./order-access-token";
import {
  cancelOrderItemByCustomer,
  CustomerCancelItemNotFoundError,
  CustomerCancelNotAllowedError,
} from "./customer-cancel.repository";
import { notifyCustomerItemCancelled, notifyVendorItemCancelledByCustomer } from "./cancellation-notifications";
import { confirmDeliveryByCustomer, DeliveryItemNotFoundError, DeliveryNotAllowedError } from "../vendors/delivery-confirmation";
import { listCustomerActiveCoupons } from "./reward-coupon";
import { findBuyerContractCopy } from "./contract-copy";
import { InvalidImageError, saveImage } from "../../lib/image-upload";
import { deleteObject } from "../../lib/storage";
import {
  addRefundPhoto,
  assertRefundPhotoAllowed,
  createCustomerRefundRequest,
  DuplicateRefundRequestError,
  InvalidRefundStateError,
  ItemNotDeliveredError,
  listCustomerRefunds,
  MAX_REFUND_PHOTOS,
  OrderItemNotFoundError,
  RefundNotFoundError,
  RefundPhotoLimitError,
  submitReturnTracking,
  WithdrawalNotAllowedError,
} from "./customer-refunds.repository";
import { WITHDRAWAL_REASON_MESSAGE } from "./withdrawal-policy";
import { notifyVendorRefundRequested, notifyVendorReturnShipped } from "./refund-notifications";
import { createRefundRequestSchema, orderItemIdParamsSchema, refundIdParamsSchema, submitTrackingSchema } from "./customer-refunds.schemas";

// bkz. kullanıcı isteği: "iade süreçlerinde ürün iade edildiğinde satıcıya
// müşteri sebepleri yazıyor fotoğrafları vs atıyor bu da yine müşteri
// panelinden olacak" - müşteri talebi açar+fotoğraf ekler, satıcı panelinde
// onaylanır/reddedilir (bkz. vendor-orders.routes.ts), onaylanınca müşteri
// kargo takip kodunu buradan girer.
const customerCancelParamsSchema = z.object({
  orderNumber: z.string().trim().min(1).max(64),
  orderItemId: z.coerce.number().int().positive(),
});
const customerCancelBodySchema = z.object({ access: z.string().trim().max(128).optional() }).strict();

const customerRefundsRoutes: FastifyPluginAsync = async (app) => {
  // bkz. satın alma denetimi PF-9: kargoya verilmeden önce müşteri iptali.
  // Yetki: oturumdaki müşterinin kendi siparişi ya da (misafir) ödeme
  // dönüşünde verilen imzalı sipariş erişim anahtarı. Yalnız e-posta ile
  // sipariş sorgulamak iptal yetkisi VERMEZ.
  app.post(
    "/orders/:orderNumber/items/:orderItemId/cancel",
    { preHandler: [app.csrfProtection] },
    async (request, reply) => {
      const { orderNumber, orderItemId } = customerCancelParamsSchema.parse(request.params);
      const { access } = customerCancelBodySchema.parse(request.body ?? {});
      const [order] = await db
        .select({ customerId: orders.customerId })
        .from(orders)
        .where(eq(orders.orderNumber, orderNumber))
        .limit(1);
      const sessionOwns = Boolean(order && request.session.customerId && order.customerId === request.session.customerId);
      if (!order || (!sessionOwns && !verifyOrderAccessToken(orderNumber, access))) {
        return reply.status(404).send({ error: { message: "Sipariş bulunamadı" } });
      }
      let result: Awaited<ReturnType<typeof cancelOrderItemByCustomer>>;
      try {
        result = await cancelOrderItemByCustomer(orderNumber, orderItemId);
      } catch (err) {
        if (err instanceof CustomerCancelItemNotFoundError) {
          return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
        }
        if (err instanceof CustomerCancelNotAllowedError) {
          return reply.status(409).send({ error: { message: err.message } });
        }
        throw err;
      }
      const info = {
        vendorId: result.item.vendorId,
        customerId: result.customerId,
        orderNumber: result.orderNumber,
        productNameSnapshot: result.item.productNameSnapshot,
        quantity: result.item.quantity,
        total: result.item.total,
        paidAmount: result.item.paidAmount,
        refundAmount: result.refundAmount,
        shippingRefundAmount: result.shippingRefundAmount,
      };
      void Promise.allSettled([notifyCustomerItemCancelled(info, "customer"), notifyVendorItemCancelledByCustomer(info)]).then((results) => {
        for (const failed of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) {
          request.log.warn({ err: failed.reason, orderItemId }, "Müşteri iptali bildirimi gönderilemedi");
        }
      });
      return reply.send({ item: { id: result.item.id, vendorStatus: result.item.vendorStatus, cancelledAt: result.item.cancelledAt } });
    },
  );

  // Owner kararı (2026-12-15): PTT dışı kargoda teslimi müşteri onaylar
  // ("Teslim aldım"); onay vermezse kalem kargoya verilişten N gün sonra
  // otomatik teslim sayılır. Yetki iptalle aynıdır: oturumdaki sipariş sahibi
  // ya da imzalı sipariş erişim anahtarı; e-postayla sorgulamak yetki VERMEZ.
  // Yetkisiz/var olmayan sipariş ya da başka siparişin kalemi aynı 404'ü alır.
  app.post(
    "/orders/:orderNumber/items/:orderItemId/confirm-delivery",
    { preHandler: [app.csrfProtection] },
    async (request, reply) => {
      const { orderNumber, orderItemId } = customerCancelParamsSchema.parse(request.params);
      const { access } = customerCancelBodySchema.parse(request.body ?? {});
      const [order] = await db
        .select({ customerId: orders.customerId })
        .from(orders)
        .where(eq(orders.orderNumber, orderNumber))
        .limit(1);
      const sessionOwns = Boolean(order && request.session.customerId && order.customerId === request.session.customerId);
      if (!order || (!sessionOwns && !verifyOrderAccessToken(orderNumber, access))) {
        return reply.status(404).send({ error: { message: "Sipariş bulunamadı" } });
      }
      try {
        const item = await confirmDeliveryByCustomer(orderNumber, orderItemId);
        return reply.send({ item: { id: item.id, vendorStatus: item.vendorStatus, deliveredAt: item.deliveredAt } });
      } catch (err) {
        if (err instanceof DeliveryItemNotFoundError) {
          return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
        }
        if (err instanceof DeliveryNotAllowedError) {
          return reply.status(409).send({ error: { message: err.message } });
        }
        throw err;
      }
    },
  );

  // bkz. satın alma denetimi PF-8: "Sözleşmeyi görüntüle" - siparişte saklanan
  // alıcı kopyası (bireysel satıcı kimliği maskeli). Yetki: oturumdaki sipariş
  // sahibi ya da imzalı sipariş erişim anahtarı; yetkisiz/var olmayan aynı 404.
  app.get("/orders/:orderNumber/contract", async (request, reply) => {
    const { orderNumber } = z.object({ orderNumber: z.string().trim().min(1).max(64) }).parse(request.params);
    const { access } = z.object({ access: z.string().trim().max(128).optional() }).parse(request.query ?? {});
    const copy = await findBuyerContractCopy(orderNumber);
    const sessionOwns = Boolean(copy && request.session.customerId && copy.customerId === request.session.customerId);
    if (!copy || !copy.html || (!sessionOwns && !verifyOrderAccessToken(orderNumber, access))) {
      return reply.status(404).send({ error: { message: "Sözleşme bulunamadı" } });
    }
    reply.header("Cache-Control", "private, no-store");
    return reply.send({ orderNumber, html: copy.html });
  });

  // Hesabım > Kuponlarım: müşteriye özel, kullanılabilir kuponlar (ödül kuponları).
  app.get("/coupons/mine", { preHandler: app.requireCustomer }, async (request, reply) => {
    return reply.send(await listCustomerActiveCoupons(request.session.customerId!));
  });

  app.get("/refunds", { preHandler: app.requireCustomer }, async (request, reply) => {
    return reply.send(await listCustomerRefunds(request.session.customerId!));
  });

  app.post(
    "/orders/items/:orderItemId/refund-request",
    { preHandler: [app.requireCustomer, app.csrfProtection] },
    async (request, reply) => {
      const { orderItemId } = orderItemIdParamsSchema.parse(request.params);
      const { reason } = createRefundRequestSchema.parse(request.body);
      try {
        const refund = await createCustomerRefundRequest(request.session.customerId!, orderItemId, reason);
        // bkz. satıcı denetimi C1: satıcı talebi panel bildirimiyle öğrenir
        // (commit sonrası, en iyi çaba; hata talebi geri almaz).
        void notifyVendorRefundRequested(refund.id).catch((err) =>
          request.log.warn({ err, refundId: refund.id }, "İade talebi satıcıya bildirilemedi"),
        );
        return reply.status(201).send(refund);
      } catch (err) {
        if (err instanceof OrderItemNotFoundError) {
          return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
        }
        if (err instanceof ItemNotDeliveredError) {
          return reply.status(409).send({ error: { message: "İade talebi yalnızca teslim edilmiş ürünler için açılabilir" } });
        }
        if (err instanceof DuplicateRefundRequestError) {
          return reply.status(409).send({ error: { message: "Bu ürün için zaten bir iade talebiniz var" } });
        }
        if (err instanceof WithdrawalNotAllowedError) {
          return reply.status(409).send({ error: { code: `withdrawal_${err.reason}`, message: WITHDRAWAL_REASON_MESSAGE[err.reason] } });
        }
        throw err;
      }
    },
  );

  app.post(
    "/refunds/:id/photos",
    { preHandler: [app.requireCustomer, app.csrfProtection] },
    async (request, reply) => {
      const { id } = refundIdParamsSchema.parse(request.params);
      let image: string | null = null;
      try {
        // bkz. satın alma denetimi PF-15: dosya okunup kaydedilmeden ÖNCE
        // sahiplik/durum/sayı denetimi.
        await assertRefundPhotoAllowed(request.session.customerId!, id);
        const file = await request.file();
        if (!file) return reply.status(400).send({ error: { message: "Görsel dosyası gerekli" } });
        const buffer = await file.toBuffer();
        image = await saveImage("refunds", buffer, file.mimetype);
        const refund = await addRefundPhoto(request.session.customerId!, id, image);
        if (!refund) {
          // Eşzamanlı istek sınırı/durumu değiştirdi: yazılan dosya artık sahipsiz.
          await deleteObject(image).catch(() => {});
          return reply.status(409).send({ error: { message: `Bu talebe en fazla ${MAX_REFUND_PHOTOS} fotoğraf eklenebilir` } });
        }
        return reply.status(201).send(refund);
      } catch (err) {
        if (image) await deleteObject(image).catch(() => {});
        if (err instanceof InvalidImageError) {
          return reply.status(400).send({ error: { message: err.message } });
        }
        if (err instanceof RefundNotFoundError) {
          return reply.status(404).send({ error: { message: "İade talebi bulunamadı" } });
        }
        if (err instanceof InvalidRefundStateError) {
          return reply.status(409).send({ error: { message: "Bu talebe artık fotoğraf eklenemez" } });
        }
        if (err instanceof RefundPhotoLimitError) {
          return reply.status(409).send({ error: { message: `Bu talebe en fazla ${MAX_REFUND_PHOTOS} fotoğraf eklenebilir` } });
        }
        throw err;
      }
    },
  );

  app.post(
    "/refunds/:id/return-tracking",
    { preHandler: [app.requireCustomer, app.csrfProtection] },
    async (request, reply) => {
      const { id } = refundIdParamsSchema.parse(request.params);
      const { carrier, trackingNumber } = submitTrackingSchema.parse(request.body);
      try {
        const refund = await submitReturnTracking(request.session.customerId!, id, carrier, trackingNumber);
        if (!refund) return reply.status(404).send({ error: { message: "İade talebi bulunamadı" } });
        void notifyVendorReturnShipped(refund.id).catch((err) =>
          request.log.warn({ err, refundId: refund.id }, "İade kargosu satıcıya bildirilemedi"),
        );
        return reply.send(refund);
      } catch (err) {
        if (err instanceof RefundNotFoundError) {
          return reply.status(404).send({ error: { message: "İade talebi bulunamadı" } });
        }
        if (err instanceof InvalidRefundStateError) {
          return reply
            .status(409)
            .send({ error: { message: "Kargo takip kodu yalnızca satıcı onayladıktan sonra girilebilir" } });
        }
        throw err;
      }
    },
  );
};

export default customerRefundsRoutes;
