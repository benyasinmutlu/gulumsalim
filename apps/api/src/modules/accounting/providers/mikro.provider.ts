// =============================================================================
// Mikro Jump muhasebe adapter'ı (AccountingProvider).
// =============================================================================
// Akış (her hizmet faturası için):
//  1. Eşleme (mikro.mapper.ts): olay -> belge planı / skip / review.
//  2. Satıcının fatura kimliği eksikse review (Mikro'ya eksik cari açılmaz).
//  3. Referansla ara (SqlVeriOkuV2, cha_aciklama = GS-K-123): varsa yazmadan
//     "done" döner. Mikro'da idempotency olmadığı için her gönderim önce
//     buradan geçer; zaman aşımı sonrası tekrar denemede çift belge oluşmaz.
//  4. Hizmet kartı Mikro'da yoksa yazma YOK: tekrar denenir (kart açılınca geçer).
//  5. Seri: satıcı e-Fatura mükellefiyse e-Fatura serisi, değilse e-Arşiv
//     serisi (EMukellefSorgulamaV2; belirsiz yanıtta tahmin yok, tekrar dene).
//  6. Cari yoksa CariKaydetV2 ile müşteri (120) ve tedarikçi (320) carisi açılır.
//     İlk açılan kod accounting_external_refs'te saklanır ve hep o kullanılır.
//  7. Şablondan belgeyi üret, yaz, tekrar referansla ara ve Mikro'nun
//     seri/sıra/guid bilgisini bağla. Mikro "başarılı" deyip belge bulunamazsa
//     ASLA tekrar gönderilmez: needs_review.
// Belge Mikro'ya KAYDEDİLİR, GİB'e gönderilmez: muhasebeci Mikro'da onaylayıp
// e-Fatura/e-Arşiv olarak kendisi gönderir.
// Dry-run: yalnız okuma yapılır (bağlantı, cari, kart, mükellefiyet), yazma yok.
import {
  AccountingError,
  type AccountingExternalRefInput,
  type AccountingOutboxEvent,
  type AccountingProvider,
  type AccountingSyncContext,
  type AccountingSyncResult,
} from "../accounting.provider";
import { MikroClient, MikroError, istanbulDay, rowValue, sqlLiteral } from "./mikro.client";
import { mikroCariSuffix, planMikroEvent, type MikroMapperConfig, type MikroServiceInvoicePlan } from "./mikro.mapper";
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
  // Daha önce Mikro'da açılmış müşteri cari kodu (accounting_external_refs).
  mikroCariKod: string | null;
}

export type MikroVendorLoader = (vendorId: number) => Promise<MikroVendorRecord | null>;

export interface MikroProviderOptions {
  client: MikroClient;
  mapper: MikroMapperConfig;
  template: MikroDocumentTemplate;
  cariMusteriOneki: string;
  cariTedarikciOneki: string;
  seriEfatura: string;
  seriEarsiv: string;
  kdvPntr: number;
  loadVendor: MikroVendorLoader;
  now?: () => Date;
}

interface FoundDocument {
  guid: string | null;
  number: string | null;
  cariKod: string | null;
}

interface VendorCari {
  musteri: string;
  tedarikci: string;
}

const TAXPAYER_CACHE_MS = 6 * 60 * 60 * 1000;

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const result = String(value).trim();
  return result ? result : null;
}

function clip(value: string | null | undefined, max: number): string {
  return (value ?? "").trim().slice(0, max);
}

export function vendorLegalTitle(vendor: Pick<MikroVendorRecord, "vendorType" | "storeName" | "fullName">): string {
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

// Saklı kod varsa onun son parçası (F017) korunur: unvan sonradan değişse de
// aynı cari kullanılır. Yoksa unvan harfi + satıcı no.
export function resolveVendorCari(vendor: MikroVendorRecord, musteriOneki: string, tedarikciOneki: string): VendorCari {
  const stored = vendor.mikroCariKod?.trim();
  const suffix = stored ? stored.slice(stored.lastIndexOf(".") + 1) : mikroCariSuffix(vendorLegalTitle(vendor), vendor.id);
  return { musteri: stored || `${musteriOneki}${suffix}`, tedarikci: `${tedarikciOneki}${suffix}` };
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

export class MikroAccountingProvider implements AccountingProvider {
  readonly name = "mikro";
  // Süreç ömrünce bilinen cari/hizmet kodları ve mükellefiyet (gereksiz
  // sorguyu önler; kaynak gerçek her zaman Mikro'dur).
  private readonly knownCari = new Set<string>();
  private readonly knownServices = new Set<string>();
  private readonly taxpayerCache = new Map<string, { value: boolean; at: number }>();

  constructor(private readonly options: MikroProviderOptions) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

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
    if (plan.action === "commission_reversal_check") {
      // Salt okunur kontrol; dry-run'da da aynı.
      const invoice = await this.findDocumentByRef(plan.ref, istanbulDay(this.now()).year);
      if (!invoice) return { status: "skipped", reason: plan.skipReason };
      const number = invoice !== "duplicate" && invoice.number ? ` (${invoice.number})` : "";
      return {
        status: "needs_review",
        reason: `KOMISYONU_FATURALANMIS_KALEM_IADE_EDILDI: ${plan.ref}${number} için Mikro'da iade faturası kesilip olay "elle halledildi" ile kapatılmalı`,
      };
    }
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
    const cari = resolveVendorCari(vendor, this.options.cariMusteriOneki, this.options.cariTedarikciOneki);

    const existing = await this.findDocumentByRef(plan.ref, year);
    if (existing === "duplicate") return { status: "needs_review", reason: `MIKRO_AYNI_REFERANSLI_BIRDEN_FAZLA_BELGE:${plan.ref}` };
    if (existing) return { status: "done", refs: this.refs(plan, existing, cari) };

    await this.assertServiceCard(plan.hizmetKod, year);
    const eFatura = await this.isEInvoiceTaxpayer(vendor.taxId!.replace(/\s/g, ""));
    const seri = eFatura ? this.options.seriEfatura : this.options.seriEarsiv;
    const body = this.renderInvoice(plan, cari.musteri, seri);

    if (context.dryRun) {
      const cariExists = await this.cariExists(cari.musteri, year);
      return {
        status: "skipped",
        reason: `DRY_RUN: ${plan.ref} ${plan.amounts.gross} TL, seri ${seri} (${eFatura ? "e-Fatura" : "e-Arşiv"}), cari ${cari.musteri} ${cariExists ? "var" : "açılacak"}, ${Object.keys(body).join(",")}`,
      };
    }

    await this.ensureCari(cari, vendor, year);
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
    return { status: "done", refs: this.refs(plan, created, cari) };
  }

  private renderInvoice(plan: MikroServiceInvoicePlan, cariKod: string, seri: string): Record<string, unknown> {
    const day = istanbulDay(plan.documentDate);
    return renderMikroTemplate(this.options.template, {
      ref: plan.ref,
      aciklama: plan.aciklama,
      tarih: day.tr,
      tarihIso: day.iso,
      seri,
      cariKod,
      hizmetKod: plan.hizmetKod,
      araToplam: Number(plan.amounts.net),
      kdvTutari: Number(plan.amounts.vat),
      toplam: Number(plan.amounts.gross),
      kdvOrani: this.options.mapper.kdvOrani,
      kdvPntr: this.options.kdvPntr,
    });
  }

  // Satıcının cari kodu her başarılı olayda yeniden bağlanır (upsert):
  // ilk açılan kod böylece kalıcı olur.
  private refs(plan: MikroServiceInvoicePlan, doc: FoundDocument, cari: VendorCari): AccountingExternalRefInput[] {
    return [
      {
        entityType: plan.entityType,
        entityId: plan.entityId,
        documentKind: plan.documentKind,
        externalId: doc.guid ?? doc.number ?? plan.ref,
        externalNumber: doc.number,
        metadata: { ref: plan.ref, cariKod: doc.cariKod ?? cari.musteri, gross: plan.amounts.gross, net: plan.amounts.net, vat: plan.amounts.vat },
      },
      {
        entityType: "vendor",
        entityId: plan.vendorId,
        documentKind: "mikro_cari",
        externalId: cari.musteri,
        externalNumber: cari.musteri,
        metadata: { tedarikciKod: cari.tedarikci },
      },
    ];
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

  // Hizmet kartı yoksa Mikro faturayı reddeder ya da (daha kötüsü) kartsız
  // kaydeder: yazmadan önce bak. Tekrar denenebilir hata: kart açılınca geçer.
  private async assertServiceCard(code: string, year: number): Promise<void> {
    if (this.knownServices.has(code)) return;
    const rows = await this.options.client.sqlRows(`SELECT TOP 1 hiz_kod FROM HIZMET_HESAPLARI WHERE hiz_kod = ${sqlLiteral(code)}`, year);
    if (rows.length === 0) {
      throw new MikroError(`Mikro'da ${code} hizmet kartı yok; kart açılınca fatura otomatik yazılacak`, "MIKRO_HIZMET_KARTI_YOK", false, true);
    }
    this.knownServices.add(code);
  }

  private async isEInvoiceTaxpayer(vknTckn: string): Promise<boolean> {
    const cached = this.taxpayerCache.get(vknTckn);
    const now = this.now().getTime();
    if (cached && now - cached.at < TAXPAYER_CACHE_MS) return cached.value;
    const value = await this.options.client.isEInvoiceTaxpayer(vknTckn);
    this.taxpayerCache.set(vknTckn, { value, at: now });
    return value;
  }

  private async cariExists(cariKod: string, year: number): Promise<boolean> {
    if (this.knownCari.has(cariKod)) return true;
    const rows = await this.options.client.sqlRows(`SELECT TOP 1 cari_kod FROM CARI_HESAPLAR WHERE cari_kod = ${sqlLiteral(cariKod)}`, year);
    if (rows.length > 0) this.knownCari.add(cariKod);
    return rows.length > 0;
  }

  // Eksik müşteri/tedarikçi carisini tek istekte açar. Zaman aşımında (sonuç
  // belirsiz) hata yükselir ve bir sonraki deneme önce varlığı yeniden sorgular.
  private async ensureCari(cari: VendorCari, vendor: MikroVendorRecord, year: number): Promise<void> {
    const missing: string[] = [];
    for (const code of [cari.musteri, cari.tedarikci]) {
      if (!(await this.cariExists(code, year))) missing.push(code);
    }
    if (missing.length === 0) return;
    await this.options.client.post(
      "/API/APIMethods/CariKaydetV2",
      { Mikro: { cariler: missing.map((code) => buildCariRecord(code, vendor)) } },
      { mode: "write", calismaYili: year, calismaYiliTipi: "string" },
    );
    for (const code of missing) {
      if (!(await this.cariExists(code, year))) {
        // Otomatik tekrar YOK: aynı kodla ikinci kez cari açmaya çalışmak
        // yerine admin incelemesi (failed).
        throw new MikroError(`Cari ${code} kaydedildi denildi ama bulunamadı`, "MIKRO_CARI_DOGRULANAMADI");
      }
    }
  }
}
