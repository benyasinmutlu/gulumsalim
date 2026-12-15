import { z } from "zod";
import { CONTACT_INFO_MESSAGE, containsContactInfo } from "../../lib/contact-info-detector";

const optionalQueryText = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().max(100).optional(),
);

export const orderListQuerySchema = z.object({
  search: optionalQueryText,
  status: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(["pending", "processing", "shipped", "delivered", "cancelled", "refunded"]).optional(),
  ),
  sort: z.preprocess((value) => (value === "" || value == null ? "newest" : value), z.enum(["newest", "oldest"])),
});

// bkz. kullanıcı isteği: "satıcı takip kodunu sisteme girecek hem müşteri
// hem de admin görebilecek" - "shipped" durumuna geçerken kargo firması +
// takip numarası zorunlu, diğer durum geçişlerinde alakasız/gönderilmez.
// "delivered" şemada kalır ki eski panel/istemci 400 yerine açıklamalı 409
// alsın: teslimi artık satıcı değil PTT/müşteri/otomatik onay işaretler
// (bkz. vendor-orders.service.ts SellerDeliveryNotAllowedError).
export const updateOrderItemStatusSchema = z
  .object({
    status: z.enum(["processing", "shipped", "delivered", "cancelled"]),
    trackingCarrier: z.string().min(1).max(60).optional(),
    trackingNumber: z.string().min(1).max(100).optional(),
  })
  .refine((data) => data.status !== "shipped" || (data.trackingCarrier && data.trackingNumber), {
    message: "Kargoya verildi olarak işaretlemek için kargo firması ve takip numarası gerekli",
    path: ["trackingNumber"],
  });

export const orderItemIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

// bkz. kullanıcı isteği: "iadeyi onaylarsa satıcı" - iade talebi artık
// müşteri panelinden açılıyor (bkz. customer-refunds.schemas.ts), satıcı
// sadece onaylıyor/reddediyor.
export const vendorRefundDecisionSchema = z.object({
  action: z.enum(["approve", "reject"]),
  // bkz. mağaza denetimi VB-14: not, ret durumunda müşteriye bildirim metni
  // olarak gider - mesaj/soru/yorumlardaki iletişim bilgisi filtresi burada da.
  vendorNote: z.string().max(500).refine((value) => !containsContactInfo(value), CONTACT_INFO_MESSAGE).optional(),
});

export const refundIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});
