import { describe, expect, it } from "vitest";
import { externalHttpUrlSchema, isSocialPlatformUrl, normalizePublicLink, publicLinkUrlSchema } from "./public-url";

// bkz. mağaza denetimi VB-14.
describe("isSocialPlatformUrl", () => {
  it("accepts the platform's own domain and subdomains", () => {
    expect(isSocialPlatformUrl("instagram", "https://www.instagram.com/p/abc/")).toBe(true);
    expect(isSocialPlatformUrl("instagram", "https://instagram.com/reel/xyz")).toBe(true);
    expect(isSocialPlatformUrl("tiktok", "https://vm.tiktok.com/ZM123/")).toBe(true);
    expect(isSocialPlatformUrl("youtube", "https://youtu.be/dQw4w9WgXcQ")).toBe(true);
    expect(isSocialPlatformUrl("youtube", "https://m.youtube.com/watch?v=1")).toBe(true);
  });

  it("rejects other hosts, look-alike domains and cross-platform links", () => {
    expect(isSocialPlatformUrl("instagram", "https://evil.example/instagram.com")).toBe(false);
    expect(isSocialPlatformUrl("instagram", "https://instagram.com.evil.example/p/1")).toBe(false);
    expect(isSocialPlatformUrl("instagram", "https://notinstagram.com/p/1")).toBe(false);
    expect(isSocialPlatformUrl("tiktok", "https://www.instagram.com/p/abc/")).toBe(false);
    expect(isSocialPlatformUrl("youtube", "javascript:alert(1)")).toBe(false);
  });
});

describe("public URL security", () => {
  it("site içi ve HTTP(S) bağlantılarını normalize eder", () => {
    expect(normalizePublicLink(" /urunler?sort=new#liste ")).toBe("/urunler?sort=new#liste");
    expect(normalizePublicLink("https://example.com/kampanya")).toBe("https://example.com/kampanya");
  });

  it.each(["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "//evil.example/x", "/\\evil.example/x"])(
    "tehlikeli bağlantıyı reddeder: %s",
    (value) => expect(publicLinkUrlSchema.safeParse(value).success).toBe(false),
  );

  it("sosyal gönderide yalnız mutlak HTTP(S) URL kabul eder", () => {
    expect(externalHttpUrlSchema.safeParse("https://instagram.com/p/example").success).toBe(true);
    expect(externalHttpUrlSchema.safeParse("/urunler").success).toBe(false);
  });
});
