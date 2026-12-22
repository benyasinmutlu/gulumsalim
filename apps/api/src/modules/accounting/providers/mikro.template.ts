// =============================================================================
// Mikro belge şablonları (hizmet faturası).
// =============================================================================
// MikroAPI dokümanı belge alanlarının ANLAMINI vermiyor (cha_evrak_tip,
// cha_cinsi, cha_kasa_hizmet ... için yalnız örnek değerler var). Bu yüzden
// belgenin alan dökümü koddan ayrı, değiştirilebilir bir JSON şablonundadır:
// tutar hesabı, referans, cari ve tarih kodda; hangi Mikro alanına ne
// yazılacağı şablonda. Canlıya geçmeden önce muhasebeci Mikro'da elle bir
// örnek hizmet faturası keser, `pnpm mikro:probe -- --fatura SERI-SIRA` onu
// okur ve şablondaki sabit kodlar oradan doğrulanır (bkz. docs/MIKRO_INTEGRATION.md).
//
// Şablon kuralları:
//  - "{{ad}}" olarak TEK BAŞINA duran bir string değerin yerine değişkenin
//    kendi tipi (sayı ya da string) konur; metin içindeki {{ad}} string'e
//    çevrilerek yerleştirilir.
//  - Bilinmeyen değişken adı yasaktır (yazım hatası sessizce boş gitmesin).
//  - Şablonda bir "cha_aciklama" alanı {{ref}} içermek ZORUNDA: çift belgeyi
//    önleyen sorgu bu alana bakar (bkz. mikro.provider.ts findDocumentByRef).
//  - Kimlik alanları (ApiKey, Sifre ...) şablonda yer almaz; istemci ekler.
import { z } from "zod";
import { MikroError } from "./mikro.client";

export const MIKRO_TEMPLATE_VARIABLES = [
  "ref", // GS-K-123 gibi bizim belge referansımız (cha_aciklama)
  "aciklama", // insan için açıklama ("Komisyon - sipariş kalemi #123")
  "tarih", // gg.aa.yyyy (İstanbul günü)
  "tarihIso", // yyyy-aa-gg
  "seri", // MIKRO_FATURA_SERI
  "cariKod", // satıcının Mikro cari kodu
  "hizmetKod", // Mikro hizmet kartı kodu
  "araToplam", // KDV hariç tutar (sayı)
  "kdvTutari", // KDV tutarı (sayı)
  "toplam", // KDV dahil tutar (sayı)
  "kdvOrani", // yüzde (sayı, ör. 20)
  "kdvPntr", // Mikro vergi pointer'ı (sayı)
] as const;

export type MikroTemplateVariable = (typeof MIKRO_TEMPLATE_VARIABLES)[number];
export type MikroTemplateValues = Record<MikroTemplateVariable, string | number>;

export interface MikroDocumentTemplate {
  endpoint: string;
  calismaYiliTipi: "number" | "string";
  body: Record<string, unknown>;
}

// Yerleşik varsayılan: FaturaKaydetV3 örneğinden (tek hizmet satırı başlıkta:
// cha_kasa_hizmet '3' + cha_kasa_hizkod). Sabit kodlar (cha_evrak_tip 63,
// cha_cinsi 8, cha_tip 0) DOKÜMAN ÖRNEĞİDİR, anlamları doğrulanmadı:
// canlıya geçişten önce örnek faturadan teyit edilmeli.
export const DEFAULT_SERVICE_INVOICE_TEMPLATE: MikroDocumentTemplate = {
  endpoint: "/api/APIMethods/FaturaKaydetV3",
  calismaYiliTipi: "number",
  body: {
    Mikro: {
      evraklar: [
        {
          cha_tarihi: "{{tarih}}",
          cha_evrak_tip: 63,
          cha_tip: 0,
          cha_cinsi: 8,
          cha_normal_Iade: 0,
          cha_evrakno_seri: "{{seri}}",
          cha_kod: "{{cariKod}}",
          cha_cari_cins: 0,
          cha_d_cins: 0,
          cha_d_kur: 1,
          cha_kasa_hizmet: "3",
          cha_kasa_hizkod: "{{hizmetKod}}",
          cha_miktari: "1",
          cha_aratoplam: "{{araToplam}}",
          cha_vergipntr: "{{kdvPntr}}",
          cha_ft_iskonto1: 0,
          cha_isk_mas1: "0",
          cha_vade: 0,
          cha_subeno: 0,
          cha_satici_kodu: "",
          cha_projekodu: "",
          cha_srmrkkodu: "",
          cha_aciklama: "{{ref}}",
          kdv_istisna_kodu: "",
        },
      ],
    },
  },
};

const PLACEHOLDER = /\{\{\s*([A-Za-z]+)\s*\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{\s*([A-Za-z]+)\s*\}\}$/;
const FORBIDDEN_KEYS = new Set(["apikey", "sifre", "kullanicikodu", "firmakodu", "calismayili"]);

function isVariable(name: string): name is MikroTemplateVariable {
  return (MIKRO_TEMPLATE_VARIABLES as readonly string[]).includes(name);
}

function walkStrings(value: unknown, visit: (text: string, key: string | null) => void, key: string | null = null): void {
  if (typeof value === "string") visit(value, key);
  else if (Array.isArray(value)) value.forEach((item) => walkStrings(item, visit, key));
  else if (value && typeof value === "object") {
    for (const [childKey, child] of Object.entries(value)) walkStrings(child, visit, childKey);
  }
}

function walkKeys(value: unknown, visit: (key: string) => void): void {
  if (Array.isArray(value)) value.forEach((item) => walkKeys(item, visit));
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      visit(key);
      walkKeys(child, visit);
    }
  }
}

const templateSchema = z.object({
  endpoint: z.string().regex(/^\/api\/apimethods\/[A-Za-z0-9]+$/i, "endpoint /Api/APIMethods/<Metot> biçiminde olmalı"),
  calismaYiliTipi: z.enum(["number", "string"]).default("number"),
  body: z.record(z.string(), z.unknown()),
});

export function validateMikroTemplate(input: unknown): MikroDocumentTemplate {
  const parsed = templateSchema.safeParse(input);
  if (!parsed.success) {
    throw new MikroError(`Mikro şablonu geçersiz: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`, "MIKRO_TEMPLATE");
  }
  const template = parsed.data;
  const unknown = new Set<string>();
  let refInAciklama = false;
  walkStrings(template.body, (text, key) => {
    for (const match of text.matchAll(PLACEHOLDER)) {
      const name = match[1]!;
      if (!isVariable(name)) unknown.add(name);
      if (name === "ref" && key?.toLowerCase() === "cha_aciklama") refInAciklama = true;
    }
  });
  if (unknown.size > 0) {
    throw new MikroError(`Mikro şablonunda bilinmeyen değişken: ${[...unknown].join(", ")}`, "MIKRO_TEMPLATE");
  }
  if (!refInAciklama) {
    throw new MikroError("Mikro şablonunda cha_aciklama alanı {{ref}} içermeli (çift belge koruması)", "MIKRO_TEMPLATE");
  }
  walkKeys(template.body, (key) => {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      throw new MikroError(`Mikro şablonu kimlik alanı içeremez: ${key}`, "MIKRO_TEMPLATE");
    }
  });
  return template;
}

export function parseMikroTemplateJson(text: string): MikroDocumentTemplate {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new MikroError("Mikro şablon dosyası geçerli JSON değil", "MIKRO_TEMPLATE");
  }
  return validateMikroTemplate(json);
}

function renderValue(value: unknown, values: MikroTemplateValues): unknown {
  if (typeof value === "string") {
    const whole = WHOLE_PLACEHOLDER.exec(value);
    if (whole) return values[whole[1] as MikroTemplateVariable];
    return value.replace(PLACEHOLDER, (_, name: string) => String(values[name as MikroTemplateVariable]));
  }
  if (Array.isArray(value)) return value.map((item) => renderValue(item, values));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, renderValue(child, values)]));
  }
  return value;
}

export function renderMikroTemplate(template: MikroDocumentTemplate, values: MikroTemplateValues): Record<string, unknown> {
  return renderValue(template.body, values) as Record<string, unknown>;
}
