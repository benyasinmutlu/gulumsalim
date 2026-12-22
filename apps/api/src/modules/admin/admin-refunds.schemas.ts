import { z } from "zod";

export const refundIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export const refundReconcileSchema = z.object({
  providerStatus: z.enum(["refunded", "not_refunded"]),
});

export const refundListQuerySchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "item_received", "refunding", "refunded"]).optional(),
});

// Sepet v2 kargo ücreti iadeleri (order_shipping_charges.refund_status).
export const shippingRefundListQuerySchema = z.object({
  status: z.enum(["pending", "refunding", "refunded"]).optional(),
});

// bkz. satıcı denetimi C1: yönetici, yanıt vermeyen satıcı adına karar verir;
// gerekçe zorunludur (admin_note + denetim günlüğü + müşteri/satıcı bildirimi).
export const adminRefundDecisionSchema = z.object({
  action: z.enum(["approve", "reject"]),
  reason: z.string().trim().min(5, "Gerekçe en az 5 karakter olmalıdır").max(500, "Gerekçe en fazla 500 karakter olabilir"),
});
