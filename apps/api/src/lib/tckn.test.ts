import { describe, expect, it } from "vitest";
import { isAcceptableVendorTaxId, isValidTckn } from "./tckn";

describe("isValidTckn", () => {
  it("accepts numbers that satisfy both check digits", () => {
    expect(isValidTckn("10000000146")).toBe(true);
    expect(isValidTckn("12345678950")).toBe(true);
  });

  it("rejects a wrong 10th or 11th digit", () => {
    expect(isValidTckn("10000000156")).toBe(false);
    expect(isValidTckn("10000000147")).toBe(false);
    expect(isValidTckn("12345678901")).toBe(false);
  });

  it("rejects a leading zero, wrong length and non-digits", () => {
    expect(isValidTckn("01234567890")).toBe(false);
    expect(isValidTckn("1000000014")).toBe(false);
    expect(isValidTckn("100000001460")).toBe(false);
    expect(isValidTckn("1000000014a")).toBe(false);
    expect(isValidTckn("")).toBe(false);
  });
});

describe("isAcceptableVendorTaxId", () => {
  it("requires a valid TCKN for individual sellers", () => {
    expect(isAcceptableVendorTaxId("individual", "10000000146")).toBe(true);
    expect(isAcceptableVendorTaxId("individual", "1234567890")).toBe(false);
    expect(isAcceptableVendorTaxId("individual", "12345678901")).toBe(false);
  });

  it("accepts VKN and MERSİS for business sellers but checks an 11-digit TCKN", () => {
    expect(isAcceptableVendorTaxId("business", "1234567890")).toBe(true);
    expect(isAcceptableVendorTaxId("business", "1234567890123456")).toBe(true);
    expect(isAcceptableVendorTaxId("business", "12345678901")).toBe(false);
    expect(isAcceptableVendorTaxId("business", "12345678950")).toBe(true);
  });
});
