import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// bkz. satın alma denetimi PF-11: Referrer-Policy yalnız nginx'teydi. Web
// paketinde test koşucusu yok; başlığın uygulamada da gönderildiği ve token
// taşıyan sonuç sayfasının daha sıkı politikasını koruduğu burada doğrulanır.
const webRoot = fileURLToPath(new URL("../../../web/", import.meta.url));

describe("web Referrer-Policy", () => {
  it("sends strict-origin-when-cross-origin on every Next route", () => {
    const config = readFileSync(`${webRoot}next.config.ts`, "utf8");
    expect(config).toMatch(/async headers\(\)/);
    expect(config).toMatch(/source: "\/:path\*"/);
    expect(config).toMatch(/key: "Referrer-Policy", value: "strict-origin-when-cross-origin"/);
  });

  it("keeps no-referrer on the order result page that carries the access token", () => {
    const page = readFileSync(`${webRoot}src/app/(site)/siparis-sonucu/page.tsx`, "utf8");
    expect(page).toMatch(/referrer: "no-referrer"/);
  });
});
