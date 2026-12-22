import { FastifyPluginAsync } from "fastify";
import {
  countVendorOrders,
  findVendorOrderItemDto,
  getInvoiceRecipient,
  decideVendorRefund,
  InvalidRefundStateError,
  listVendorOrderItems,
  listVendorRefunds,
  markRefundReceivedByVendor,
  RefundNotFoundError,
  TrackingCorrectionNotAllowedError,
} from "./vendor-orders.repository";
import {
  correctTrackingSchema,
  orderItemIdParamsSchema,
  orderListQuerySchema,
  refundIdParamsSchema,
  updateOrderItemStatusSchema,
  vendorRefundDecisionSchema,
} from "./vendor-orders.schemas";
import {
  correctOrderItemTracking,
  InvalidStatusTransitionError,
  MissingTrackingInfoError,
  OrderItemNotFoundError,
  PttReleaseConfirmationRequiredError,
  TrackingCorrectionItemNotFoundError,
  transitionOrderItemStatus,
} from "./vendor-orders.service";
import { SUSPENDED_CANCEL_MESSAGE } from "./vendor-orders.list";
import { notifyCustomerRefundDecision } from "../orders/refund-notifications";
import { releasePttRegistrationIfUnused } from "../shipping/ptt-shipment.service";

const vendorOrdersRoutes: FastifyPluginAsync = async (app) => {
  app.get("/vendor/orders/:id/billing", { preHandler:app.requireVendor }, async(request,reply)=>{
    const {id}=orderItemIdParamsSchema.parse(request.params);
    const recipient=await getInvoiceRecipient(request.session.vendorId!,id);
    if(!recipient)return reply.status(404).send({error:{message:"Fatura adresi bulunamadı"}});
    return reply.header("Cache-Control","private, no-store").send(recipient);
  });

  // bkz. satıcı denetimi (2026-12-22): sunucu tarafı filtre/arama/sayfalama;
  // her satır kendi iade talebini (refund) ve gönderi kalemlerini taşır.
  app.get("/vendor/orders", { preHandler: app.requireVendor }, async (request, reply) => {
    const query = orderListQuerySchema.parse(request.query ?? {});
    return reply.send(await listVendorOrderItems(request.session.vendorId!, query, {
      suspended: request.vendorAccessStatus === "suspended",
    }));
  });

  // Filtre/özet sayıları (satır işlemlerinden sonra listeyi baştan yüklemeden).
  app.get("/vendor/orders/summary", { preHandler: app.requireVendor }, async (request, reply) => {
    return reply.send(await countVendorOrders(request.session.vendorId!));
  });

  // Tek satır: işlemden sonra satır yerinde güncellenir.
  app.get("/vendor/orders/:id", { preHandler: app.requireVendor }, async (request, reply) => {
    const { id } = orderItemIdParamsSchema.parse(request.params);
    const item = await findVendorOrderItemDto(request.session.vendorId!, id, {
      suspended: request.vendorAccessStatus === "suspended",
    });
    if (!item) return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
    return reply.send(item);
  });

  app.get("/vendor/refunds", { preHandler: app.requireVendor }, async (request, reply) => {
    return reply.send(await listVendorRefunds(request.session.vendorId!));
  });

  // bkz. kullanıcı isteği: "iadeyi onaylarsa satıcı ürün satıcının eline
  // geçtiğinde satıcı panelden ürününü aldığını belirtiyor" - onay/red
  // kararı burada; satıcı yanıt vermezse yönetici satıcı adına karar
  // verebilir (bkz. admin-refunds.routes.ts /decide), parasal iade adminde.
  app.patch(
    "/vendor/refunds/:id",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id } = refundIdParamsSchema.parse(request.params);
      const { action, vendorNote } = vendorRefundDecisionSchema.parse(request.body);
      const decision = action === "approve" ? "approved" : "rejected";
      let row: Awaited<ReturnType<typeof decideVendorRefund>>;
      try {
        row = await decideVendorRefund(request.session.vendorId!, id, decision, vendorNote);
      } catch (err) {
        if (err instanceof RefundNotFoundError) {
          return reply.status(404).send({ error: { message: "İade talebi bulunamadı" } });
        }
        if (err instanceof InvalidRefundStateError) {
          return reply.status(409).send({ error: { message: "Bu talep için zaten karar verilmiş" } });
        }
        throw err;
      }
      // Karar commit edildi: müşteri bildirimi hatası 500'e dönüp satıcıyı
      // tekrar denemeye (409 "zaten karar verilmiş") itmez.
      try {
        await notifyCustomerRefundDecision({ customerId: row.customerId, decision, decidedBy: "vendor", note: vendorNote });
      } catch (err) {
        request.log.warn({ err, refundId: id }, "İade kararı müşteriye bildirilemedi");
      }
      return reply.send(row);
    },
  );

  app.post(
    "/vendor/refunds/:id/received",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id } = refundIdParamsSchema.parse(request.params);
      try {
        const row = await markRefundReceivedByVendor(request.session.vendorId!, id);
        return reply.send(row);
      } catch (err) {
        if (err instanceof RefundNotFoundError) {
          return reply.status(404).send({ error: { message: "İade talebi bulunamadı" } });
        }
        if (err instanceof InvalidRefundStateError) {
          return reply
            .status(409)
            .send({ error: { message: "Ürün ancak onaylanmış bir iade talebinde teslim alındı olarak işaretlenebilir" } });
        }
        throw err;
      }
    },
  );

  app.patch("/vendor/orders/:id", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = orderItemIdParamsSchema.parse(request.params);
    const { status, trackingCarrier, trackingNumber, confirmPttRelease } = updateOrderItemStatusSchema.parse(request.body);
    // bkz. mağaza denetimi VU-16: askıdaki satıcı ödenmiş siparişi kargolayabilir
    // ama iptal edemez (iptal/iade admin üzerinden yürür).
    if (request.vendorAccessStatus === "suspended" && status === "cancelled") {
      return reply.status(403).send({ error: { code: "vendor_suspended_readonly", message: SUSPENDED_CANCEL_MESSAGE } });
    }
    let updated: Awaited<ReturnType<typeof transitionOrderItemStatus>>;
    try {
      const tracking = trackingCarrier && trackingNumber ? { carrier: trackingCarrier, number: trackingNumber } : undefined;
      updated = await transitionOrderItemStatus(request.session.vendorId!, id, status, tracking, { confirmPttRelease, log: request.log });
    } catch (err) {
      if (err instanceof OrderItemNotFoundError) {
        return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
      }
      if (err instanceof PttReleaseConfirmationRequiredError) {
        return reply.status(409).send({ error: { code: "ptt_release_confirmation_required", message: err.message } });
      }
      if (err instanceof InvalidStatusTransitionError) {
        return reply.status(409).send({ error: { message: err.message } });
      }
      if (err instanceof MissingTrackingInfoError) {
        return reply.status(400).send({ error: { message: "Kargo firması ve takip numarası gerekli" } });
      }
      throw err;
    }
    // bkz. satıcı denetimi I3: iptal/başka kargo PTT ön kaydını boşa çıkardıysa
    // PTT'den sil (en iyi çaba; başarısızsa takip turu yeniden dener).
    if (updated.pttReleaseShipmentId) {
      const shipmentId = updated.pttReleaseShipmentId;
      void releasePttRegistrationIfUnused(shipmentId).catch((err) =>
        request.log.warn({ err, shipmentId }, "Boşa çıkan PTT ön kaydı silinemedi; takip turu yeniden deneyecek"),
      );
    }
    return reply.send(updated);
  });

  // bkz. satıcı denetimi I1: yanlış girilen takip bilgisinin düzeltilmesi
  // (yalnız kargodaki, PTT ile takip edilmeyen kalem; müşteri bilgilendirilir).
  app.patch("/vendor/orders/:id/tracking", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = orderItemIdParamsSchema.parse(request.params);
    const { trackingCarrier, trackingNumber } = correctTrackingSchema.parse(request.body);
    try {
      const item = await correctOrderItemTracking(request.session.vendorId!, id, { carrier: trackingCarrier, number: trackingNumber }, { log: request.log });
      return reply.send(item);
    } catch (err) {
      if (err instanceof TrackingCorrectionItemNotFoundError) {
        return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
      }
      if (err instanceof TrackingCorrectionNotAllowedError || err instanceof InvalidStatusTransitionError) {
        return reply.status(409).send({ error: { message: err.message } });
      }
      throw err;
    }
  });
};

export default vendorOrdersRoutes;
