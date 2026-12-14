// =============================================================================
// Mikro Jump muhasebe adapter'ı (AccountingProvider).
// =============================================================================
// Akış (her hizmet faturası için):
//  1. Eşleme (mikro.mapper.ts): olay -> belge planı / skip / review.
//  2. Satıcının vergi kimliği eksikse review (Mikro'ya eksik cari açılmaz).
//  3. Referansla ara (SqlVeriOkuV2, cha_aciklama = GS-K-123): varsa yazmadan
//     "done" döner. Mikro'da idempotency olmadığı için her gönderim önce
//     buradan geçer; zaman aşımı sonrası tekrar denemede çift belge oluşmaz.
//  4. Cari yoksa CariKaydetV2 ile aç (önek + satıcı id).
//  5. Şablondan belgeyi üret, yaz, tekrar referansla ara ve Mikro'nun
//     seri/sıra/guid bilgisini accounting_external_refs'e bağla. Mikro
//     "başarılı" deyip belge bulunamazsa ASLA tekrar gönderilmez: needs_review.
// Dry-run: okuma yapılır (bağlantı ve cari/belge varlığı doğrulanır), hiçbir
// yazma yapılmaz; şablon yine üretilir ki eşleme hataları görünsün.
import {
  AccountingError,
  type AccountingExternalRefInput,
  type AccountingOutboxEvent,
  type AccountingProvider,
  type AccountingSyncContext,
  type AccountingSyncResult,
} from "../accounting.provider";
import { MikroClient, MikroError, istanbulDay, rowValue, sqlLiteral } from "./mikro.client";
import { planMikroEvent, vendorCariKod, type MikroMapperConfig, type MikroServiceInvoicePlan } from "./mikro.mapper";
import { renderMikroTemplate, type MikroDocumentTemplate } from "./mikro.template";

export interface MikroVendorRecord {
  id: number;
  vendorType: "business" | "individual";
  storeName: string;
  fullName: string;
  taxId: string | null;
  taxOffice: string | null;
  legalAddress: string | null;
  legalCity: string | null;
  legalDistrict: string | null;
  email: string;
  phone: string | null;
}

export type MikroVendorLoader = (vendorId: number) => Promise<MikroVendorRecord | null>;

export interface MikroProviderOptions {
  client: MikroClient;
  mapper: MikroMapperConfig;
  template: MikroDocumentTemplate;
  faturaSeri: string;
  kdvPntr: number;
  loadVendor: MikroVendorLoader;
}

interface FoundDocument {
  guid: string | null;
  number: string | null;
  cariKod: string | null;
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const result = String(value).trim();
  return result ? result : null;
}

function clip(value: string | null | undefined, max: number): string {
  return (value ?? "").trim().slice(0, max);
}

export function vendorLegalTitle(vendor: MikroVendorRecord): string {
  return (vendor.vendorType === "individual" ? vendor.fullName : vendor.storeName).trim();
}

// Mikro'ya cari açmak için gereken asgari kimlik. Vergi dairesi yalnız VKN'li
// (10 hane) satıcıda zorunlu; TCKN'li bireysel satıcıda boş olabilir.
export function missingVendorTaxFields(vendor: MikroVendorRecord): string[] {
  const missing: string[] = [];
  const taxId = vendor.taxId?.replace(/\s/g, "") ?? "";
  if (!/^(\d{10}|\d{11})$/.test(taxId)) missing.push("vergi/TC kimlik no");
  if (taxId.length === 10 && !vendor.taxOffice?.trim()) missing.push("vergi dairesi");
  if (!vendorLegalTitle(vendor)) missing.push("unvan");
  if (!vendor.legalAddress?.trim()) missing.push("adres");
  if (!vendor.legalCity?.trim()) missing.push("il");
  if (!vendor.legalDistrict?.trim()) missing.push("ilçe");
  return missing;
}

export function buildCariRecord(cariKod: string, vendor: MikroVendorRecord): Record<string, unknown> {
  const address = (vendor.legalAddress ?? "").replace(/\s+/g, " ").trim();
  const phone = (vendor.phone ?? "").replace(/\D/g, "").replace(/^90(?=\d{10}$)/, "").replace(/^0/, "");
  return {
    cari_kod: cariKod,
    cari_unvan1: clip(vendorLegalTitle(vendor), 127),
    cari_unvan2: "",
    cari_vdaire_adi: clip(vendor.taxOffice, 50),
    cari_vdaire_no: (vendor.taxId ?? "").replace(/\s/g, ""),
    cari_EMail: clip(vendor.email, 127),
    cari_CepTel: phone,
    cari_doviz_cinsi1: 0,
    cari_KurHesapSekli: 1,
    cari_fatura_adres_no: 1,
    cari_sevk_adres_no: 1,
    adres: [
      {
        adr_cadde: address.slice(0, 50),
        adr_sokak: address.slice(50, 100),
        adr_il: clip(vendor.legalCity, 50),
        adr_ilce: clip(vendor.legalDistrict, 50),
        adr_ulke: "TÜRKİYE",
        adr_tel_ulke_kodu: "90",
        adr_tel_no1: phone,
      },
    ],
  };
}

export function toAccountingError(error: unknown): unknown {
  if (error instanceof MikroError) {
    return new AccountingError(error.message, error.code, error.unknownOutcome, error.retryable);
  }
  return error;
}

function amountNumber(value: string): number {
  return Number(value);
}

export class MikroAccountingProvider implements AccountingProvider {
  readonly name = "mikro";
  // Süreç ömrünce bilinen cari kodlar (gereksiz sorguyu önler; yeniden
  // başlatmada boşalır, kaynak gerçek her zaman Mikro'dur).
  private readonly knownCari = new Set<string>();

  constructor(private readonly options: MikroProviderOptions) {}

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    const { client } = this.options;
    if (!(await client.healthCheck())) return { ok: false, error: "MikroAPI HealthCheck yanıt vermedi" };
    try {
      await client.sqlRows("SELECT TOP 1 cari_kod FROM CARI_HESAPLAR");
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? client.safeMessage(error.message) : "bilinmeyen hata" };
    }
  }

  async syncEvent(event: AccountingOutboxEvent, context: AccountingSyncContext): Promise<AccountingSyncResult> {
    try {
      return await this.sync(event, context);
    } catch (error) {
      throw toAccountingError(error);
    }
  }

  private async sync(event: AccountingOutboxEvent, context: AccountingSyncContext): Promise<AccountingSyncResult> {
    const plan = planMikroEvent(event, this.options.mapper);
    if (plan.action === "skip") return { status: "skipped", reason: plan.reason };
    if (plan.action === "review") return { status: "needs_review", reason: plan.reason };
    return this.syncServiceInvoice(plan, context);
  }

  private async syncServiceInvoice(plan: MikroServiceInvoicePlan, context: AccountingSyncContext): Promise<AccountingSyncResult> {
    const vendor = await this.options.loadVendor(plan.vendorId);
    if (!vendor) return { status: "needs_review", reason: `SATICI_BULUNAMADI:${plan.vendorId}` };
    const missing = missingVendorTaxFields(vendor);
    if (missing.length > 0) {
      return { status: "needs_review", reason: `SATICI_FATURA_BILGISI_EKSIK: ${missing.join(", ")}` };
    }

    const year = istanbulDay(plan.documentDate).year;
    const cariKod = vendorCariKod(this.options.mapper.cariKodOneki, plan.vendorId);
    const body = this.renderInvoice(plan, cariKod);

    const existing = await this.findDocumentByRef(plan.ref, year);
    if (existing === "duplicate") return { status: "needs_review", reason: `MIKRO_AYNI_REFERANSLI_BIRDEN_FAZLA_BELGE:${plan.ref}` };
    if (existing) return { status: "done", refs: this.refs(plan, existing, cariKod, false) };

    if (context.dryRun) {
      // Yazma yok. Cari varlığı da yalnız okunur.
      const cariExists = await this.cariExists(cariKod, year);
      return { status: "skipped", reason: `DRY_RUN: ${plan.ref} ${plan.amounts.gross} TL hazır, cari ${cariExists ? "var" : "açılacak"} (${Object.keys(body).join(",")})` };
    }

    const cariCreated = await this.ensureCari(cariKod, vendor, year);
    await this.options.client.post(this.options.template.endpoint, body, {
      mode: "write",
      calismaYili: year,
      calismaYiliTipi: this.options.template.calismaYiliTipi,
    });
    const created = await this.findDocumentByRef(plan.ref, year);
    if (!created || created === "duplicate") {
      // Mikro başarılı döndü ama belge referansla bulunamadı (ör. açıklama
      // alanı kırpıldı) ya da çift kayıt oluştu: tekrar göndermek çift belge
      // üretir -> insan incelemesi.
      return { status: "needs_review", reason: `MIKRO_BELGE_DOGRULANAMADI:${plan.ref}` };
    }
    return { status: "done", refs: this.refs(plan, created, cariKod, cariCreated) };
  }

  private renderInvoice(plan: MikroServiceInvoicePlan, cariKod: string): Record<string, unknown> {
    const day = istanbulDay(plan.documentDate);
    return renderMikroTemplate(this.options.template, {
      ref: plan.ref,
      aciklama: plan.aciklama,
      tarih: day.tr,
      tarihIso: day.iso,
      seri: this.options.faturaSeri,
      cariKod,
      hizmetKod: plan.hizmetKod,
      araToplam: amountNumber(plan.amounts.net),
      kdvTutari: amountNumber(plan.amounts.vat),
      toplam: amountNumber(plan.amounts.gross),
      kdvOrani: this.options.mapper.kdvOrani,
      kdvPntr: this.options.kdvPntr,
    });
  }

  private refs(plan: MikroServiceInvoicePlan, doc: FoundDocument, cariKod: string, cariCreated: boolean): AccountingExternalRefInput[] {
    const refs: AccountingExternalRefInput[] = [
      {
        entityType: plan.entityType,
        entityId: plan.entityId,
        documentKind: plan.documentKind,
        externalId: doc.guid ?? doc.number ?? plan.ref,
        externalNumber: doc.number,
        metadata: { ref: plan.ref, cariKod: doc.cariKod ?? cariKod, gross: plan.amounts.gross, net: plan.amounts.net, vat: plan.amounts.vat },
      },
    ];
    if (cariCreated) {
      refs.push({ entityType: "vendor", entityId: plan.vendorId, documentKind: "mikro_cari", externalId: cariKod, externalNumber: cariKod });
    }
    return refs;
  }

  async findDocumentByRef(ref: string, year: number): Promise<FoundDocument | "duplicate" | null> {
    const rows = await this.options.client.sqlRows(
      `SELECT TOP 2 cha_Guid AS guid, cha_evrakno_seri AS seri, cha_evrakno_sira AS sira, cha_kod AS cari FROM CARI_HESAP_HAREKETLERI WHERE cha_aciklama = ${sqlLiteral(ref)}`,
      year,
    );
    if (rows.length === 0) return null;
    if (rows.length > 1) return "duplicate";
    const row = rows[0]!;
    const seri = text(rowValue(row, "seri"));
    const sira = text(rowValue(row, "sira"));
    return {
      guid: text(rowValue(row, "guid")),
      number: seri || sira ? `${seri ?? ""}-${sira ?? ""}` : null,
      cariKod: text(rowValue(row, "cari")),
    };
  }

  private async cariExists(cariKod: string, year: number): Promise<boolean> {
    if (this.knownCari.has(cariKod)) return true;
    const rows = await this.options.client.sqlRows(`SELECT TOP 1 cari_kod FROM CARI_HESAPLAR WHERE cari_kod = ${sqlLiteral(cariKod)}`, year);
    if (rows.length > 0) this.knownCari.add(cariKod);
    return rows.length > 0;
  }

  // Cari yoksa açar; açtıysa true. Zaman aşımında (sonuç belirsiz) hata
  // yükselir ve bir sonraki deneme önce varlığı yeniden sorgular.
  private async ensureCari(cariKod: string, vendor: MikroVendorRecord, year: number): Promise<boolean> {
    if (await this.cariExists(cariKod, year)) return false;
    await this.options.client.post(
      "/API/APIMethods/CariKaydetV2",
      { Mikro: { cariler: [buildCariRecord(cariKod, vendor)] } },
      { mode: "write", calismaYili: year, calismaYiliTipi: "string" },
    );
    if (!(await this.cariExists(cariKod, year))) {
      // Otomatik tekrar YOK: aynı kodla ikinci kez cari açmaya çalışmak
      // yerine admin incelemesi (failed).
      throw new MikroError(`Cari ${cariKod} kaydedildi denildi ama bulunamadı`, "MIKRO_CARI_DOGRULANAMADI");
    }
    return true;
  }
}
