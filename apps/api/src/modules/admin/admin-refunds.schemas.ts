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
