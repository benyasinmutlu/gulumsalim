import { describe, expect, it } from "vitest";
import { createPromoBannerQuerySchema, updatePromoBannerSchema } from "./admin-content.schemas";

// bkz. mağaza denetimi VU-12 / VB-12 / VB-13.
describe("promo banner schemas", () => {
  it("accepts hex colours from the panel colour picker", () => {
    for (const textColor of ["#fff", "#FFFFFF", "#ffffff80", "#abcd"]) {
      expect(updatePromoBannerSchema.safeParse({ textColor }).success).toBe(true);
    }
    expect(updatePromoBannerSchema.safeParse({ textColor: null }).success).toBe(true);
  });

  it("rejects CSS declaration injection and non-hex colours", () => {
    for (const textColor of ["#fff;position:fixed;inset:0", "red", "url(https://evil.example)", "#12345", "#ggg"]) {
      expect(updatePromoBannerSchema.safeParse({ textColor }).success).toBe(false);
      expect(createPromoBannerQuerySchema.safeParse({ title: "Kampanya", textColor }).success).toBe(false);
    }
  });

  it("bounds rotateSeconds and sortOrder to safe integer ranges", () => {
    expect(updatePromoBannerSchema.safeParse({ rotateSeconds: "3600" }).success).toBe(true);
    expect(updatePromoBannerSchema.safeParse({ rotateSeconds: "3601" }).success).toBe(false);
    expect(updatePromoBannerSchema.safeParse({ sortOrder: 2 ** 31 }).success).toBe(false);
  });

  it("limits banner text lengths", () => {
    expect(createPromoBannerQuerySchema.safeParse({ title: "a".repeat(201) }).success).toBe(false);
    expect(updatePromoBannerSchema.safeParse({ buttonText: "a".repeat(81) }).success).toBe(false);
  });
});
