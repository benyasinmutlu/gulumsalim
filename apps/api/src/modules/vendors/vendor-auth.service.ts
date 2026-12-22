import bcrypt from "bcryptjs";
import { randomBytes, createHash } from "node:crypto";
import { env } from "../../config/env";
import { emailButton, emailHeading, emailMuted, escapeHtml, renderEmailLayout, sendMail } from "../../lib/mailer";
import { maskEmail } from "./vendor-bank-otp";
import { deleteObject } from "../../lib/storage";
import { slugify } from "../../lib/slugify";
import { findCustomerById } from "../auth/auth.repository";
import { deleteVendorIfNoBusinessHistory } from "../admin/admin-vendors.repository";
import { isSeoSlugTaken } from "../homepage-sections/homepage-sections.repository";
import { isRootSlugReserved } from "../../lib/root-slugs";
import { isUniqueViolation } from "../../lib/pg-errors";
import { notifyVendorActivated } from "../notifications/vendor-activation-notification.service";
import { createNotification } from "../notifications/notifications.repository";
import {
  consumeVendorResetToken,
  closeVendorAccount,
  countOpenOrderItemsForVendor,
  countOpenRefundsForVendor,
  createIndividualVendor,
  createVendor,
  deleteVendor,
  findVendorByCustomerId,
  findVendorByEmail,
  findVendorById,
  findVendorBySlug,
  findVendorByValidEmailVerificationToken,
  markVendorEmailVerified,
  setVendorEmailVerificationToken,
  setVendorResetToken,
  updateVendorProfile,
  wasVendorEverApproved,
} from "./vendor.repository";
import { formatKurus, toKurus } from "../accounting/accounting-money";
import { openAdjustmentsTotal } from "./vendor-adjustments";
import { isValidTurkishIban, normalizeIban } from "../../lib/iban";
import { toTitleCaseTr } from "../../lib/name-case";
import { isAcceptableVendorTaxId } from "../../lib/tckn";
import type { BecomeIndividualSellerInput, UpdateVendorProfileInput, VendorLoginInput, VendorRegisterInput } from "./vendor-auth.schemas";
import { DUMMY_PASSWORD_HASH } from "../../lib/password-security";

const SALT_ROUNDS = 12;
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export class EmailInUseError extends Error {}
export class SlugInUseError extends Error {}
export class InvalidCredentialsError extends Error {}
export class VendorBannedError extends Error {}
// Hiç onaylanmamış bir başvurunun admin tarafından reddedilmesi (durum yine
// "banned"; bkz. vendor.repository.ts wasVendorEverApproved). Kullanıcıya
// "yasaklandı" yerine başvurunun onaylanmadığı söylenir.
export class VendorApplicationRejectedError extends Error {}
// bkz. kullanıcı isteği (2026-08-02): "satıcı üyelik iptali olacak" -
// VendorBannedError'dan kasıtlı olarak AYRI: kendi isteğiyle kapatmış bir
// satıcıya "hesabınız yasaklandı" demek yanıltıcı/rahatsız edici olurdu.
export class VendorClosedError extends Error {}
export class WrongCurrentPasswordError extends Error {}
export class InvalidBankOtpError extends Error {}
export class BankOtpNotApplicableError extends Error {}
export class BankAccountOwnerMismatchError extends Error {}
export class BankAccountConfirmationError extends Error {}
export class InvalidIbanError extends Error {}
export class InvalidResetTokenError extends Error {}
export class EmailNotVerifiedError extends Error {}
export class VendorNotFoundError extends Error {}
export class VendorHasOpenOrdersError extends Error {}
export class VendorHasOpenRefundsError extends Error {}
export class VendorHasWithdrawableBalanceError extends Error {
  constructor(readonly payable = "0.00") {
    super("Satıcının ödenebilir bakiyesi var");
  }
}
export class InvalidTcknError extends Error {}
export class VendorLegalIdentityLockedError extends Error {
  constructor(readonly fields: LegalIdentityField[]) {
    super("Onaylanmış satıcının yasal kimlik bilgileri değiştirilemez");
  }
}

// bkz. mağaza denetimi VB-6: mesafeli satış sözleşmesinin satıcı bloğuna
// giren yasal kimlik alanları. Bireysel satıcıda yasal ad fullName'dir
// (storeName yalnız görünen kullanıcı adı); kurumsal satıcıda sözleşmedeki
// yasal ad storeName'dir (bkz. checkout.service.ts legalName).
// taxOffice/legalCity/legalDistrict: e-Fatura ve muhasebe (Mikro) cari kartı
// için; aynı kilit kuralına tabidir (boşsa satıcı doldurur, doluysa admin).
export type LegalIdentityField = "storeName" | "fullName" | "taxId" | "taxOffice" | "legalAddress" | "legalCity" | "legalDistrict";
const LEGAL_IDENTITY_FIELDS: Record<"individual" | "business", readonly LegalIdentityField[]> = {
  individual: ["fullName", "taxId", "taxOffice", "legalAddress", "legalCity", "legalDistrict"],
  business: ["storeName", "taxId", "taxOffice", "legalAddress", "legalCity", "legalDistrict"],
};

type LegalIdentityVendor = {
  status: string;
  vendorType: string;
  storeName: string;
  fullName: string;
  taxId: string | null;
  taxOffice: string | null;
  legalAddress: string | null;
  legalCity: string | null;
  legalDistrict: string | null;
};

function normalizeLegalIdentityValue(field: LegalIdentityField, value: string | null | undefined): string {
  const collapsed = (value ?? "").trim().replace(/\s+/g, " ");
  if (field === "fullName") return toTitleCaseTr(collapsed);
  if (field === "taxId") return collapsed.replace(/\s/g, "");
  return collapsed;
}

function legalIdentityFieldsFor(vendor: Pick<LegalIdentityVendor, "vendorType">): readonly LegalIdentityField[] {
  return LEGAL_IDENTITY_FIELDS[vendor.vendorType === "individual" ? "individual" : "business"];
}

// Admin onayından sonra (bireysel satıcı açılışta anında aktiftir) dolu bir
// yasal kimlik alanını satıcı kendisi değiştiremez; admin
// PATCH /admin/vendors/:id/legal-identity ile (denetim kaydıyla) değiştirir.
// Boş bir alanı ilk kez doldurmak serbesttir (eski kayıtlar profili
// tamamlayabilsin). Formlar her kayıtta tüm alanları yeniden gönderdiğinden
// aynı değer (boşluk/büyük-küçük harf farkı dahil) değişiklik sayılmaz.
export function lockedLegalIdentityFields(vendor: LegalIdentityVendor): LegalIdentityField[] {
  if (vendor.status === "pending") return [];
  return legalIdentityFieldsFor(vendor).filter((field) => normalizeLegalIdentityValue(field, vendor[field]) !== "");
}

export function classifyLegalIdentityChanges(
  vendor: LegalIdentityVendor,
  input: Partial<Record<LegalIdentityField, string | undefined>>,
): { unchanged: LegalIdentityField[]; locked: LegalIdentityField[] } {
  const unchanged: LegalIdentityField[] = [];
  const locked: LegalIdentityField[] = [];
  const lockedFields = new Set(lockedLegalIdentityFields(vendor));
  for (const field of legalIdentityFieldsFor(vendor)) {
    if (input[field] === undefined) continue;
    if (normalizeLegalIdentityValue(field, input[field]) === normalizeLegalIdentityValue(field, vendor[field])) {
      unchanged.push(field);
    } else if (lockedFields.has(field)) {
      locked.push(field);
    }
  }
  return { unchanged, locked };
}

// Değişen bir vergi/kimlik numarasının içerik kontrolü (bkz. lib/tckn.ts).
// Biçim kontrolü de burada: ayarlar formu kayıtlı değeri her kaydetmede
// yeniden gönderir; canlıda biçime uymayan eski kayıtlar (ör. 9 hane) var
// ve DEĞİŞMEYEN değer şemada reddedilirse satıcı ayarlarını hiç kaydedemez.
export class InvalidTaxIdFormatError extends Error {}
const TAX_ID_FORMAT = /^(?:\d{10}|\d{11}|\d{16})$/;
export function assertValidChangedTaxId(vendorType: string, taxId: string) {
  if (!TAX_ID_FORMAT.test(taxId)) throw new InvalidTaxIdFormatError();
  if (!isAcceptableVendorTaxId(vendorType, taxId)) throw new InvalidTcknError();
}

// vendor-finance.schemas.ts'teki minimum ödeme talebiyle aynı (50 TL).
const MIN_WITHDRAWABLE_KURUS = 5000n;
export class InvalidVerificationTokenError extends Error {}

function hashResetToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function hashVerificationToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

async function sendVendorVerificationEmail(vendor: { id: number; email: string; fullName: string }) {
  const token = randomBytes(32).toString("hex");
  await setVendorEmailVerificationToken(vendor.id, hashVerificationToken(token), new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS));

  const link = `${env.SITE_URL}/api/vendor/auth/verify-email?token=${token}`;
  const body =
    emailHeading("E-posta Adresinizi Doğrulayın") +
    `<p>Merhaba ${escapeHtml(vendor.fullName)},</p>` +
    `<p>Gülüm Şalım satıcı ailesine hoş geldiniz! Panelinizi kullanabilmek için e-posta adresinizi doğrulamanız gerekiyor.</p>` +
    emailButton(link, "E-postamı Doğrula") +
    emailMuted(`Bu bağlantı 24 saat geçerlidir. Buton çalışmazsa: <a href="${link}" style="color:#CC7C94;">${link}</a>`) +
    emailMuted("Bu kaydı siz oluşturmadıysanız bu e-postayı görmezden gelebilirsiniz.");
  await sendMail(
    vendor.email,
    "E-posta Adresinizi Doğrulayın - Gülüm Şalım Satıcı Paneli",
    renderEmailLayout("Satıcı hesabınızı doğrulamak için tıklayın", body),
  );
}

// bkz. auth.service.ts requestPasswordReset (müşteri eşdeğeri) - aynı
// enumeration korumasi, aynı 1 saatlik token ömrü.
export async function requestVendorPasswordReset(email: string) {
  const vendor = await findVendorByEmail(email);
  if (!vendor) return;

  const token = randomBytes(32).toString("hex");
  await setVendorResetToken(vendor.id, hashResetToken(token), new Date(Date.now() + RESET_TOKEN_TTL_MS));

  const link = `${env.SITE_URL}/satici/sifre-sifirla?token=${token}`;
  const body =
    emailHeading("Şifre Sıfırlama") +
    `<p>Merhaba ${escapeHtml(vendor.fullName)},</p>` +
    `<p>Satıcı hesabınızın şifresini sıfırlamak için aşağıdaki butona tıklayın.</p>` +
    emailButton(link, "Şifremi Sıfırla") +
    emailMuted(`Bu bağlantı 1 saat geçerlidir. Buton çalışmazsa: <a href="${link}" style="color:#CC7C94;">${link}</a>`) +
    emailMuted("Bu talebi siz oluşturmadıysanız bu e-postayı görmezden gelebilirsiniz.");
  await sendMail(vendor.email, "Şifre Sıfırlama - Gülüm Şalım Satıcı Paneli", renderEmailLayout("Şifrenizi sıfırlamak için tıklayın", body));
}

export async function resetVendorPasswordWithToken(token: string, newPassword: string) {
  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  const consumed = await consumeVendorResetToken(hashResetToken(token), passwordHash);
  if (!consumed) throw new InvalidResetTokenError();
}

export async function registerVendor(input: VendorRegisterInput) {
  // bkz. mağaza denetimi VB-2: mağaza adresi kök /{slug} ad alanını CMS
  // sayfaları, kategoriler ve anasayfa bölümleriyle paylaşır - yalnız diğer
  // mağazalara bakmak "elbiseler" gibi bir kategori adresinin ele
  // geçirilmesine ya da "sepet" gibi statik bir rotanın arkasında hiç
  // açılmayan bir mağazaya izin veriyordu.
  const [existingEmail, existingSlug, slugTakenElsewhere] = await Promise.all([
    findVendorByEmail(input.email),
    findVendorBySlug(input.storeSlug),
    isSeoSlugTaken(input.storeSlug),
  ]);
  if (existingEmail) throw new EmailInUseError();
  if (existingSlug || slugTakenElsewhere || isRootSlugReserved(input.storeSlug)) throw new SlugInUseError();

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
  // Yeni satıcılar "pending" durumunda oluşturulur - admin onayı
  // (bkz. Faz 3) olmadan ürünleri hiçbir zaman public listede görünmez
  // (katalog sorguları vendors.status='active' şartı arıyor).
  let vendor: Awaited<ReturnType<typeof createVendor>>;
  try {
    vendor = await createVendor({
      storeName: input.storeName,
      storeSlug: input.storeSlug,
      email: input.email,
      passwordHash,
      fullName: input.fullName,
      phone: input.phone,
      taxId: input.taxId,
      legalAddress: input.legalAddress,
      vendorConsentAt: new Date(),
    });
  } catch (err) {
    // bkz. mağaza denetimi VB-12: yukarıdaki kontrol ile INSERT arasında
    // eşzamanlı ikinci bir kayıt aynı e-posta/adresi aldıysa 500 yerine 409.
    if (isUniqueViolation(err, "vendors_email_unique")) throw new EmailInUseError();
    if (isUniqueViolation(err, "vendors_store_slug_unique")) throw new SlugInUseError();
    throw err;
  }
  try {
    await sendVendorVerificationEmail(vendor);
  } catch (err) {
    await deleteVendor(vendor.id);
    throw err;
  }
  return vendor;
}

export class CustomerNotFoundError extends Error {}

// bkz. kullanıcı isteği: "bireysel olarak müşteri olarak kayıt olan
// kişilerde satış yapabilsin 2. el ürün letgo dolap gibi" - müşteri
// hesabından TEK TIKLA, admin onayı beklemeden, ayrı bir şifre girmeden
// bireysel satıcı hesabı açar (mevcut şifre hash'i doğrudan taşınır).
// Zaten bir bireysel satıcı hesabı varsa (idempotent) onu döner.
export async function becomeIndividualSeller(customerId: number, input: BecomeIndividualSellerInput) {
  const existing = await findVendorByCustomerId(customerId);
  if (existing) return existing;

  const customer = await findCustomerById(customerId);
  if (!customer) throw new CustomerNotFoundError();

  const baseSlug = slugify(input.storeName) || "satici";
  let storeSlug = `${baseSlug}-${randomBytes(3).toString("hex")}`;
  // bkz. mağaza denetimi VB-2: rastgele sonek de paylaşılan kök ad alanında
  // (sayfa/kategori/bölüm/mağaza) tekil olmalı.
  while (await isSeoSlugTaken(storeSlug)) {
    storeSlug = `${baseSlug}-${randomBytes(3).toString("hex")}`;
  }

  // bkz. olay: 2026-08-01 "bireysel satıcı ile normal satıcının mailleri
  // çakışmamalı" - her zaman (sadece çakışma anında değil) namespaced bir
  // e-posta üretilir. Böylece müşterinin çıplak e-postası hiçbir zaman bir
  // vendor satırı tarafından tüketilmez; aynı kişi ileride o e-postayla
  // bağımsız bir kurumsal satıcı hesabı açmak isterse (registerVendor)
  // "e-posta zaten kayıtlı" hatasıyla karşılaşmaz. Gmail/Outlook gibi
  // sağlayıcılarda "+etiket" aynı gelen kutusuna düşer, bu yüzden
  // doğrulama/bildirim e-postaları müşteri hâlâ görür (bkz. aşağıdaki
  // sendVendorVerificationEmail).
  const [local, domain] = customer.email.split("@");
  const email = `${local}+ind${customerId}@${domain}`;

  // Bireysel satıcı hesabı, zaten doğrulanmış bir müşteri hesabının
  // ANINDA (bekleme olmadan) genişletilmiş hali - müşteri tarafında e-posta
  // zaten doğrulandığı için burada ikinci bir doğrulama e-postası
  // beklemek "tek tık, anında satışa başla" iş kuralını bozardı.
  // customer.passwordHash null olabilir (Google ile kayıt olmuş, hiç şifre
  // belirlememiş müşteri - bkz. db/schema/customers.ts googleId yorumu).
  // Satıcı hesabı yine de açılır; rastgele, kimsenin bilmediği bir hash
  // atanır - satıcı girişi müşteri girişinden ayrı bir akış olduğu için bu
  // hesaba "Şifremi Unuttum" ile kendi şifresini belirleyerek girer.
  const vendorPasswordHash = customer.passwordHash ?? (await bcrypt.hash(randomBytes(32).toString("hex"), SALT_ROUNDS));
  const vendor = await createIndividualVendor({
    storeName: input.storeName,
    storeSlug,
    email,
    passwordHash: vendorPasswordHash,
    fullName: customer.fullName,
    phone: customer.phone ?? undefined,
    customerId,
    taxId: input.taxId,
    legalAddress: input.legalAddress,
    vendorConsentAt: new Date(),
  });
  await markVendorEmailVerified(vendor.id);
  await notifyVendorActivated(vendor);
  return vendor;
}

export async function verifyVendorCredentials(input: VendorLoginInput) {
  const vendor = await findVendorByEmail(input.email);
  const valid = await bcrypt.compare(input.password, vendor?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (!vendor || !valid) throw new InvalidCredentialsError();

  if (vendor.status === "closed") {
    throw new VendorClosedError();
  }
  // bkz. mağaza denetimi VU-16 (politika varsayılanı): askıdaki satıcı panele
  // kısıtlı modda girer (bkz. plugins/vendor-access.ts); yasaklı/kapalı giremez.
  if (vendor.status === "banned") {
    if (await wasVendorEverApproved(vendor.id)) throw new VendorBannedError();
    throw new VendorApplicationRejectedError();
  }

  if (!vendor.emailVerifiedAt) throw new EmailNotVerifiedError();

  return vendor;
}

export async function verifyVendorEmailWithToken(token: string) {
  const vendor = await findVendorByValidEmailVerificationToken(hashVerificationToken(token));
  if (!vendor) throw new InvalidVerificationTokenError();
  await markVendorEmailVerified(vendor.id);
  return vendor;
}

export async function resendVendorVerificationEmail(email: string) {
  const vendor = await findVendorByEmail(email);
  if (!vendor || vendor.emailVerifiedAt) return;
  await sendVendorVerificationEmail(vendor);
}

// bkz. mağaza denetimi VU-4: bireysel satıcı panele MÜŞTERİ hesabıyla girer;
// vendor.passwordHash açılışta müşteriden bir kez kopyalanmış (Google ile
// kayıtlıysa rastgele) bir değerdir ve müşteri şifresini değiştirince/
// sıfırlayınca güncellenmez. Bu yüzden IBAN/banka değişikliğindeki "mevcut
// şifre" kontrolü bireysel satıcıda önce bağlı müşteri hesabının şifresine
// bakar, olmazsa satıcı hash'ine düşer. Kurumsal satıcılar değişmedi.
async function verifyBankChangePassword(
  vendor: NonNullable<Awaited<ReturnType<typeof findVendorById>>>,
  currentPassword: string | undefined,
): Promise<boolean> {
  const candidate = currentPassword ?? "";
  if (vendor.vendorType === "individual" && vendor.customerId) {
    const customer = await findCustomerById(vendor.customerId);
    if (customer && !customer.deletedAt && customer.passwordHash && (await bcrypt.compare(candidate, customer.passwordHash))) {
      return true;
    }
  }
  return bcrypt.compare(candidate, vendor.passwordHash);
}

// Banka değişikliği yeniden doğrulaması: şifresi olmayan (Google ile kayıtlı)
// bireysel satıcıda şifre yerine e-posta kodu kullanılır.
export type BankChangeAuthMethod = "password" | "email_otp";

export async function bankChangeAuthMethod(
  vendor: Pick<NonNullable<Awaited<ReturnType<typeof findVendorById>>>, "vendorType" | "customerId">,
): Promise<BankChangeAuthMethod> {
  if (vendor.vendorType !== "individual" || !vendor.customerId) return "password";
  const customer = await findCustomerById(vendor.customerId);
  return customer && !customer.deletedAt && !customer.passwordHash ? "email_otp" : "password";
}

// Kodu bağlı MÜŞTERİ e-postasına gönderir (bireysel satıcının kendi e-postası
// namespaced'dir, gerçek bir kutu değildir). Maskeli adresi döndürür.
export async function sendBankChangeOtp(vendorId: number, issue: (vendorId: number) => Promise<string>): Promise<string> {
  const vendor = await findVendorById(vendorId);
  if (!vendor || (await bankChangeAuthMethod(vendor)) !== "email_otp" || !vendor.customerId) throw new BankOtpNotApplicableError();
  const customer = await findCustomerById(vendor.customerId);
  if (!customer) throw new BankOtpNotApplicableError();
  const code = await issue(vendorId);
  await sendMail(
    customer.email,
    "Banka Hesabı Doğrulama Kodu - Gülüm Şalım",
    renderEmailLayout(
      "Banka hesabı değişikliği doğrulama kodunuz",
      emailHeading("Doğrulama Kodunuz")
        + `<p>Satıcı hesabınızdaki banka/IBAN değişikliği için doğrulama kodunuz:</p>`
        + `<p style="font-size:1.6rem;letter-spacing:6px"><strong>${escapeHtml(code)}</strong></p>`
        + `<p>Kod 10 dakika geçerlidir ve tek kullanımlıktır.</p>`
        + emailMuted("Bu işlemi siz başlatmadıysanız kodu kimseyle paylaşmayın ve destek ekibimize ulaşın."),
    ),
  );
  return maskEmail(customer.email);
}

export interface UpdateVendorAccountOptions {
  verifyEmailOtp?: (code: string) => Promise<boolean>;
}

export async function updateVendorAccount(vendorId: number, input: UpdateVendorProfileInput, options: UpdateVendorAccountOptions = {}) {
  const { currentPassword, newPassword, bankOwnershipConfirmed, emailOtp, ...rest } = input;
  const data: Record<string, unknown> = { ...rest };

  const vendor = await findVendorById(vendorId);
  if (!vendor) throw new Error("Satıcı bulunamadı");

  // bkz. mağaza denetimi VB-6: bireysel satıcı önce fullName'i başka birinin
  // adıyla değiştirip ardından o kişinin IBAN'ını "kendi adına" girebiliyordu;
  // kurumsal satıcı da onaydan sonra sözleşmedeki yasal adı/vergi no'yu
  // incelemesiz değiştirebiliyordu. Banka kontrollerinden ÖNCE çalışır.
  const identity = classifyLegalIdentityChanges(vendor, rest);
  if (identity.locked.length > 0) throw new VendorLegalIdentityLockedError(identity.locked);
  for (const field of identity.unchanged) delete data[field];
  if (typeof data.taxId === "string" && data.taxId !== "") assertValidChangedTaxId(vendor.vendorType, data.taxId);

  // Kayıtlı değer de normalize edilerek karşılaştırılır: 0104 öncesi boşluklu/
  // küçük harfle kaydedilmiş bir IBAN, form aynı hesabı (normalize) yeniden
  // gönderdiğinde "değişti" sayılıp yalnız telefon kaydında bile şifre
  // istemesin. Değişmeyen değer yine yazılır ve böylece normalize olur.
  const bankFieldsSupplied = rest.bankIban !== undefined || rest.bankAccountHolder !== undefined || rest.bankName !== undefined;
  const storedIban = normalizeIban(vendor.bankIban ?? "");
  const storedHolder = (vendor.bankAccountHolder ?? "").trim();
  const storedBankName = (vendor.bankName ?? "").trim();
  const bankChanged = bankFieldsSupplied && (
    (rest.bankIban === undefined ? storedIban : normalizeIban(rest.bankIban)) !== storedIban
    || (rest.bankAccountHolder?.trim() ?? storedHolder) !== storedHolder
    || (rest.bankName?.trim() ?? storedBankName) !== storedBankName
  );
  if (bankChanged && rest.bankIban && !isValidTurkishIban(rest.bankIban)) throw new InvalidIbanError();

  if (bankChanged) {
    if ((await bankChangeAuthMethod(vendor)) === "email_otp") {
      const valid = emailOtp ? ((await options.verifyEmailOtp?.(emailOtp)) ?? false) : false;
      if (!valid) throw new InvalidBankOtpError();
    } else {
      const valid = await verifyBankChangePassword(vendor, currentPassword);
      if (!valid) throw new WrongCurrentPasswordError();
    }
    if (bankOwnershipConfirmed !== true) throw new BankAccountConfirmationError();

    if (vendor.vendorType === "individual" && rest.bankAccountHolder) {
      const normalizeName = (value: string) => value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[ıİ]/g, "i")
        .toLocaleLowerCase("tr-TR")
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter((part) => part.length > 1);
      const holderParts = new Set(normalizeName(rest.bankAccountHolder));
      const legalNameParts = normalizeName(vendor.fullName);
      if (legalNameParts.length === 0 || !legalNameParts.every((part) => holderParts.has(part))) {
        throw new BankAccountOwnerMismatchError();
      }
    }
    data.bankAccountChangedAt = new Date();
  }

  if (newPassword) {
    const valid = await bcrypt.compare(currentPassword ?? "", vendor.passwordHash);
    if (!valid) throw new WrongCurrentPasswordError();
    data.passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  }

  const updated = await updateVendorProfile(vendorId, data);
  if (bankChanged) {
    const ibanLastFour = updated.bankIban?.slice(-4) ?? "silindi";
    createNotification(
      vendorId,
      "security",
      "Banka hesabınız güncellendi",
      `Ödeme hesabınız değiştirildi (IBAN sonu: ${ibanLastFour}). Bu işlem size ait değilse hemen destek ekibine ulaşın.`,
      "/satici/panel/ayarlar",
    ).catch(() => {});
    sendMail(
      updated.email,
      "Banka Hesabı Değişikliği - Gülüm Şalım",
      renderEmailLayout(
        "Banka hesabınız güncellendi",
        emailHeading("Banka Hesabınız Güncellendi")
          + `<p>Merhaba ${escapeHtml(updated.fullName)}, ödeme hesabınız değiştirildi (IBAN sonu: <strong>${escapeHtml(ibanLastFour)}</strong>).</p>`
          + `<p>Güvenliğiniz için yeni hesaba ödeme talepleri 24 saat sonra açılır.</p>`
          + emailMuted("Bu işlem size ait değilse hesabınızın şifresini değiştirip destek ekibimizle iletişime geçin."),
      ),
    ).catch(() => {});
  }
  return updated;
}

// bkz. kullanıcı isteği (2026-08-02): "satıcı üyelik iptali olacak" - hiç
// ürünü olmayan (dolayısıyla hiç siparişi de olamayan) satıcı kalıcı
// silinir (bkz. admin-vendors.repository.ts deleteVendorIfNoBusinessHistory, admin
// panelin kullandığı AYNI fonksiyon); ürünü olan satıcı "closed" durumuna
// alınır, ürünleri pasife düşer, vergi/muhasebe kayıtları korunur (bkz.
// vendor.repository.ts closeVendorAccount). Teslim edilmemiş/tamamlanmamış
// siparişi varsa (pending/processing/shipped) müşteri mağdur olmasın diye
// kapatma tamamen engellenir.
export async function closeVendorSelfAccount(vendorId: number): Promise<void> {
  const vendor = await findVendorById(vendorId);
  if (!vendor) throw new VendorNotFoundError();

  const openOrders = await countOpenOrderItemsForVendor(vendorId);
  if (openOrders > 0) throw new VendorHasOpenOrdersError();

  // bkz. mağaza denetimi VB-1: kapalı satıcı panele bir daha giremez - açık
  // iade talebi askıda kalır, çekilebilir bakiye de hiç ödenemezdi. Minimum
  // ödeme tutarının altındaki bakiye zaten çekilemediği için kapatmayı
  // engellemez (aksi halde hesap hiç kapatılamazdı). Ölçüt, ödeme talebinin
  // kullandığı ödenebilir tutardır: cüzdan eksi açık kesintiler (ceza, AI
  // bedeli; bkz. vendor-escrow.ts payable) - ham cüzdan 50 TL'yi geçse de
  // kesintiler düşülünce ödenemeyecek bakiye kapatmayı engellemez.
  if ((await countOpenRefundsForVendor(vendorId)) > 0) throw new VendorHasOpenRefundsError();
  const payableKurus = (toKurus(vendor.walletBalance) ?? 0n) - (toKurus(await openAdjustmentsTotal(vendorId)) ?? 0n);
  if (payableKurus >= MIN_WITHDRAWABLE_KURUS) throw new VendorHasWithdrawableBalanceError(formatKurus(payableKurus));

  const result = await deleteVendorIfNoBusinessHistory(vendorId);
  if (result.status === "deleted") {
    for (const url of result.mediaUrls) deleteObject(url).catch(() => {});
  } else {
    await closeVendorAccount(vendorId);
  }
}
