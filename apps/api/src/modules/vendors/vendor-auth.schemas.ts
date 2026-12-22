import { z } from "zod";
import { normalizeIban } from "../../lib/iban";
import { toTitleCaseTr } from "../../lib/name-case";
import { isValidTckn } from "../../lib/tckn";
import { turkishPhoneSchema } from "../orders/checkout.schemas";

const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const fullNameSchema = z.string().trim().min(2).max(120).transform(toTitleCaseTr);
const emailSchema = z.string().trim().email().max(254).transform((value) => value.toLowerCase());
const passwordSchema = z
  .string()
  .min(8, "Şifre en az 8 karakter olmalı")
  .max(72, "Şifre en fazla 72 karakter olabilir")
  .refine((value) => Buffer.byteLength(value, "utf8") <= 72, "Şifre en fazla 72 bayt olabilir");
// Profil güncellemesi yalnız biçimi doğrular: formlar her kayıtta mevcut
// değeri yeniden gönderir ve eski (sağlama hanesi tutmayan) bir kayıt her
// kaydetmeyi 400'e düşürmesin. Değişen değerin TCKN sağlaması
// vendor-auth.service.ts updateVendorAccount içinde yapılır (bkz. VB-6).
const taxIdFormatSchema = z
  .string()
  .trim()
  .regex(/^(?:\d{10}|\d{11}|\d{16})$/, "10 haneli VKN, 11 haneli TCKN veya 16 haneli MERSİS No giriniz");
const TCKN_INVALID_MESSAGE = "Geçerli bir TC Kimlik No giriniz";
// bkz. mağaza denetimi VB-6: 11 hane TCKN demektir ve resmî sağlama
// hanelerini tutmalıdır (yeni kayıtta).
const corporateTaxIdSchema = taxIdFormatSchema.refine((value) => value.length !== 11 || isValidTckn(value), TCKN_INVALID_MESSAGE);

export const vendorRegisterSchema = z.object({
  storeName: z.string().trim().min(2).max(120),
  storeSlug: z
    .string()
    .min(2)
    .max(80)
    .regex(slugPattern, "Mağaza adresi sadece küçük harf, rakam ve tire içerebilir"),
  email: emailSchema,
  password: passwordSchema,
  fullName: fullNameSchema,
  // Admin onayı telefonsuz yapılamaz (bkz. admin-vendors.service.ts
  // assertVendorReadyToSell); kayıtta zorunlu ve sabit hat/cep biçiminde
  // "05XXXXXXXXX" olarak normalize edilir (fatura telefonu ile aynı kural).
  phone: z.string({ error: "Telefon numarası giriniz" }).pipe(turkishPhoneSchema),
  // Mesafeli Satış Sözleşmesi'nin satıcı bloğu için zorunlu (bkz.
  // vendors.ts taxId/legalAddress).
  taxId: corporateTaxIdSchema,
  legalAddress: z.string().trim().min(10, "Açık adres giriniz").max(500),
  consentAccepted: z.literal(true, {
    error: "Satıcı Üyelik ve Hizmet Sözleşmesi'ni kabul etmelisiniz",
  }),
});

// "Tek tıkla bireysel satıcı ol" akışı da (bkz. vendor-auth.routes.ts
// /my/become-individual-seller) aynı hukuki gerekliliğe tabi - artık body
// zorunlu.
export const becomeIndividualSellerSchema = z.object({
  storeName: z.string().trim().min(2).max(120),
  taxId: z.string().trim().regex(/^\d{11}$/, "11 haneli TCKN giriniz").refine(isValidTckn, TCKN_INVALID_MESSAGE),
  legalAddress: z.string().trim().min(10, "Açık adres giriniz").max(500),
  consentAccepted: z.literal(true, {
    error: "Satıcı Üyelik ve Hizmet Sözleşmesi'ni kabul etmelisiniz",
  }),
});

export const vendorLoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(72),
});

export const vendorForgotPasswordSchema = z.object({
  email: emailSchema,
});

export const vendorResetPasswordSchema = z.object({
  token: z.string().min(1),
  password: passwordSchema,
});

// vendor/store.php + vendor/settings.php'nin birleşik karşılığı - mağaza
// profili ve hesap ayarları tek PATCH /vendor/auth/me altında, frontend'de
// iki ayrı sayfaya (Mağaza Profili / Ayarlar) bölünüyor.
export const updateVendorProfileSchema = z.object({
  // bkz. mağaza denetimi VB-13: kayıt şemasıyla aynı üst sınırlar (yalnız yazmada).
  storeName: z.string().min(2).max(120).optional(),
  fullName: z.string().trim().min(2).max(120).transform(toTitleCaseTr).optional(),
  phone: z.string().max(30).optional(),
  about: z.string().max(2000).optional(),
  // logo/coverImage bilerek YOK (bkz. güvenlik denetimi C1): yalnızca
  // /vendor/profile/logo ve /vendor/profile/cover yükleme uçları yazar.
  // Serbest metin kabul edilseydi satıcı başka bir ürünün görsel URL'sini
  // kendi logosu yapıp hesabını silerek o dosyayı depodan sildirebilirdi.
  city: z.string().max(120).optional(),
  whatsapp: z.string().max(30).optional(),
  instagram: z.string().max(255).optional(),
  facebook: z.string().max(255).optional(),
  twitter: z.string().max(255).optional(),
  youtube: z.string().max(255).optional(),
  tiktok: z.string().max(255).optional(),
  website: z.string().max(255).optional(),
  seoTitle: z.string().max(255).optional(),
  seoDescription: z.string().max(500).optional(),
  bankName: z.string().trim().max(120).optional(),
  // Biçim/sağlama yalnız DEĞİŞEN IBAN'da kontrol edilir (vendor-auth.service.ts
  // InvalidIbanError): form kayıtlı değeri her kayıtta yeniden gönderir ve
  // eski, geçersiz bir kayıt yalnız telefon kaydını bile 400'e düşürmesin.
  bankIban: z
    .string()
    .max(40)
    .transform(normalizeIban)
    .optional(),
  bankAccountHolder: z.string().trim().max(120).optional(),
  // Biçim yalnız DEĞİŞEN değerde kontrol edilir (assertValidChangedTaxId):
  // form kayıtlı değeri hep yeniden gönderir, eski biçimsiz kayıt kaydetmeyi kilitlemesin.
  taxId: z.string().trim().max(32).optional(),
  legalAddress: z.string().trim().min(10, "Açık adres giriniz").max(500).optional(),
  // Fatura kimliği (e-Fatura/e-Arşiv, Mikro cari kartı). Boş string "henüz
  // girilmedi" demektir; kilit kuralı vendor-auth.service.ts'te.
  taxOffice: z.string().trim().max(80).optional(),
  legalCity: z.string().trim().max(60).optional(),
  legalDistrict: z.string().trim().max(60).optional(),
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): legalAddress'ten
  // AYRI operasyonel kargo çıkış adresi - customerAddresses (customers.ts)
  // ile AYNI doğrulama standardı (min uzunluklar) kullanılır.
  shippingContactName: z.string().trim().min(2).max(120).optional(),
  shippingContactPhone: z.string().trim().min(10).max(30).optional(),
  shippingCity: z.string().trim().min(2).max(120).optional(),
  shippingDistrict: z.string().trim().min(2).max(120).optional(),
  shippingAddressLine: z.string().trim().min(5).max(500).optional(),
  currentPassword: z.string().max(72).optional(),
  // Şifresi olmayan (Google ile kayıtlı) bireysel satıcının banka değişikliği
  // için e-postasına gönderilen tek kullanımlık kod (bkz. vendor-bank-otp.ts).
  emailOtp: z.string().trim().regex(/^\d{6}$/, "6 haneli doğrulama kodunu giriniz").optional(),
  bankOwnershipConfirmed: z.boolean().optional(),
  newPassword: passwordSchema.optional(),
}).superRefine((data, ctx) => {
  if (data.bankIban && (!data.bankAccountHolder || data.bankAccountHolder.length < 2)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bankAccountHolder"], message: "IBAN için hesap sahibi gerekli" });
  }
});

export type VendorRegisterInput = z.infer<typeof vendorRegisterSchema>;
export type BecomeIndividualSellerInput = z.infer<typeof becomeIndividualSellerSchema>;
export type VendorLoginInput = z.infer<typeof vendorLoginSchema>;
export type UpdateVendorProfileInput = z.infer<typeof updateVendorProfileSchema>;
