import { z } from "zod";

export const orderIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export const orderListQuerySchema = z.object({
  status: z.enum(["pending", "processing", "shipped", "delivered", "cancelled", "refunded"]).optional(),
  // bkz. satıcı denetimi I4: "PTT takibi takılanlar" filtresi.
  attention: z.enum(["ptt"]).optional(),
});

// bkz. satıcı denetimi VB-1: admin kalem iptali gerekçesiz yapılamaz
// (iade kaydına ve denetim günlüğüne yazılır).
export const adminCancelOrderItemSchema = z.object({
  reason: z.string().trim().min(5, "İptal gerekçesi en az 5 karakter olmalıdır").max(500, "İptal gerekçesi en fazla 500 karakter olabilir"),
});

// Elle teslim düzeltmesi de gerekçesiz yapılamaz (denetim günlüğüne yazılır).
export const adminDeliverOrderItemSchema = z.object({
  reason: z.string().trim().min(5, "Gerekçe en az 5 karakter olmalıdır").max(500, "Gerekçe en fazla 500 karakter olabilir"),
});
