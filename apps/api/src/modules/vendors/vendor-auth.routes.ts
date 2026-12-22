import { FastifyPluginAsync } from "fastify";
import { InvalidImageError, saveImage } from "../../lib/image-upload";
import { findVendorByCustomerId, findVendorById, updateVendorProfile } from "./vendor.repository";
import {
  becomeIndividualSellerSchema,
  updateVendorProfileSchema,
  vendorForgotPasswordSchema,
  vendorLoginSchema,
  vendorRegisterSchema,
  vendorResetPasswordSchema,
} from "./vendor-auth.schemas";
import {
  becomeIndividualSeller,
  closeVendorSelfAccount,
  CustomerNotFoundError,
  EmailInUseError,
  EmailNotVerifiedError,
  InvalidCredentialsError,
  InvalidResetTokenError,
  InvalidVerificationTokenError,
  registerVendor,
  requestVendorPasswordReset,
  resendVendorVerificationEmail,
  resetVendorPasswordWithToken,
  SlugInUseError,
  updateVendorAccount,
  VendorApplicationRejectedError,
  VendorBannedError,
  VendorClosedError,
  VendorHasOpenOrdersError,
  VendorHasOpenRefundsError,
  VendorHasWithdrawableBalanceError,
  VendorNotFoundError,
  verifyVendorCredentials,
  verifyVendorEmailWithToken,
  WrongCurrentPasswordError,
  BankAccountOwnerMismatchError,
  BankAccountConfirmationError,
  InvalidIbanError,
  InvalidTcknError,
  InvalidTaxIdFormatError,
  lockedLegalIdentityFields,
  VendorLegalIdentityLockedError,
  type LegalIdentityField,
  bankChangeAuthMethod,
  BankOtpNotApplicableError,
  InvalidBankOtpError,
  sendBankChangeOtp,
} from "./vendor-auth.service";
import { BankOtpRateLimitedError, issueBankOtp, verifyBankOtp, type BankOtpRedis } from "./vendor-bank-otp";

const LEGAL_IDENTITY_LABELS: Record<LegalIdentityField, string> = {
  storeName: "mağaza (ticari) adı",
  fullName: "ad soyad",
  taxId: "vergi / TC kimlik numarası",
  taxOffice: "vergi dairesi",
  legalAddress: "yasal adres",
  legalCity: "fatura ili",
  legalDistrict: "fatura ilçesi",
};

function publicVendor(v: {
  id: number;
  storeName: string;
  storeSlug: string;
  email: string;
  status: string;
  vendorType: string;
  fullName: string;
  phone: string | null;
  logo: string | null;
  about: string | null;
  coverImage: string | null;
  city: string | null;
  whatsapp: string | null;
  instagram: string | null;
  facebook: string | null;
  twitter: string | null;
  youtube: string | null;
  tiktok: string | null;
  website: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  bankName: string | null;
  bankIban: string | null;
  bankAccountHolder: string | null;
  taxId: string | null;
  taxOffice: string | null;
  legalAddress: string | null;
  legalCity: string | null;
  legalDistrict: string | null;
  shippingContactName: string | null;
  shippingContactPhone: string | null;
  shippingCity: string | null;
  shippingDistrict: string | null;
  shippingAddressLine: string | null;
}) {
  const {
    id, storeName, storeSlug, email, status, vendorType, fullName, phone, logo, about, coverImage, city,
    whatsapp, instagram, facebook, twitter, youtube, tiktok, website, seoTitle, seoDescription,
    bankName, bankIban, bankAccountHolder, taxId, taxOffice, legalAddress, legalCity, legalDistrict,
    shippingContactName, shippingContactPhone, shippingCity, shippingDistrict, shippingAddressLine,
  } = v;
  return {
    id, storeName, storeSlug, email, status, vendorType, fullName, phone, logo, about, coverImage, city,
    whatsapp, instagram, facebook, twitter, youtube, tiktok, website, seoTitle, seoDescription,
    bankName, bankIban, bankAccountHolder, taxId, taxOffice, legalAddress, legalCity, legalDistrict,
    shippingContactName, shippingContactPhone, shippingCity, shippingDistrict, shippingAddressLine,
    // bkz. mağaza denetimi VB-6: panel bu alanları salt okunur gösterir.
    lockedLegalFields: lockedLegalIdentityFields(v),
  };
}

const vendorAuthRoutes: FastifyPluginAsync = async (app) => {
  // bkz. kullanıcı isteği: "email doğrulamayı zorunlu olmalı" - kayıt artık
  // otomatik giriş yapmıyor, doğrulama e-postası gönderiliyor.
  app.post("/vendor/auth/register", { preHandler: [app.loginRateLimit, app.csrfProtection] }, async (request, reply) => {
    const input = vendorRegisterSchema.parse(request.body);
    try {
      const vendor = await registerVendor(input);
      return reply.status(201).send({ email: vendor.email, verificationRequired: true });
    } catch (err) {
      if (err instanceof EmailInUseError) {
        return reply.status(409).send({ error: { message: "Bu e-posta adresi zaten kayıtlı" } });
      }
      if (err instanceof SlugInUseError) {
        return reply.status(409).send({ error: { message: "Bu mağaza adresi zaten kullanılıyor" } });
      }
      throw err;
    }
  });

  app.post("/vendor/auth/login", { preHandler: [app.loginRateLimit, app.csrfProtection] }, async (request, reply) => {
    const input = vendorLoginSchema.parse(request.body);
    try {
      const vendor = await verifyVendorCredentials(input);
      await request.session.regenerate(["cart", "customerId", "adminId", "adminMfaVerified"]);
      request.session.vendorId = vendor.id;
      return reply.send(publicVendor(vendor));
    } catch (err) {
      if (err instanceof InvalidCredentialsError) {
        return reply.status(401).send({ error: { message: "E-posta veya şifre hatalı" } });
      }
      if (err instanceof VendorBannedError) {
        return reply.status(403).send({ error: { code: "vendor_banned", message: "Bu satıcı hesabı yasaklanmıştır. Ayrıntılı bilgi için destek ekibimizle iletişime geçin." } });
      }
      if (err instanceof VendorApplicationRejectedError) {
        return reply.status(403).send({ error: { code: "application_rejected", message: "Satıcı başvurunuz onaylanmadı. Ayrıntılı bilgi için destek ekibimizle iletişime geçin." } });
      }
      if (err instanceof VendorClosedError) {
        return reply.status(403).send({ error: { message: "Bu satıcı hesabı kapatılmış" } });
      }
      if (err instanceof EmailNotVerifiedError) {
        return reply.status(403).send({ error: { message: "Giriş yapmadan önce e-posta adresinizi doğrulamalısınız", code: "email_not_verified" } });
      }
      throw err;
    }
  });

  app.post("/vendor/auth/resend-verification", { preHandler: [app.loginRateLimit, app.csrfProtection] }, async (request, reply) => {
    const { email } = vendorForgotPasswordSchema.parse(request.body);
    await resendVendorVerificationEmail(email);
    return reply.send({ ok: true });
  });

  app.get("/vendor/auth/verify-email", async (request, reply) => {
    const { token } = request.query as { token?: string };
    if (!token) return reply.redirect("/e-posta-dogrulama?status=error&role=satici");
    try {
      await verifyVendorEmailWithToken(token);
      return reply.redirect("/e-posta-dogrulama?status=ok&role=satici");
    } catch (err) {
      if (err instanceof InvalidVerificationTokenError) {
        return reply.redirect("/e-posta-dogrulama?status=error&role=satici");
      }
      throw err;
    }
  });

  // bkz. olay: 2026-08-01 "vergi nosu ve diğer bilgileri girdiğinde tekrar
  // tekrar ürünleri satışa çıkar demesin" - /hesabim/satici-ol ve
  // account-nav.tsx bu ucu kullanarak müşterinin zaten bir satıcı hesabı
  // olup olmadığını kontrol eder; session.vendorId'ye güvenmiyoruz çünkü o
  // sadece become-individual-seller'ı ÇAĞIRDIĞI oturumda dolu olur - farklı
  // bir oturumda (ör. yeniden giriş) müşterinin zaten var olan mağazasını
  // görmesi için doğrudan customerId ile DB'den bakılır.
  app.get("/my/vendor", { preHandler: app.requireCustomer }, async (request, reply) => {
    const vendor = await findVendorByCustomerId(request.session.customerId!);
    if (!vendor) return reply.status(404).send({ error: { message: "Satıcı hesabı bulunamadı" } });
    return reply.send(publicVendor(vendor));
  });

  // bkz. kullanıcı isteği: "bireysel olarak müşteri olarak kayıt olan
  // kişilerde satış yapabilsin 2. el ürün letgo dolap gibi" - giriş yapmış
  // bir müşteri tek tıkla (admin onayı beklemeden) bireysel satıcı olur;
  // aynı oturuma vendorId de eklenir, ayrıca satıcı girişi yapmasına
  // gerek kalmaz (bkz. sessionPlugin: customerId/vendorId aynı çerezde
  // bağımsız alanlar olarak durabilir).
  app.post(
    "/my/become-individual-seller",
    { preHandler: [app.requireCustomer, app.csrfProtection] },
    async (request, reply) => {
      try {
        const input = becomeIndividualSellerSchema.parse(request.body);
        const vendor = await becomeIndividualSeller(request.session.customerId!, input);
        request.session.vendorId = vendor.id;
        return reply.status(201).send(publicVendor(vendor));
      } catch (err) {
        if (err instanceof CustomerNotFoundError) {
          return reply.status(404).send({ error: { message: "Müşteri bulunamadı" } });
        }
        throw err;
      }
    },
  );

  // bkz. auth.routes.ts /auth/forgot-password (müşteri eşdeğeri) - aynı
  // enumeration koruması.
  app.post("/vendor/auth/forgot-password", { preHandler: [app.loginRateLimit, app.csrfProtection] }, async (request, reply) => {
    const { email } = vendorForgotPasswordSchema.parse(request.body);
    await requestVendorPasswordReset(email);
    return reply.send({ ok: true });
  });

  app.post("/vendor/auth/reset-password", { preHandler: [app.loginRateLimit, app.csrfProtection] }, async (request, reply) => {
    const { token, password } = vendorResetPasswordSchema.parse(request.body);
    try {
      await resetVendorPasswordWithToken(token, password);
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof InvalidResetTokenError) {
        return reply.status(400).send({ error: { message: "Bağlantının süresi dolmuş veya geçersiz, lütfen tekrar deneyin" } });
      }
      throw err;
    }
  });

  // Yalnız POST + CSRF. GET /vendor/auth/logout kaldırıldı: oturum çerezi
  // SameSite=None olduğu için başka bir sitedeki <img src> satıcıyı zorla
  // çıkışa atabiliyordu (bkz. mağaza UI denetimi VU-26; panel logout-button.tsx
  // zaten POST kullanıyor).
  app.post("/vendor/auth/logout", { preHandler: app.csrfProtection }, async (request, reply) => {
    await request.session.regenerate(["cart", "customerId", "adminId", "adminMfaVerified"]);
    return reply.send({ ok: true });
  });

  app.get("/vendor/auth/me", { preHandler: app.requireVendor }, async (request, reply) => {
    const vendor = await findVendorById(request.session.vendorId!);
    if (!vendor) {
      return reply.status(404).send({ error: { message: "Satıcı bulunamadı" } });
    }
    return reply.send({ ...publicVendor(vendor), bankChangeAuth: await bankChangeAuthMethod(vendor) });
  });

  // Google ile kayıtlı (şifresiz) bireysel satıcının banka değişikliği için
  // e-posta doğrulama kodu (bkz. vendor-bank-otp.ts).
  app.post("/vendor/auth/bank-otp", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const vendorId = request.session.vendorId!;
    const redis = app.redis as unknown as BankOtpRedis;
    try {
      const sentTo = await sendBankChangeOtp(vendorId, (id) => issueBankOtp(redis, id));
      return reply.send({ sent: true, sentTo });
    } catch (err) {
      if (err instanceof BankOtpRateLimitedError) {
        return reply.status(429).send({ error: { code: "otp_rate_limited", message: "Çok fazla kod istediniz, lütfen 15 dakika sonra tekrar deneyin" } });
      }
      if (err instanceof BankOtpNotApplicableError) {
        return reply.status(400).send({ error: { code: "otp_not_applicable", message: "Banka değişikliğini hesap şifrenizle doğrulayın" } });
      }
      throw err;
    }
  });

  // vendor/store.php (Mağaza Profili) + vendor/settings.php (Ayarlar) formlarının
  // birleşik karşılığı - hangi sayfa hangi alt küme alanı gönderirse yalnızca
  // onlar güncellenir.
  app.patch("/vendor/auth/me", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const input = updateVendorProfileSchema.parse(request.body);
    try {
      const vendorId = request.session.vendorId!;
      const vendor = await updateVendorAccount(vendorId, input, {
        verifyEmailOtp: (code) => verifyBankOtp(app.redis as unknown as BankOtpRedis, vendorId, code),
      });
      return reply.send({ ...publicVendor(vendor), bankChangeAuth: await bankChangeAuthMethod(vendor) });
    } catch (err) {
      if (err instanceof InvalidBankOtpError) {
        return reply.status(400).send({ error: { code: "invalid_email_otp", message: "E-posta doğrulama kodu hatalı veya süresi dolmuş. Yeni kod isteyip tekrar deneyin." } });
      }
      if (err instanceof WrongCurrentPasswordError) {
        return reply.status(400).send({ error: { code: "reauth_required", message: "Banka veya şifre değişikliği için mevcut şifrenizi doğru girmelisiniz" } });
      }
      if (err instanceof BankAccountOwnerMismatchError) {
        return reply.status(400).send({ error: { code: "bank_owner_mismatch", message: "Bireysel satıcı IBAN hesap sahibi, üyelikteki ad soyadla eşleşmelidir" } });
      }
      if (err instanceof InvalidIbanError) {
        return reply.status(400).send({ error: { code: "invalid_iban", message: "Geçerli bir Türkiye IBAN'ı giriniz" } });
      }
      if (err instanceof BankAccountConfirmationError) {
        return reply.status(400).send({ error: { code: "bank_ownership_confirmation_required", message: "Banka hesabının size ait olduğunu onaylamalısınız" } });
      }
      // bkz. mağaza denetimi VB-6.
      if (err instanceof VendorLegalIdentityLockedError) {
        const labels = err.fields.map((field) => LEGAL_IDENTITY_LABELS[field]).join(", ");
        return reply.status(409).send({
          error: {
            code: "legal_identity_locked",
            message: `Onaylanmış hesaplarda yasal kimlik bilgileri (${labels}) panelden değiştirilemez. Değişiklik için destek ekibimizle iletişime geçin.`,
            fields: err.fields,
          },
        });
      }
      if (err instanceof InvalidTaxIdFormatError) {
        return reply.status(400).send({ error: { code: "invalid_tax_id", message: "10 haneli VKN, 11 haneli TCKN veya 16 haneli MERSİS No giriniz" } });
      }
      if (err instanceof InvalidTcknError) {
        return reply.status(400).send({ error: { code: "invalid_tckn", message: "Geçerli bir TC Kimlik No giriniz (bireysel satıcılar için 11 hane)" } });
      }
      throw err;
    }
  });

  // bkz. kullanıcı isteği (2026-08-02): "satıcı üyelik iptali olacak" -
  // bekleyen siparişi varsa engellenir, ürünü hiç yoksa kalıcı silinir,
  // varsa "closed" durumuna alınıp ürünleri pasife düşer (bkz.
  // vendor-auth.service.ts closeVendorSelfAccount).
  app.delete("/vendor/auth/me", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    try {
      await closeVendorSelfAccount(request.session.vendorId!);
      await request.session.destroy();
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof VendorHasOpenOrdersError) {
        return reply.status(409).send({
          error: { message: "Bekleyen/tamamlanmamış siparişleriniz olduğu için hesabınızı kapatamazsınız. Önce bu siparişleri tamamlayın." },
        });
      }
      if (err instanceof VendorHasOpenRefundsError) {
        return reply.status(409).send({
          error: { message: "Sonuçlanmamış iade talepleriniz olduğu için hesabınızı kapatamazsınız. Önce bu talepleri sonuçlandırın." },
        });
      }
      if (err instanceof VendorHasWithdrawableBalanceError) {
        const amount = Number(err.payable).toLocaleString("tr-TR", { minimumFractionDigits: 2 });
        return reply.status(409).send({
          error: {
            code: "withdrawable_balance",
            message: `Hesabınızda ${amount} ₺ ödenebilir bakiye var. Bakiye 15 günlük ödeme döneminde otomatik olarak ödeme talebine dönüşür (Finans sayfasından kendiniz de talep edebilirsiniz); ödeme yapıldıktan sonra hesabınızı kapatabilirsiniz.`,
          },
        });
      }
      if (err instanceof VendorNotFoundError) {
        return reply.status(404).send({ error: { message: "Satıcı bulunamadı" } });
      }
      throw err;
    }
  });

  // Mağaza Profili sayfasındaki logo/kapak görseli yükleme - store-layout
  // slider yüklemesiyle aynı desen (bkz. admin-sliders.routes.ts).
  for (const field of ["logo", "coverImage"] as const) {
    const path = field === "logo" ? "/vendor/profile/logo" : "/vendor/profile/cover";
    app.post(path, { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
      const file = await request.file();
      if (!file) {
        return reply.status(400).send({ error: { message: "Görsel dosyası gerekli" } });
      }
      const buffer = await file.toBuffer();
      try {
        const url = await saveImage(`vendors/${request.session.vendorId}`, buffer, file.mimetype);
        const vendor = await updateVendorProfile(request.session.vendorId!, { [field]: url });
        return reply.send(publicVendor(vendor));
      } catch (err) {
        if (err instanceof InvalidImageError) {
          return reply.status(400).send({ error: { message: err.message } });
        }
        throw err;
      }
    });
  }
};

export default vendorAuthRoutes;
