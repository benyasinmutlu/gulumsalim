import { describe, expect, it } from "vitest";
import { becomeIndividualSellerSchema, updateVendorProfileSchema, vendorRegisterSchema } from "./vendor-auth.schemas";

const base = {
  storeName: "Test Mağaza", storeSlug: "test-magaza", email: "MAGAZA@EXAMPLE.COM", password: "guvenli123",
  fullName: "Ayşe Test", legalAddress: "Uzun ve geçerli bir açık adres", consentAccepted: true,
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
