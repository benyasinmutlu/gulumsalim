import bcrypt from "bcryptjs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./vendor.repository", () => ({
  consumeVendorResetToken: vi.fn(),
  closeVendorAccount: vi.fn(),
  countOpenOrderItemsForVendor: vi.fn(),
  countOpenRefundsForVendor: vi.fn(),
  createIndividualVendor: vi.fn(),
  createVendor: vi.fn(),
  deleteVendor: vi.fn(),
  findVendorByCustomerId: vi.fn(),
  findVendorByEmail: vi.fn(),
  findVendorById: vi.fn(),
  findVendorBySlug: vi.fn(),
  findVendorByValidEmailVerificationToken: vi.fn(),
  markVendorEmailVerified: vi.fn(),
  setVendorEmailVerificationToken: vi.fn(),
  setVendorResetToken: vi.fn(),
  updateVendorProfile: vi.fn(),
  wasVendorEverApproved: vi.fn(),
}));
vi.mock("./vendor-adjustments", () => ({ openAdjustmentsTotal: vi.fn() }));
vi.mock("../auth/auth.repository", () => ({ findCustomerById: vi.fn() }));
vi.mock("../admin/admin-vendors.repository", () => ({ deleteVendorIfNoBusinessHistory: vi.fn() }));
vi.mock("../homepage-sections/homepage-sections.repository", () => ({ isSeoSlugTaken: vi.fn() }));
vi.mock("../notifications/vendor-activation-notification.service", () => ({ notifyVendorActivated: vi.fn() }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn(() => Promise.resolve()) }));
vi.mock("../../lib/storage", () => ({ deleteObject: vi.fn() }));
vi.mock("../../lib/mailer", () => ({
  emailButton: vi.fn(() => ""),
  emailHeading: vi.fn(() => ""),
  emailMuted: vi.fn(() => ""),
  escapeHtml: (value: string) => value,
  renderEmailLayout: vi.fn(() => ""),
  sendMail: vi.fn(() => Promise.resolve()),
}));

import { findCustomerById } from "../auth/auth.repository";
import { deleteVendorIfNoBusinessHistory } from "../admin/admin-vendors.repository";
import {
  closeVendorAccount,
  countOpenOrderItemsForVendor,
  countOpenRefundsForVendor,
  findVendorById,
  updateVendorProfile,
  wasVendorEverApproved,
} from "./vendor.repository";
import { openAdjustmentsTotal } from "./vendor-adjustments";
import {
  bankChangeAuthMethod,
  BankOtpNotApplicableError,
  closeVendorSelfAccount,
  InvalidBankOtpError,
  InvalidIbanError,
  sendBankChangeOtp,
  InvalidTcknError,
  lockedLegalIdentityFields,
  updateVendorAccount,
  VendorApplicationRejectedError,
  VendorBannedError,
  VendorHasWithdrawableBalanceError,
  VendorLegalIdentityLockedError,
  verifyVendorCredentials,
  WrongCurrentPasswordError,
} from "./vendor-auth.service";
import { findVendorByEmail } from "./vendor.repository";

let customerHash = "";
let vendorHash = "";

const bankChange = {
  bankIban: "TR330006100519786457841326",
  bankAccountHolder: "Ayşe Yılmaz",
  bankOwnershipConfirmed: true,
};

function vendor(overrides: Record<string, unknown>) {
  return {
    id: 5,
    vendorType: "individual",
    customerId: 9,
    fullName: "Ayşe Yılmaz",
    email: "ayse+ind9@example.com",
    passwordHash: vendorHash,
    bankIban: null,
    bankAccountHolder: null,
    bankName: null,
    ...overrides,
  };
}

beforeAll(async () => {
  customerHash = await bcrypt.hash("musteri-sifre", 4);
  vendorHash = await bcrypt.hash("eski-kopya-sifre", 4);
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateVendorProfile).mockImplementation(async (_id, data) => ({ ...vendor({}), ...data }) as never);
  vi.mocked(findCustomerById).mockResolvedValue({ id: 9, passwordHash: customerHash, deletedAt: null } as never);
});

// bkz. mağaza denetimi VU-4.
describe("updateVendorAccount bank change re-auth", () => {
  it("accepts the linked customer's current password for an individual seller", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({}) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "musteri-sifre" })).resolves.toBeTruthy();
    expect(updateVendorProfile).toHaveBeenCalledOnce();
  });

  it("still accepts the vendor password as a fallback", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({}) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "eski-kopya-sifre" })).resolves.toBeTruthy();
  });

  it("rejects a wrong password", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({}) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "yanlis" })).rejects.toBeInstanceOf(WrongCurrentPasswordError);
    expect(updateVendorProfile).not.toHaveBeenCalled();
  });

  it("does not consult a customer account for corporate vendors", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({ vendorType: "business", customerId: 9 }) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "musteri-sifre" })).rejects.toBeInstanceOf(WrongCurrentPasswordError);
    expect(findCustomerById).not.toHaveBeenCalled();
  });
});

// Google ile kayıtlı (şifresiz) bireysel satıcı: banka değişikliği e-posta koduyla.
describe("updateVendorAccount bank change via e-mail OTP", () => {
  beforeEach(() => {
    vi.mocked(findCustomerById).mockResolvedValue({ id: 9, email: "ayse@gmail.com", passwordHash: null, deletedAt: null } as never);
    vi.mocked(findVendorById).mockResolvedValue(vendor({}) as never);
  });

  it("uses e-mail OTP for a password-less linked customer", async () => {
    await expect(bankChangeAuthMethod(vendor({}) as never)).resolves.toBe("email_otp");
    await expect(bankChangeAuthMethod(vendor({ vendorType: "business" }) as never)).resolves.toBe("password");
  });

  it("accepts a valid code and rejects a missing or wrong one", async () => {
    const verifyEmailOtp = vi.fn(async (code: string) => code === "123456");
    await expect(updateVendorAccount(5, { ...bankChange, emailOtp: "123456" }, { verifyEmailOtp })).resolves.toBeTruthy();
    await expect(updateVendorAccount(5, { ...bankChange, emailOtp: "000000" }, { verifyEmailOtp })).rejects.toBeInstanceOf(InvalidBankOtpError);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "eski-kopya-sifre" }, { verifyEmailOtp })).rejects.toBeInstanceOf(InvalidBankOtpError);
    expect(updateVendorProfile).toHaveBeenCalledOnce();
  });

  it("does not let a code replace the password for accounts that have one", async () => {
    vi.mocked(findCustomerById).mockResolvedValue({ id: 9, passwordHash: customerHash, deletedAt: null } as never);
    const verifyEmailOtp = vi.fn(async () => true);
    await expect(updateVendorAccount(5, { ...bankChange, emailOtp: "123456" }, { verifyEmailOtp })).rejects.toBeInstanceOf(WrongCurrentPasswordError);
    expect(verifyEmailOtp).not.toHaveBeenCalled();
  });

  it("sends the code to the linked customer e-mail and refuses for password accounts", async () => {
    const issue = vi.fn(async () => "123456");
    await expect(sendBankChangeOtp(5, issue)).resolves.toBe("ay***@gmail.com");
    vi.mocked(findCustomerById).mockResolvedValue({ id: 9, passwordHash: customerHash, deletedAt: null } as never);
    await expect(sendBankChangeOtp(5, issue)).rejects.toBeInstanceOf(BankOtpNotApplicableError);
    expect(issue).toHaveBeenCalledOnce();
  });
});

// bkz. mağaza denetimi VU-16.
describe("verifyVendorCredentials account status", () => {
  it("lets a suspended vendor into the restricted panel but keeps banned vendors out", async () => {
    vi.mocked(findVendorByEmail).mockResolvedValue(vendor({ status: "suspended", passwordHash: vendorHash, emailVerifiedAt: new Date() }) as never);
    await expect(verifyVendorCredentials({ email: "a@example.com", password: "eski-kopya-sifre" })).resolves.toMatchObject({ status: "suspended" });

    vi.mocked(findVendorByEmail).mockResolvedValue(vendor({ status: "banned", passwordHash: vendorHash, emailVerifiedAt: new Date() }) as never);
    vi.mocked(wasVendorEverApproved).mockResolvedValue(true);
    await expect(verifyVendorCredentials({ email: "a@example.com", password: "eski-kopya-sifre" })).rejects.toBeInstanceOf(VendorBannedError);
  });

  // Bekleyen başvuru admin panelinde "Yasakla" ile reddedilir (ayrı bir durum
  // yok); hiç onaylanmamış hesaba "yasaklandı" yerine "başvurunuz onaylanmadı".
  it("tells a never-approved banned account that its application was rejected", async () => {
    vi.mocked(findVendorByEmail).mockResolvedValue(vendor({ status: "banned", passwordHash: vendorHash, emailVerifiedAt: new Date() }) as never);
    vi.mocked(wasVendorEverApproved).mockResolvedValue(false);
    await expect(verifyVendorCredentials({ email: "a@example.com", password: "eski-kopya-sifre" })).rejects.toBeInstanceOf(VendorApplicationRejectedError);
    expect(wasVendorEverApproved).toHaveBeenCalledWith(5);
  });

  it("still hides the status behind invalid credentials for a wrong password", async () => {
    vi.mocked(findVendorByEmail).mockResolvedValue(vendor({ status: "suspended", passwordHash: vendorHash }) as never);
    await expect(verifyVendorCredentials({ email: "a@example.com", password: "yanlis" })).rejects.toThrow();
  });
});

// bkz. mağaza denetimi VB-6.
describe("updateVendorAccount legal identity lock", () => {
  const activeIndividual = {
    status: "active",
    storeName: "ayse-dolap",
    taxId: "10000000146",
    legalAddress: "Örnek Mah. Örnek Sok. No:1 Kadıköy İstanbul",
  };
  const activeBusiness = {
    vendorType: "business",
    customerId: null,
    status: "active",
    storeName: "Örnek Butik Ltd. Şti.",
    fullName: "Yetkili Kişi",
    taxId: "1234567890",
    legalAddress: "Ticaret Mah. Ana Cad. No:5 Şişli İstanbul",
  };

  it("blocks the rename-then-IBAN bypass for an approved individual seller", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor(activeIndividual) as never);
    const attempt = updateVendorAccount(5, {
      fullName: "Mehmet Kaya",
      bankIban: bankChange.bankIban,
      bankAccountHolder: "Mehmet Kaya",
      bankOwnershipConfirmed: true,
      currentPassword: "musteri-sifre",
    });
    await expect(attempt).rejects.toBeInstanceOf(VendorLegalIdentityLockedError);
    await expect(attempt).rejects.toMatchObject({ fields: ["fullName"] });
    expect(updateVendorProfile).not.toHaveBeenCalled();
  });

  it("treats a resent identical value (case/whitespace) as unchanged and does not write it", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor(activeIndividual) as never);
    await updateVendorAccount(5, {
      fullName: "Ayşe Yılmaz",
      taxId: "10000000146",
      legalAddress: "  Örnek Mah.  Örnek Sok. No:1 Kadıköy İstanbul ",
      phone: "05551112233",
    });
    expect(updateVendorProfile).toHaveBeenCalledWith(5, { phone: "05551112233" });
  });

  it("locks the contract legal name (storeName) only for business sellers", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor(activeBusiness) as never);
    await expect(updateVendorAccount(5, { storeName: "Başka Unvan A.Ş." })).rejects.toBeInstanceOf(VendorLegalIdentityLockedError);
    await expect(updateVendorAccount(5, { fullName: "Yeni Yetkili" })).resolves.toBeTruthy();

    vi.mocked(findVendorById).mockResolvedValue(vendor(activeIndividual) as never);
    await expect(updateVendorAccount(5, { storeName: "yeni-kullanici-adi" })).resolves.toBeTruthy();
  });

  it("lets a pending application edit identity fields and an approved seller fill an empty one", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({ ...activeBusiness, status: "pending" }) as never);
    await expect(updateVendorAccount(5, { taxId: "9876543210", storeName: "Yeni Unvan" })).resolves.toBeTruthy();

    vi.mocked(findVendorById).mockResolvedValue(vendor({ ...activeBusiness, legalAddress: null }) as never);
    await expect(updateVendorAccount(5, { legalAddress: "Yeni Mah. Yeni Sok. No:2 Beşiktaş İstanbul" })).resolves.toBeTruthy();
  });

  it("validates a changed tax id: individual must be a checksum-valid TCKN", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({ ...activeIndividual, taxId: null }) as never);
    await expect(updateVendorAccount(5, { taxId: "1234567890" })).rejects.toBeInstanceOf(InvalidTcknError);
    await expect(updateVendorAccount(5, { taxId: "12345678901" })).rejects.toBeInstanceOf(InvalidTcknError);
    await expect(updateVendorAccount(5, { taxId: "12345678950" })).resolves.toBeTruthy();

    vi.mocked(findVendorById).mockResolvedValue(vendor({ ...activeBusiness, status: "pending" }) as never);
    await expect(updateVendorAccount(5, { taxId: "12345678901" })).rejects.toBeInstanceOf(InvalidTcknError);
    await expect(updateVendorAccount(5, { taxId: "1234567890123456" })).resolves.toBeTruthy();
  });

  it("reports which filled fields are locked for the panel", () => {
    expect(lockedLegalIdentityFields(vendor(activeIndividual) as never)).toEqual(["fullName", "taxId", "legalAddress"]);
    expect(lockedLegalIdentityFields(vendor({ ...activeBusiness, legalAddress: "" }) as never)).toEqual(["storeName", "taxId"]);
    expect(lockedLegalIdentityFields(vendor({ ...activeBusiness, status: "pending" }) as never)).toEqual([]);
  });
});

// 0104 öncesi kaydedilmiş, normalize edilmemiş IBAN (boşluklu/küçük harf):
// form aynı hesabı normalize hâliyle yeniden gönderir; bu "değişiklik"
// sayılıp yalnız telefon kaydında bile şifre istenmemeli.
describe("updateVendorAccount with a legacy (non-normalized) stored IBAN", () => {
  const legacy = { bankIban: "tr33 0006 1005 1978 6457 8413 26 ", bankAccountHolder: "Ayşe Yılmaz ", bankName: "Ziraat " };

  it("saves a phone-only change without re-auth and normalizes the stored IBAN silently", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor(legacy) as never);
    await expect(updateVendorAccount(5, {
      phone: "05321234567",
      bankIban: "TR330006100519786457841326",
      bankAccountHolder: "Ayşe Yılmaz",
      bankName: "Ziraat",
    })).resolves.toBeTruthy();
    const written = vi.mocked(updateVendorProfile).mock.calls[0]![1] as Record<string, unknown>;
    expect(written).toMatchObject({ phone: "05321234567", bankIban: "TR330006100519786457841326" });
    // Güvenlik beklemesi başlamaz: hesap değişmedi.
    expect(written.bankAccountChangedAt).toBeUndefined();
  });

  it("still requires re-auth when the account really changes", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor(legacy) as never);
    await expect(updateVendorAccount(5, {
      bankIban: "TR280001009999901234567890",
      bankAccountHolder: "Ayşe Yılmaz",
      bankOwnershipConfirmed: true,
    })).rejects.toBeInstanceOf(WrongCurrentPasswordError);
    expect(updateVendorProfile).not.toHaveBeenCalled();
  });

  it("rejects a changed IBAN that fails the checksum before asking for re-auth", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor(legacy) as never);
    await expect(updateVendorAccount(5, {
      bankIban: "TR330006100519786457841327",
      bankAccountHolder: "Ayşe Yılmaz",
      currentPassword: "musteri-sifre",
      bankOwnershipConfirmed: true,
    })).rejects.toBeInstanceOf(InvalidIbanError);
    expect(updateVendorProfile).not.toHaveBeenCalled();
  });

  it("does not block unrelated saves when an old stored IBAN is malformed", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({ bankIban: "TR12 3456", bankAccountHolder: "Ayşe Yılmaz" }) as never);
    await expect(updateVendorAccount(5, { phone: "05321234567", bankIban: "TR123456", bankAccountHolder: "Ayşe Yılmaz" })).resolves.toBeTruthy();
  });
});

// Hesap kapatma, ödeme mantığının kullandığı ödenebilir tutara (cüzdan - açık
// kesintiler) bakar; ham cüzdana değil.
describe("closeVendorSelfAccount withdrawable balance", () => {
  beforeEach(() => {
    vi.mocked(countOpenOrderItemsForVendor).mockResolvedValue(0);
    vi.mocked(countOpenRefundsForVendor).mockResolvedValue(0);
    vi.mocked(deleteVendorIfNoBusinessHistory).mockResolvedValue({ status: "has_business_history" } as never);
  });

  it("closes when open deductions bring the payable amount under 50 TL", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({ walletBalance: "80.00" }) as never);
    vi.mocked(openAdjustmentsTotal).mockResolvedValue("40.00");
    await expect(closeVendorSelfAccount(5)).resolves.toBeUndefined();
    expect(closeVendorAccount).toHaveBeenCalledWith(5);
  });

  it("blocks when the payable amount is at least 50 TL and reports it", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({ walletBalance: "80.00" }) as never);
    vi.mocked(openAdjustmentsTotal).mockResolvedValue("20.00");
    await expect(closeVendorSelfAccount(5)).rejects.toMatchObject({ constructor: VendorHasWithdrawableBalanceError, payable: "60.00" });
    expect(closeVendorAccount).not.toHaveBeenCalled();
  });
});
