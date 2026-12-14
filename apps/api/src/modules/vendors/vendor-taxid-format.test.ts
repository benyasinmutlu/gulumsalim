import { describe, expect, it } from "vitest";
import { updateVendorProfileSchema } from "./vendor-auth.schemas";
import { assertValidChangedTaxId, InvalidTaxIdFormatError, InvalidTcknError } from "./vendor-auth.service";

// Canlıda 9 haneli vergi no ile kayıtlı bireysel satıcılar var; form bu değeri
// her kaydetmede geri gönderir. Şema reddederse ayarlar hiç kaydedilemez.
describe("vendor taxId on profile update", () => {
  it("schema accepts a legacy, non-conforming stored value so unchanged resends pass", () => {
    expect(updateVendorProfileSchema.safeParse({ taxId: "123456789" }).success).toBe(true);
  });

  it("a changed value must still be a 10/11/16-digit number", () => {
    expect(() => assertValidChangedTaxId("business", "123456789")).toThrow(InvalidTaxIdFormatError);
    expect(() => assertValidChangedTaxId("business", "abcdefghij")).toThrow(InvalidTaxIdFormatError);
    expect(() => assertValidChangedTaxId("business", "1234567890")).not.toThrow();
  });

  it("an individual must change to a valid TCKN", () => {
    expect(() => assertValidChangedTaxId("individual", "1234567890")).toThrow(InvalidTcknError);
    expect(() => assertValidChangedTaxId("individual", "12345678901")).toThrow(InvalidTcknError);
    expect(() => assertValidChangedTaxId("individual", "10000000146")).not.toThrow();
  });
});
