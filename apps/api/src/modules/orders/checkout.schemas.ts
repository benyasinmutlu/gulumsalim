import { z } from "zod";

// bkz. satın alma denetimi PF-16: adres/telefon alanlarında üst sınır ve
// biçim doğrulaması yoktu (900 KB'lık adres, "aaaaaaaaaa" telefon kabul
// ediliyordu). Sınırlar web formundaki maxLength'lerle aynıdır.
export const ADDRESS_LIMITS = { fullName: 100, city: 50, district: 50, addressLine: 300 } as const;

// Türkiye cep telefonu: +90 / 90 / 0 önekli ya da öneksiz, boşluk, tire,
// nokta ve parantez toleranslı. "05XXXXXXXXX" biçimine normalize edilir
// (sözleşme, iyzico ve kargo etiketi aynı değeri görür).
export const turkishMobilePhoneSchema = z
  .string()
  .trim()
  .max(25, "Geçerli bir cep telefonu numarası girin (ör. 0532 123 45 67)")
  .transform((value) => value.replace(/[\s\-().]/g, ""))
  .pipe(z.string().regex(/^(?:\+?90|0)?5\d{9}$/, "Geçerli bir cep telefonu numarası girin (ör. 0532 123 45 67)"))
  .transform((digits) => `0${digits.slice(-10)}`);

// Fatura telefonu: kurumsal faturalarda sabit hat yaygın olduğu için cep
// (5XX) ya da sabit hat (alan kodu 2/3/4 ile başlayan, 850 vb. 8XX) kabul
// edilir. Kargo/iyzico SMS'i teslimat telefonunu kullandığından teslimat
// adresi yalnız cep telefonu kabul etmeye devam eder.
const turkishPhoneMessage = "Geçerli bir telefon numarası girin (ör. 0212 123 45 67 veya 0532 123 45 67)";
export const turkishPhoneSchema = z
  .string()
  .trim()
  .max(25, turkishPhoneMessage)
  .transform((value) => value.replace(/[\s\-().]/g, ""))
  .pipe(z.string().regex(/^(?:\+?90|0)?[2-58]\d{9}$/, turkishPhoneMessage))
  .transform((digits) => `0${digits.slice(-10)}`);

// bkz. satın alma denetimi PF-14: misafir e-postası boşluktan arındırılıp
// küçük harfe çevrilir; "Ayse@x.com" ile "ayse@x.com" aynı müşteri sayılır
// (üye hesabı kontrolü, misafir kaydı ve kupon limiti bu değerle çalışır).
export const checkoutEmailSchema = z.string().trim().toLowerCase().max(254).email("Geçerli bir e-posta adresi girin");

export const shippingAddressSchema = z.object({
  fullName: z.string().trim().min(2).max(ADDRESS_LIMITS.fullName),
  phone: turkishMobilePhoneSchema,
  city: z.string().trim().min(2).max(ADDRESS_LIMITS.city),
  district: z.string().trim().min(2).max(ADDRESS_LIMITS.district),
  addressLine: z.string().trim().min(5).max(ADDRESS_LIMITS.addressLine),
  zipCode: z
    .string()
    .trim()
    .regex(/^\d{5}$/, "Posta kodu 5 haneli olmalıdır")
    .optional()
    .or(z.literal("").transform(() => undefined)),
});

// bkz. kullanıcı isteği (mockup): sepette checkbox ile seçilen ürünler
// "Tümünü Seç" ile birlikte - verilirse sadece bu kalemler ödenir, sepette
// kalan diğer kalemler dokunulmadan durur (bkz. checkout.routes.ts
// filterCartBySelection). Verilmezse (eski davranış) sepetin tamamı işlenir.
export const selectedLineSchema = z.object({
  productId: z.number().int().positive(),
  variantId: z.number().int().positive().optional(),
});

export const billingSchema = shippingAddressSchema.extend({
  phone: turkishPhoneSchema,
  email: checkoutEmailSchema.optional(),
  company: z.object({
    kind: z.enum(["sole","company"]).optional(),
    name: z.string().trim().min(2).max(100),
    taxOffice: z.string().trim().min(2).max(80),
    taxNumber: z.string().regex(/^\d{10,11}$/, "Vergi numarası 10 veya 11 haneli olmalıdır"),
  }).optional(),
});
export type BillingAddress = z.infer<typeof billingSchema>;

export const checkoutSchema = z.object({
  billingAddress: billingSchema.optional(),
  shippingAddress: shippingAddressSchema,
  // iyzico buyer alanında zorunlu. Yalnız ödeme sağlayıcısına iletilir;
  // sipariş veya müşteri tablosunda saklanmaz. Yabancı alıcılar pasaport
  // numarası kullanabildiği için yalnız 11 haneli TCKN ile sınırlandırılmaz.
  identityNumber: z.string().trim().min(5).max(30).regex(/^[A-Za-z0-9]+$/, "Geçerli bir kimlik veya pasaport numarası girin"),
  // Üye olmayan (misafir) checkout için gerekli - oturum açmış müşteride
  // zaten var olan e-posta kullanılır, bu alan yalnızca misafir akışında
  // zorunlu tutulur (bkz. checkout.service.ts startCheckout).
  email: checkoutEmailSchema.optional(),
  orderNote: z.string().max(500).optional(),
  // Ödeme öncesi gerçek bilgilerle doldurulmuş Mesafeli Satış Sözleşmesi +
  // Ön Bilgilendirme Formu önizlemesinin görülüp onaylandığının kanıtı -
  // bkz. contract-template.ts, order.contractSnapshot.
  contractAccepted: z.literal(true, {
    error: "Mesafeli Satış Sözleşmesi'ni onaylamalısınız",
  }),
  contractAcceptanceToken: z.string().min(1, "Sözleşmeyi yeniden görüntüleyin").max(1024),
  selectedLines: z.array(selectedLineSchema).min(1).optional(),
});

// Sipariş oluşturmadan, sepet + adres bilgisiyle sözleşmeyi önizlemek için -
// contractAccepted burada yok (henüz onay istenmiyor, sadece gösteriliyor).
export const contractPreviewSchema = z.object({
  billingAddress: billingSchema.optional(),
  shippingAddress: shippingAddressSchema,
  identityNumber: z.string().trim().min(5).max(30).regex(/^[A-Za-z0-9]+$/, "Geçerli bir kimlik veya pasaport numarası girin"),
  email: checkoutEmailSchema.optional(),
  selectedLines: z.array(selectedLineSchema).min(1).optional(),
});

export const checkoutIdempotencyKeySchema = z
  .string()
  .min(16, "Ödeme güvenlik anahtarı geçersiz")
  .max(128, "Ödeme güvenlik anahtarı geçersiz")
  .regex(/^[A-Za-z0-9._:-]+$/, "Ödeme güvenlik anahtarı geçersiz");

export type ShippingAddress = z.infer<typeof shippingAddressSchema>;
export type SelectedLine = z.infer<typeof selectedLineSchema>;
