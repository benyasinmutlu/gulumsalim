import { describe, expect, it } from "vitest";
import { becomeIndividualSellerSchema, updateVendorProfileSchema, vendorRegisterSchema } from "./vendor-auth.schemas";

const base = {
  storeName: "Test Mağaza", storeSlug: "test-magaza", email: "MAGAZA@EXAMPLE.COM", password: "guvenli123",
  fullName: "Ayşe Test", phone: "0532 123 45 67", legalAddress: "Uzun ve geçerli bir açık adres", consentAccepted: true,
};

describe("vendor auth schemas", () => {
  it.each(["1234567890", "12345678950", "1234567890123456"])("accepts a supported corporate tax identity: %s", (taxId) => {
    expect(vendorRegisterSchema.parse({ ...base, taxId }).email).toBe("magaza@example.com");
  });

  it("rejects free-form corporate tax identity and non-11-digit individual TCKN", () => {
    expect(vendorRegisterSchema.safeParse({ ...base, taxId: "abcde" }).success).toBe(false);
    expect(becomeIndividualSellerSchema.safeParse({ taxId: "1234567890", legalAddress: base.legalAddress, consentAccepted: true }).success).toBe(false);
  });

  // bkz. mağaza denetimi VB-6.
  it("rejects an 11-digit number that fails the TCKN checksum on registration", () => {
    expect(vendorRegisterSchema.safeParse({ ...base, taxId: "12345678901" }).success).toBe(false);
    const individual = { storeName: "Ayşe Dolap", legalAddress: base.legalAddress, consentAccepted: true };
    expect(becomeIndividualSellerSchema.safeParse({ ...individual, taxId: "12345678901" }).success).toBe(false);
    expect(becomeIndividualSellerSchema.safeParse({ ...individual, taxId: "10000000146" }).success).toBe(true);
  });

  it("keeps profile updates format-only so a legacy stored value can be resent", () => {
    expect(updateVendorProfileSchema.safeParse({ taxId: "12345678901" }).success).toBe(true);
    // Canlıda 9 haneli eski kayıtlar var; biçim artık yalnız DEĞİŞEN değerde
    // servis katmanında kontrol edilir (bkz. vendor-taxid-format.test.ts).
    expect(updateVendorProfileSchema.safeParse({ taxId: "123456789" }).success).toBe(true);
  });
});

// bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): satıcının operasyonel
// kargo gönderim adresi - customerAddresses (customers.ts) ile aynı doğrulama
// standardı (min uzunluklar), legalAddress'ten bağımsız, opsiyonel.
describe("updateVendorProfileSchema - shipping address", () => {
  const validShipping = {
    shippingContactName: "Ayşe Test",
    shippingContactPhone: "05551234567",
    shippingCity: "İstanbul",
    shippingDistrict: "Kadıköy",
    shippingAddressLine: "Örnek Mahallesi, Örnek Sokak No:1",
  };

  it("accepts a valid shipping address", () => {
    expect(updateVendorProfileSchema.safeParse(validShipping).success).toBe(true);
  });

  it("allows omitting the shipping address entirely (unrelated to legalAddress)", () => {
    expect(updateVendorProfileSchema.safeParse({}).success).toBe(true);
  });

  it("rejects an empty city or district", () => {
    expect(updateVendorProfileSchema.safeParse({ ...validShipping, shippingCity: "" }).success).toBe(false);
    expect(updateVendorProfileSchema.safeParse({ ...validShipping, shippingDistrict: "" }).success).toBe(false);
  });

  it("rejects a too-short address line", () => {
    expect(updateVendorProfileSchema.safeParse({ ...validShipping, shippingAddressLine: "kısa" }).success).toBe(false);
  });

  it("rejects a too-short phone number", () => {
    expect(updateVendorProfileSchema.safeParse({ ...validShipping, shippingContactPhone: "123" }).success).toBe(false);
  });
});

// bkz. güvenlik denetimi C1: logo/kapak yalnızca yükleme uçlarından yazılır.
describe("updateVendorProfileSchema - media fields", () => {
  it("drops client-supplied logo and coverImage URLs", () => {
    const parsed = updateVendorProfileSchema.parse({
      storeName: "Test Mağaza",
      logo: "/uploads/products/12/victim.webp",
      coverImage: "/uploads/products/12/victim-2.webp",
    });
    expect(parsed).toEqual({ storeName: "Test Mağaza" });
  });
});

// bkz. mağaza denetimi VB-13.
describe("updateVendorProfileSchema - length limits", () => {
  it("rejects an over-long storeName or phone", () => {
    expect(updateVendorProfileSchema.safeParse({ storeName: "a".repeat(121) }).success).toBe(false);
    expect(updateVendorProfileSchema.safeParse({ phone: "5".repeat(31) }).success).toBe(false);
    expect(updateVendorProfileSchema.safeParse({ storeName: "a".repeat(120), phone: "0555 555 55 55" }).success).toBe(true);
  });
});

// c6fa6c1 regresyonu: emailOtp deseni ters eğik çizgisini kaybetmişti
// (/^d{6}$/ yalnız "dddddd" kabul ediyordu) - Google ile kayıtlı bireysel
// satıcı IBAN ekleyemiyor, dolayısıyla hiç ödeme alamıyordu. Önceki testler
// servisi doğrudan çağırdığı için şemayı hiç denemiyordu.
describe("updateVendorProfileSchema - bank change e-mail OTP", () => {
  it.each(["123456", "000000", " 987654 "])("accepts a 6-digit code %j", (code) => {
    expect(updateVendorProfileSchema.parse({ emailOtp: code }).emailOtp).toBe(code.trim());
  });

  it.each(["dddddd", "12345", "1234567", "12a456", "１２３４５６", ""])("rejects %j", (code) => {
    expect(updateVendorProfileSchema.safeParse({ emailOtp: code }).success).toBe(false);
  });
});

// Kayıtlı IBAN değişmeden yeniden gönderildiğinde şema reddetmez; biçim/sağlama
// yalnız DEĞİŞEN IBAN'da servis katmanında kontrol edilir (InvalidIbanError).
describe("updateVendorProfileSchema - IBAN", () => {
  it("normalizes spaces and case", () => {
    expect(updateVendorProfileSchema.parse({ bankIban: "tr33 0006 1005 1978 6457 8413 26", bankAccountHolder: "Ayşe Test" }).bankIban)
      .toBe("TR330006100519786457841326");
  });

  it("does not reject a resent legacy value at schema level", () => {
    expect(updateVendorProfileSchema.safeParse({ bankIban: "TR12 3456", bankAccountHolder: "Ayşe Test" }).success).toBe(true);
  });
});

// Admin onayı telefonsuz yapılamadığı için (admin-vendors.service.ts
// assertVendorReadyToSell) kayıtta telefon zorunlu ve Türkiye biçiminde.
describe("vendorRegisterSchema - phone", () => {
  const withoutPhone = { ...base, taxId: "1234567890" } as Record<string, unknown>;
  delete withoutPhone.phone;

  it("requires a phone number", () => {
    const result = vendorRegisterSchema.safeParse(withoutPhone);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("Telefon numarası giriniz");
  });

  it.each([
    ["0532 123 45 67", "05321234567"],
    ["+90 (212) 123-45-67", "02121234567"],
    ["5321234567", "05321234567"],
  ])("accepts and normalizes %s", (phone, expected) => {
    expect(vendorRegisterSchema.parse({ ...withoutPhone, phone }).phone).toBe(expected);
  });

  it.each(["", "12345", "0612 123 45 67", "abcdefghij"])("rejects %j", (phone) => {
    expect(vendorRegisterSchema.safeParse({ ...withoutPhone, phone }).success).toBe(false);
  });
});
