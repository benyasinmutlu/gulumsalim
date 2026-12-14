// Mikro adapter'ını ortam değişkenlerinden kurar (bkz. config/env.ts MIKRO_*).
// Zorunlu bir değer eksikse AccountingNotConfiguredError: worker başlamaz,
// hangi değişkenin eksik olduğu (değeri değil, ADI) loglanır, API açılır.
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { Env } from "../../../config/env";
import { db } from "../../../db/client";
import { vendors } from "../../../db/schema/index";
import { AccountingNotConfiguredError } from "../accounting.provider";
import { MikroClient, MikroError } from "./mikro.client";
import type { MikroMapperConfig } from "./mikro.mapper";
import { MikroAccountingProvider, type MikroVendorLoader } from "./mikro.provider";
import { DEFAULT_SERVICE_INVOICE_TEMPLATE, parseMikroTemplateJson, type MikroDocumentTemplate } from "./mikro.template";

export const MIKRO_REQUIRED_ENV = ["MIKRO_API_URL", "MIKRO_API_KEY", "MIKRO_FIRMA_KODU", "MIKRO_KULLANICI_KODU", "MIKRO_SIFRE", "MIKRO_HIZMET_KOMISYON"] as const;

export function missingMikroEnv(config: Env): string[] {
  return MIKRO_REQUIRED_ENV.filter((name) => !config[name]);
}

export function mikroMapperConfig(config: Env): MikroMapperConfig {
  return {
    cariKodOneki: config.MIKRO_CARI_KOD_ONEKI,
    kdvOrani: config.MIKRO_KDV_ORANI,
    tutarlarKdvDahil: config.MIKRO_TUTARLAR_KDV_DAHIL,
    hizmet: {
      komisyon: config.MIKRO_HIZMET_KOMISYON,
      yapayZeka: config.MIKRO_HIZMET_YAPAY_ZEKA,
      ceza: config.MIKRO_HIZMET_CEZA,
    },
    cezaModu: config.MIKRO_CEZA_MODU,
    urunSatisModu: config.MIKRO_URUN_SATIS_MODU,
    odemeModu: config.MIKRO_ODEME_MODU,
  };
}

export function loadMikroTemplate(path: string | undefined): MikroDocumentTemplate {
  if (!path) return DEFAULT_SERVICE_INVOICE_TEMPLATE;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new AccountingNotConfiguredError("MIKRO_FATURA_SABLONU_DOSYASI okunamadı");
  }
  try {
    return parseMikroTemplateJson(text);
  } catch (error) {
    throw new AccountingNotConfiguredError(error instanceof MikroError ? error.message : "Mikro şablonu geçersiz");
  }
}

export const loadVendorForMikro: MikroVendorLoader = async (vendorId) => {
  const [row] = await db
    .select({
      id: vendors.id,
      vendorType: vendors.vendorType,
      storeName: vendors.storeName,
      fullName: vendors.fullName,
      taxId: vendors.taxId,
      taxOffice: vendors.taxOffice,
      legalAddress: vendors.legalAddress,
      legalCity: vendors.legalCity,
      legalDistrict: vendors.legalDistrict,
      email: vendors.email,
      phone: vendors.phone,
    })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1);
  return row ?? null;
};

export function createMikroProviderFromEnv(config: Env): MikroAccountingProvider {
  const missing = missingMikroEnv(config);
  if (missing.length > 0) throw new AccountingNotConfiguredError(`Mikro ayarları eksik: ${missing.join(", ")}`);
  let client: MikroClient;
  try {
    client = new MikroClient({
      baseUrl: config.MIKRO_API_URL!,
      apiKey: config.MIKRO_API_KEY!,
      firmaKodu: config.MIKRO_FIRMA_KODU!,
      kullaniciKodu: config.MIKRO_KULLANICI_KODU!,
      sifre: config.MIKRO_SIFRE!,
      firmaNo: config.MIKRO_FIRMA_NO,
      subeNo: config.MIKRO_SUBE_NO,
      timeoutMs: config.MIKRO_TIMEOUT_MS,
    });
  } catch (error) {
    throw new AccountingNotConfiguredError(error instanceof MikroError ? error.message : "Mikro istemcisi kurulamadı");
  }
  return new MikroAccountingProvider({
    client,
    mapper: mikroMapperConfig(config),
    template: loadMikroTemplate(config.MIKRO_FATURA_SABLONU_DOSYASI),
    faturaSeri: config.MIKRO_FATURA_SERI,
    kdvPntr: config.MIKRO_KDV_PNTR,
    loadVendor: loadVendorForMikro,
  });
}
