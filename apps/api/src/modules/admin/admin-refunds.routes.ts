import { FastifyPluginAsync } from "fastify";
import { recordAdminAction } from "./admin-audit.repository";
import { confirmRefundReleaseAfterProviderCheck, countRefundsByStatus, decideRefundOnVendorBehalf, listRefunds, RefundDecisionNotAllowedError, resetRefundReleaseClaim, InvalidRefundAmountError, MissingPaymentInfoError, RefundNotFoundError, InvalidRefundStateError } from "./admin-refunds.repository";
import { RefundApiError, releaseRefund, releaseShippingRefund } from "./admin-refunds.service";
import { adminRefundDecisionSchema, refundIdParamsSchema, refundListQuerySchema, refundReconcileSchema, shippingRefundListQuerySchema } from "./admin-refunds.schemas";
import { notifyCustomerRefundDecision, notifyVendorAdminRefundDecision } from "../orders/refund-notifications";
import {
  confirmShippingRefundAfterProviderCheck,
  InvalidShippingRefundStateError,
  listShippingRefunds,
  MissingShippingPaymentInfoError,
  resetShippingRefundClaim,
  ShippingRefundNotFoundError,
} from "../orders/shipping-refunds.repository";

// bkz. kullanıcı isteği: "ürün satıcıya teslim edildiğinden emin
// olduğumuzda müşteriye parasını iade edeceğiz" - admin'in iade akışındaki
// tek yetkisi burası: satıcı "ürünü teslim aldım" dedikten (status
// item_received) sonra gerçek parasal iadeyi (iyzico) tetiklemek. Onay/red
// kararı artık satıcıya ait (bkz. vendor-orders.routes.ts).
const adminRefundsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/refunds", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { status } = refundListQuerySchema.parse(request.query);
    const [items, counts] = await Promise.all([listRefunds(status), countRefundsByStatus()]);
    return reply.send({ items, counts });
  });

  // bkz. satıcı denetimi C1: satıcı askıda ya da yanıt vermiyorsa yönetici,
  // karar bekleyen müşteri iade talebini satıcı adına gerekçeyle onaylar/
  // reddeder. Denetim günlüğüne yazılır; müşteri ve satıcı bilgilendirilir.
  app.post("/admin/refunds/:id/decide", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = refundIdParamsSchema.parse(request.params);
    const { action, reason } = adminRefundDecisionSchema.parse(request.body);
    const decision = action === "approve" ? "approved" : "rejected";
    let row: Awaited<ReturnType<typeof decideRefundOnVendorBehalf>>;
    try {
      row = await decideRefundOnVendorBehalf(id, decision, reason);
    } catch (err) {
      if (err instanceof RefundNotFoundError) {
        return reply.status(404).send({ error: { message: "İade talebi bulunamadı" } });
      }
      if (err instanceof RefundDecisionNotAllowedError) {
        return reply.status(409).send({ error: { message: err.message } });
      }
      throw err;
    }
    try {
      await recordAdminAction(
        request.session.adminId!,
        decision === "approved" ? "refund_approve_on_behalf" : "refund_reject_on_behalf",
        "refund",
        id,
        `#${id} numaralı iade talebi satıcı adına ${decision === "approved" ? "onaylandı" : "reddedildi"}. Gerekçe: ${reason}`,
      );
    } catch (err) {
      request.log.error({ err, refundId: id }, "Satıcı adına iade kararı denetim günlüğüne yazılamadı");
    }
    void Promise.allSettled([
      notifyCustomerRefundDecision({ customerId: row.customerId, decision, decidedBy: "admin", note: reason }),
      notifyVendorAdminRefundDecision(id, decision, reason),
    ]).then((results) => {
      for (const failed of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) {
        request.log.warn({ err: failed.reason, refundId: id }, "Satıcı adına iade kararı bildirilemedi");
      }
    });
    return reply.send(row);
  });

  app.post("/admin/refunds/:id/release", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = refundIdParamsSchema.parse(request.params);
    try {
      const row = await releaseRefund(id, request.ip);
      recordAdminAction(request.session.adminId!, "release", "refund", id, `#${id} numaralı iade için para iadesi tetiklendi`).catch(() => {});
      return reply.send(row);
    } catch (err) {
      if (err instanceof RefundNotFoundError) {
        return reply.status(404).send({ error: { message: "İade talebi bulunamadı" } });
      }
      if (err instanceof InvalidRefundStateError) {
        return reply
          .status(409)
          .send({ error: { message: "Para iadesi ancak satıcı ürünü teslim aldığını onayladıktan sonra yapılabilir" } });
      }
      if (err instanceof MissingPaymentInfoError) {
        return reply.status(409).send({ error: { message: "Bu sipariş için ödeme işlem kimliği bulunamadı" } });
      }
      if (err instanceof InvalidRefundAmountError) {
        return reply.status(409).send({ error: { message: "Bu kalem için iade edilebilir bir tutar bulunamadı; iyzico panelinden kontrol edin" } });
      }
      if (err instanceof RefundApiError) {
        return reply.status(502).send({ error: { message: err.message } });
      }
      throw err;
    }
  });

  // Sepet v2 kargo ücreti iadeleri (bkz. orders/shipping-refunds.repository.ts):
  // satıcının son kalemi iptal/iade olunca açılır, normalde kalem iadesiyle
  // birlikte yapılır; kalmışsa (hata/belirsiz sonuç) buradan tetiklenir.
  app.get("/admin/shipping-refunds", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { status } = shippingRefundListQuerySchema.parse(request.query);
    return reply.send({ items: await listShippingRefunds(status) });
  });

  app.post("/admin/shipping-refunds/:id/release", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = refundIdParamsSchema.parse(request.params);
    try {
      const { charge, refundedAmount } = await releaseShippingRefund(id, request.ip);
      recordAdminAction(request.session.adminId!, "release", "shipping_refund", id, `#${id} numaralı kargo ücreti iadesi (${refundedAmount} TL) tetiklendi`).catch(() => {});
      return reply.send(charge);
    } catch (err) {
      if (err instanceof ShippingRefundNotFoundError) {
        return reply.status(404).send({ error: { message: "Kargo ücreti iadesi bulunamadı" } });
      }
      if (err instanceof InvalidShippingRefundStateError) {
        return reply.status(409).send({ error: { message: "Bu kargo ücreti iadesi bekleyen durumda değil" } });
      }
      if (err instanceof MissingShippingPaymentInfoError) {
        return reply.status(409).send({ error: { message: "Kargo kalemi için ödeme işlem kimliği bulunamadı" } });
      }
      if (err instanceof RefundApiError) {
        return reply.status(502).send({ error: { message: err.message } });
      }
      throw err;
    }
  });

  app.post("/admin/shipping-refunds/:id/reconcile", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = refundIdParamsSchema.parse(request.params);
    const { providerStatus } = refundReconcileSchema.parse(request.body);
    try {
      if (providerStatus === "refunded") {
        return reply.send(await confirmShippingRefundAfterProviderCheck(id));
      }
      if (!(await resetShippingRefundClaim(id))) throw new InvalidShippingRefundStateError();
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof InvalidShippingRefundStateError) {
        return reply.status(409).send({ error: { message: "Bu kargo ücreti iadesi artık kontrol bekleyen durumda değil" } });
      }
      throw err;
    }
  });

  app.post("/admin/refunds/:id/reconcile", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = refundIdParamsSchema.parse(request.params);
    const { providerStatus } = refundReconcileSchema.parse(request.body);
    try {
      if (providerStatus === "refunded") {
        return reply.send(await confirmRefundReleaseAfterProviderCheck(id));
      }
      const reset = await resetRefundReleaseClaim(id);
      if (!reset) throw new InvalidRefundStateError();
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof InvalidRefundStateError) {
        return reply.status(409).send({ error: { message: "Bu iade artık kontrol bekleyen durumda değil" } });
      }
      throw err;
    }
  });
};

export default adminRefundsRoutes;
