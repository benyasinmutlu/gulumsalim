import { describe, expect, it } from "vitest";
import { DEFAULT_SERVICE_INVOICE_TEMPLATE, parseMikroTemplateJson, renderMikroTemplate, validateMikroTemplate, type MikroTemplateValues } from "./mikro.template";

const values: MikroTemplateValues = {
  ref: "GS-K-55",
  aciklama: "Komisyon",
  tarih: "14.12.2026",
  tarihIso: "2026-12-14",
  seri: "GS",
  cariKod: "GS.S.7",
  hizmetKod: "HZM-KOM",
  araToplam: 83.33,
  kdvTutari: 16.67,
  toplam: 100,
  kdvOrani: 20,
  kdvPntr: 4,
};

describe("Mikro şablonu", () => {
  it("accepts the built-in template and renders typed values", () => {
    expect(validateMikroTemplate(DEFAULT_SERVICE_INVOICE_TEMPLATE)).toBeTruthy();
    const body = renderMikroTemplate(DEFAULT_SERVICE_INVOICE_TEMPLATE, values) as { Mikro: { evraklar: Record<string, unknown>[] } };
    const evrak = body.Mikro.evraklar[0]!;
    expect(evrak).toMatchObject({ cha_tarihi: "14.12.2026", cha_kod: "GS.S.7", cha_kasa_hizkod: "HZM-KOM", cha_aratoplam: 83.33, cha_vergipntr: 4, cha_aciklama: "GS-K-55", cha_evrakno_seri: "GS" });
    // Sayı yerleşimleri sayı olarak kalır, şablon nesnesi değişmez.
    expect(typeof evrak.cha_aratoplam).toBe("number");
    expect((DEFAULT_SERVICE_INVOICE_TEMPLATE.body as { Mikro: { evraklar: Record<string, unknown>[] } }).Mikro.evraklar[0]!.cha_kod).toBe("{{cariKod}}");
  });

  it("interpolates placeholders inside longer strings", () => {
    const template = validateMikroTemplate({ endpoint: "/api/APIMethods/FaturaKaydetV3", body: { Mikro: { evraklar: [{ cha_aciklama: "{{ref}}", not: "Tutar {{toplam}} TL" }] } } });
    const body = renderMikroTemplate(template, values) as { Mikro: { evraklar: Record<string, unknown>[] } };
    expect(body.Mikro.evraklar[0]!.not).toBe("Tutar 100 TL");
  });

  it("rejects unknown placeholders, a missing {{ref}} in cha_aciklama, credentials and bad endpoints", () => {
    expect(() => validateMikroTemplate({ endpoint: "/api/APIMethods/FaturaKaydetV3", body: { Mikro: { evraklar: [{ cha_aciklama: "{{ref}}", x: "{{tutar}}" }] } } })).toThrow(/bilinmeyen/);
    expect(() => validateMikroTemplate({ endpoint: "/api/APIMethods/FaturaKaydetV3", body: { Mikro: { evraklar: [{ cha_aciklama: "sabit" }] } } })).toThrow(/ref/);
    expect(() => validateMikroTemplate({ endpoint: "/api/APIMethods/FaturaKaydetV3", body: { Mikro: { Sifre: "x", evraklar: [{ cha_aciklama: "{{ref}}" }] } } })).toThrow(/kimlik/);
    expect(() => validateMikroTemplate({ endpoint: "https://evil/x", body: { Mikro: { cha_aciklama: "{{ref}}" } } })).toThrow();
    expect(() => parseMikroTemplateJson("{bozuk")).toThrow(/JSON/);
  });
});
