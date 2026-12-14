import { describe, expect, it } from "vitest";
import { env } from "../config/env";
import { emailButton, emailHeading, emailProductRow, renderEmailLayout } from "./mailer";

const payload = `<a href="https://evil.example">Hesabınız askıya alındı</a>`;

// bkz. güvenlik denetimi M1: e-posta yardımcıları düz metin alır ve kaçışlar.
describe("email design helpers", () => {
  it("escapes product names and meta text supplied by vendors", () => {
    const html = emailProductRow({ image: null, name: payload, meta: `<img src=x onerror=alert(1)> · 1 adet`, priceHtml: "<strong>10 ₺</strong>" });
    expect(html).not.toContain("<a href=\"https://evil.example\"");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;a href=&quot;https://evil.example&quot;&gt;");
    // priceHtml bilerek HTML'dir (sunucuda biçimlenen tutar)
    expect(html).toContain("<strong>10 ₺</strong>");
  });

  it("only links product images and pages over http(s) or site-relative paths", () => {
    const html = emailProductRow({ image: "javascript:alert(1)", name: "Şal", meta: "1 adet", priceHtml: "", href: "javascript:alert(1)" });
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<img");

    const ok = emailProductRow({ image: "/uploads/products/1/a.webp", name: "Şal", meta: "1 adet", priceHtml: "", href: "/urun/sal\"onmouseover=\"x" });
    expect(ok).toContain(`src="${env.SITE_URL}/uploads/products/1/a.webp"`);
    expect(ok).toContain(`href="${env.SITE_URL}/urun/sal&quot;onmouseover=&quot;x"`);
    expect(emailProductRow({ image: "//evil.example/a.png", name: "Şal", meta: "", priceHtml: "" })).not.toContain("evil.example");
  });

  it("escapes button labels and attribute-escapes the link", () => {
    const html = emailButton(`${env.SITE_URL}/siparis?order=GS1&access=a"b`, "<b>Tıkla</b>");
    expect(html).toContain(`href="${env.SITE_URL}/siparis?order=GS1&amp;access=a&quot;b"`);
    expect(html).toContain("&lt;b&gt;Tıkla&lt;/b&gt;");
    expect(emailButton("javascript:alert(1)", "Git")).toContain(`href="${env.SITE_URL}"`);
  });

  it("escapes headings and the hidden preheader", () => {
    expect(emailHeading(payload)).not.toContain("<a ");
    const layout = renderEmailLayout(payload, "<p>gövde</p>");
    expect(layout).not.toContain(payload);
    expect(layout).toContain("<p>gövde</p>");
  });
});
