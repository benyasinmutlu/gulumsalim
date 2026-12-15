import { z } from "zod";
import { toTitleCaseTr } from "../../lib/name-case";
import { isValidTckn } from "../../lib/tckn";

// bkz. kullanıcı isteği (2026-08-02): "bireysel satıcıları admin panelinden
// ayrı yönetelim" - mevcut durum filtresinin yanına tür filtresi eklendi.
export const vendorStatusFilterSchema = z.object({
  // bkz. mağaza denetimi VB-15: kendi isteğiyle kapatılmış mağazalar da filtrelenebilsin.
  status: z.enum(["pending", "active", "suspended", "banned", "closed"]).optional(),
  vendorType: z.enum(["business", "individual"]).optional(),
});

export const updateVendorStatusSchema = z.object({
  action: z.enum(["approve", "activate", "suspend", "ban"]),
});

export const vendorIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

// bkz. kullanıcı isteği: "her satıcıya admin üzerinden farklı komisyon
// oranları belirlenebilecek" - null gönderilirse platform varsayılanına
// (bkz. vendor-orders.service.ts DEFAULT_COMMISSION_RATE) döner.
export const updateVendorCommissionSchema = z.object({
  commissionRate: z.number().min(0).max(100).nullable(),
});

// bkz. mağaza denetimi VB-6: onaydan sonra satıcının kendisinin
// değiştiremediği yasal kimlik alanları yalnız buradan (denetim kaydıyla)
// düzeltilir. Sınırlar vendor-auth.schemas.ts kayıt şemasıyla aynı.
export const updateVendorLegalIdentitySchema = z
  .object({
    storeName: z.string().trim().min(2).max(120).optional(),
    fullName: z.string().trim().min(2).max(120).transform(toTitleCaseTr).optional(),
    taxId: z
      .string()
      .trim()
      .regex(/^(?:\d{10}|\d{11}|\d{16})$/, "10 haneli VKN, 11 haneli TCKN veya 16 haneli MERSİS No giriniz")
      .refine((value) => value.length !== 11 || isValidTckn(value), "Geçerli bir TC Kimlik No giriniz")
      .optional(),
    legalAddress: z.string().trim().min(10, "Açık adres giriniz").max(500).optional(),
    taxOffice: z.string().trim().min(2).max(80).optional(),
    legalCity: z.string().trim().min(2).max(60).optional(),
    legalDistrict: z.string().trim().min(2).max(60).optional(),
  })
  .refine((data) => Object.values(data).some((value) => value !== undefined), "En az bir alan gönderilmelidir");
