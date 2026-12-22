import type { FastifyPluginAsync } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { orderItems, orders } from "../../db/schema/index";
import { isUniqueViolation } from "../../lib/pg-errors";
import { createNotification } from "../notifications/notifications.repository";
import {
  AdjustmentAlreadyReversedError,
  AdjustmentNotFoundError,
  listAdjustmentsForAdmin,
  recordVendorAdjustmentTx,
  reverseVendorAdjustment,
  VENDOR_ADJUSTMENT_KIND_LABEL,
  type VendorAdjustmentKind,
} from "../vendors/vendor-adjustments";
import { recordAdminAction } from "./admin-audit.repository";
import { formatKurus, toKurus, vendorSaleValue } from "../accounting/accounting-money";

const idParams = z.object({ id: z.coerce.number().int().positive() });
const reasonBody = z.object({
  reason: z.string().trim().min(10, "Gerekçe en az 10 karakter olmalıdır").max(500, "Gerekçe en fazla 500 karakter olabilir"),
});
const listQuery = z.object({
  vendorId: z.coerce.number().int().positive().optional(),
  status: z.enum(["open", "settled", "reversed"]).optional(),
});

export const DECEPTION_PENALTY_PERCENT = 100;

// Taban = satıcının satış değeri (kalem toplamı - satıcı finansmanlı kampanya
// payı, bkz. accounting-money.ts vendorSaleValue). Eskiden paid_amount
// kullanılıyordu: v1 sepette kargo payı taşıyordu, kuponda platformun
// karşıladığı indirim satıcının cezasını düşürüyordu.
export function deceptionPenaltyAmount(total: string, vendorFundedCampaignDiscount: string | null | undefined): string {
  const base = toKurus(vendorSaleValue(total, vendorFundedCampaignDiscount)) ?? 0n;
  return formatKurus((base * BigInt(DECEPTION_PENALTY_PERCENT) + 50n) / 100n);
}

function formatTl(value: string) {
  return `${Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺`;
}

// Satıcı sözleşmesi §4/§9 ve kullanıcı kararı (2026-11-30): müşteriyi
// aldatma odaklı satışta kalemin satış değerinin (deceptionPenaltyAmount) %100'ü cezai şart olarak
// kesilir. Kararı admin verir (gerekçe zorunlu, işlem loguna yazılır); iptal
// edilebilir. Kalem başına tek canlı ceza (kısmi benzersiz indeks).
const adminVendorAdjustmentsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/vendor-adjustments", { preHandler: app.requireAdmin }, async (request, reply) => {
    const query = listQuery.parse(request.query);
    const rows = await listAdjustmentsForAdmin(query);
    return reply.send(rows.map((row) => ({ ...row, kindLabel: VENDOR_ADJUSTMENT_KIND_LABEL[row.kind as VendorAdjustmentKind] ?? row.kind })));
  });

  app.post(
    "/admin/order-items/:id/deception-penalty",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = idParams.parse(request.params);
      const { reason } = reasonBody.parse(request.body);
      const [item] = await db
        .select({
          id: orderItems.id,
          vendorId: orderItems.vendorId,
          total: orderItems.total,
          campaignDiscount: orderItems.campaignDiscount,
          productName: orderItems.productNameSnapshot,
          orderNumber: orders.orderNumber,
          paymentStatus: orders.paymentStatus,
        })
        .from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(and(eq(orderItems.id, id)))
        .limit(1);
      if (!item) return reply.status(404).send({ error: { message: "Sipariş kalemi bulunamadı" } });
      if (item.paymentStatus !== "paid") {
        return reply.status(409).send({ error: { message: "Yalnız ödenmiş sipariş kalemine ceza uygulanabilir" } });
      }
      const amount = deceptionPenaltyAmount(item.total, item.campaignDiscount);
      if ((toKurus(amount) ?? 0n) <= 0n) {
        return reply.status(409).send({ error: { message: "Bu kalemin satıcıya düşen satış tutarı 0; ceza uygulanamaz" } });
      }
      let adjustment;
      try {
        adjustment = await db.transaction((tx) => recordVendorAdjustmentTx(tx, {
          vendorId: item.vendorId,
          kind: "deception_penalty",
          amount,
          orderItemId: item.id,
          refType: "order_item",
          refId: String(item.id),
          reason: `Müşteriyi aldatıcı satış (#${item.orderNumber} "${item.productName}", kalem tutarının %${DECEPTION_PENALTY_PERCENT}'ü): ${reason}`,
          createdByAdminId: request.session.adminId!,
        }));
      } catch (err) {
        if (isUniqueViolation(err)) {
          return reply.status(409).send({ error: { message: "Bu kalem için zaten aldatıcı satış cezası var" } });
        }
        throw err;
      }

      try {
        await recordAdminAction(
          request.session.adminId!,
          "vendor_deception_penalty",
          "order_item",
          id,
          `#${item.orderNumber} "${item.productName}" için ${formatTl(adjustment.amount)} aldatıcı satış cezası. Gerekçe: ${reason}`,
        );
      } catch (err) {
        request.log.error({ err, orderItemId: id }, "Aldatıcı satış cezası işlem loguna yazılamadı");
      }
      await createNotification(
        item.vendorId,
        "deception_penalty",
        "Aldatıcı Satış Cezası",
        `#${item.orderNumber} siparişindeki "${item.productName}" müşteriyi yanıltıcı satış olarak değerlendirildi; ${formatTl(adjustment.amount)} ceza hakedişinizden düşülecek. Gerekçe: ${reason}`,
        "/satici/panel/finans",
      ).catch((err) => request.log.warn({ err }, "Ceza bildirimi yazılamadı"));

      return reply.status(201).send(adjustment);
    },
  );

  app.post(
    "/admin/vendor-adjustments/:id/reverse",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = idParams.parse(request.params);
      const { reason } = reasonBody.parse(request.body);
      let reversed;
      try {
        reversed = await reverseVendorAdjustment(id, request.session.adminId!, reason);
      } catch (err) {
        if (err instanceof AdjustmentNotFoundError) return reply.status(404).send({ error: { message: "Kesinti bulunamadı" } });
        if (err instanceof AdjustmentAlreadyReversedError) return reply.status(409).send({ error: { message: "Bu kesinti zaten iptal edilmiş" } });
        throw err;
      }
      try {
        await recordAdminAction(
          request.session.adminId!,
          "vendor_adjustment_reverse",
          "vendor_adjustment",
          id,
          `${VENDOR_ADJUSTMENT_KIND_LABEL[reversed.kind as VendorAdjustmentKind] ?? reversed.kind} (${formatTl(reversed.amount)}) iptal edildi. Gerekçe: ${reason}`,
        );
      } catch (err) {
        request.log.error({ err, adjustmentId: id }, "Kesinti iptali işlem loguna yazılamadı");
      }
      await createNotification(
        reversed.vendorId,
        "adjustment_reversed",
        "Kesinti İptal Edildi",
        `${VENDOR_ADJUSTMENT_KIND_LABEL[reversed.kind as VendorAdjustmentKind] ?? "Kesinti"} (${formatTl(reversed.amount)}) yönetici tarafından iptal edildi.`,
        "/satici/panel/finans",
      ).catch(() => undefined);
      return reply.send(reversed);
    },
  );
};

export default adminVendorAdjustmentsRoutes;
