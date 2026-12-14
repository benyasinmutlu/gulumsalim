import { describe, expect, it } from "vitest";
import { escapeHtml } from "./escape-html";

// bkz. güvenlik denetimi M1.
describe("escapeHtml", () => {
  it("escapes every character that can open a tag or break out of an attribute", () => {
    expect(escapeHtml(`<a href="https://evil.example" onclick='x()'>Tom & Jerry</a>`)).toBe(
      "&lt;a href=&quot;https://evil.example&quot; onclick=&#39;x()&#39;&gt;Tom &amp; Jerry&lt;/a&gt;",
    );
  });

  it("leaves Turkish text and emoji untouched", () => {
    expect(escapeHtml("Gülüm Şalım İpek Şal 🌸")).toBe("Gülüm Şalım İpek Şal 🌸");
  });

  it("accepts numbers and empty values", () => {
    expect(escapeHtml(42)).toBe("42");
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
  });
});
