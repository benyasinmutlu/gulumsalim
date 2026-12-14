import { describe, expect, it, vi } from "vitest";
import { AccountingError, type AccountingOutboxEvent } from "../accounting.provider";
import { MikroClient } from "./mikro.client";
import type { MikroMapperConfig } from "./mikro.mapper";
import { MikroAccountingProvider, buildCariRecord, missingVendorTaxFields, type MikroVendorRecord } from "./mikro.provider";
import { DEFAULT_SERVICE_INVOICE_TEMPLATE } from "./mikro.template";

const mapper: MikroMapperConfig = {
  cariKodOneki: "GS.S.",
  kdvOrani: 20,
  tutarlarKdvDahil: true,
  hizmet: { komisyon: "HZM-KOM" },
  cezaModu: "gonderme",
  urunSatisModu: "satici_keser",
  odemeModu: "gonderme",
};

const vendor: MikroVendorRecord = {
  id: 7,
  vendorType: "business",
  storeName: "Örnek Tekstil Ltd. Şti.",
  fullName: "Ayşe Yılmaz",
  taxId: "1234567890",
  taxOffice: "Kadıköy",
  legalAddress: "Caferağa Mah. Moda Cad. No: 1 Daire: 2",
  legalCity: "İstanbul",
  legalDistrict: "Kadıköy",
  email: "magaza@example.com",
  phone: "0532 111 22 33",
};

const deliveredEvent: AccountingOutboxEvent = {
  id: 11,
  eventType: "order_item.delivered",
  aggregateType: "order_item",
  aggregateId: 55,
  orderId: 10,
  vendorId: 7,
  idempotencyKey: "order_item.delivered:55",
  payload: { orderItemId: 55, orderId: 10, vendorId: 7, deliveredAt: "2026-12-14T08:00:00.000Z", total: "1000.00", paidAmount: "1000.00", commissionRate: "10.00", grossAmount: "1000.00", commissionAmount: "100.00", netAmount: "900.00", currency: "TRY" },
  attempts: 0,
  createdAt: new Date(),
};

type Handler = (path: string, body: Record<string, unknown>) => unknown;

// Sahte MikroAPI: SqlVeriOkuV2 sorgusuna göre satır döndürür, yazmaları kaydeder.
function fakeMikro(state: { docs: Record<string, unknown>[]; cari: string[]; writes: string[]; onWrite?: Handler }) {
  return vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (path.endsWith("SqlVeriOkuV2")) {
      const sql = String(body.SQLSorgu);
      if (sql.includes("CARI_HESAP_HAREKETLERI")) {
        const ref = /cha_aciklama = '([^']+)'/.exec(sql)![1];
        return Response.json(state.docs.filter((doc) => doc.ref === ref).map(({ ref: _ref, ...row }) => row));
      }
      const code = /cari_kod = '([^']+)'/.exec(sql)?.[1];
      return Response.json(state.cari.filter((c) => !code || c === code).map((c) => ({ cari_kod: c })));
    }
    state.writes.push(path);
    const result = state.onWrite?.(path, body);
    return Response.json(result ?? { result: [{ StatusCode: 200, IsError: false }] });
  });
}

function provider(fetchImpl: ReturnType<typeof vi.fn>, loadVendor = async () => vendor) {
  const client = new MikroClient({ baseUrl: "http://mikro:8094", apiKey: "k", firmaKodu: "SKYWO", kullaniciKodu: "API", sifre: "s", fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 100 });
  return new MikroAccountingProvider({ client, mapper, template: DEFAULT_SERVICE_INVOICE_TEMPLATE, faturaSeri: "GS", kdvPntr: 4, loadVendor });
}

describe("MikroAccountingProvider", () => {
  it("opens the vendor cari, writes the commission invoice, then links Mikro's document number", async () => {
    const state = { docs: [] as Record<string, unknown>[], cari: [] as string[], writes: [] as string[] } as Parameters<typeof fakeMikro>[0];
    state.onWrite = (path, body) => {
      if (path.endsWith("CariKaydetV2")) state.cari.push(((body.Mikro as { cariler: { cari_kod: string }[] }).cariler[0]!).cari_kod);
      if (path.endsWith("FaturaKaydetV3")) {
        const evrak = (body.Mikro as { evraklar: Record<string, unknown>[] }).evraklar[0]!;
        state.docs.push({ ref: evrak.cha_aciklama, guid: "AAAA-1", seri: "GS", sira: 42, cari: evrak.cha_kod });
      }
      return undefined;
    };
    const result = await provider(fakeMikro(state)).syncEvent(deliveredEvent, { dryRun: false, mustReconcile: false });
    expect(state.writes).toEqual(["/API/APIMethods/CariKaydetV2", "/api/APIMethods/FaturaKaydetV3"]);
    expect(result).toEqual({
      status: "done",
      refs: [
        { entityType: "order_item", entityId: 55, documentKind: "mikro_commission_invoice", externalId: "AAAA-1", externalNumber: "GS-42", metadata: { ref: "GS-K-55", cariKod: "GS.S.7", gross: "100.00", net: "83.33", vat: "16.67" } },
        { entityType: "vendor", entityId: 7, documentKind: "mikro_cari", externalId: "GS.S.7", externalNumber: "GS.S.7" },
      ],
    });
  });

  it("does not write again when Mikro already has the document (retry after a timeout)", async () => {
    const state = { docs: [{ ref: "GS-K-55", guid: "AAAA-1", seri: "GS", sira: 42, cari: "GS.S.7" }], cari: ["GS.S.7"], writes: [] as string[] };
    const result = await provider(fakeMikro(state)).syncEvent(deliveredEvent, { dryRun: false, mustReconcile: true });
    expect(state.writes).toEqual([]);
    expect(result).toMatchObject({ status: "done", refs: [{ externalId: "AAAA-1", externalNumber: "GS-42" }] });
  });

  it("asks a human when the same reference already exists twice", async () => {
    const twin = { ref: "GS-K-55", guid: "X", seri: "GS", sira: 1, cari: "GS.S.7" };
    const state = { docs: [twin, { ...twin, guid: "Y", sira: 2 }], cari: ["GS.S.7"], writes: [] as string[] };
    expect(await provider(fakeMikro(state)).syncEvent(deliveredEvent, { dryRun: false, mustReconcile: false })).toMatchObject({ status: "needs_review" });
    expect(state.writes).toEqual([]);
  });

  it("never resends when Mikro says OK but the document cannot be found", async () => {
    const state = { docs: [] as Record<string, unknown>[], cari: ["GS.S.7"], writes: [] as string[] };
    const result = await provider(fakeMikro(state)).syncEvent(deliveredEvent, { dryRun: false, mustReconcile: false });
    expect(state.writes).toEqual(["/api/APIMethods/FaturaKaydetV3"]);
    expect(result).toEqual({ status: "needs_review", reason: "MIKRO_BELGE_DOGRULANAMADI:GS-K-55" });
  });

  it("writes nothing in dry-run but still checks Mikro", async () => {
    const state = { docs: [] as Record<string, unknown>[], cari: [] as string[], writes: [] as string[] };
    const fetchImpl = fakeMikro(state);
    const result = await provider(fetchImpl).syncEvent(deliveredEvent, { dryRun: true, mustReconcile: false });
    expect(state.writes).toEqual([]);
    expect(fetchImpl).toHaveBeenCalled();
    expect(result).toMatchObject({ status: "skipped" });
    expect((result as { reason: string }).reason).toMatch(/^DRY_RUN: GS-K-55 100.00 TL hazır, cari açılacak/);
  });

  it("holds the invoice for review when the vendor's tax identity is incomplete, without calling Mikro", async () => {
    const fetchImpl = fakeMikro({ docs: [], cari: [], writes: [] });
    const result = await provider(fetchImpl, async () => ({ ...vendor, taxOffice: null, legalCity: null })).syncEvent(deliveredEvent, { dryRun: false, mustReconcile: false });
    expect(result).toEqual({ status: "needs_review", reason: "SATICI_FATURA_BILGISI_EKSIK: vergi dairesi, il" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns skip/review plans without touching Mikro", async () => {
    const fetchImpl = fakeMikro({ docs: [], cari: [], writes: [] });
    const p = provider(fetchImpl);
    expect(await p.syncEvent({ ...deliveredEvent, eventType: "order.paid", payload: {} }, { dryRun: false, mustReconcile: false })).toEqual({ status: "skipped", reason: "URUN_FATURASINI_SATICI_KESER" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces Mikro failures as AccountingError so the outbox can classify them", async () => {
    const state = { docs: [] as Record<string, unknown>[], cari: ["GS.S.7"], writes: [] as string[], onWrite: () => ({ IsError: true, ErrorMessage: "Hizmet kodu bulunamadı" }) };
    const error = await provider(fakeMikro(state)).syncEvent(deliveredEvent, { dryRun: false, mustReconcile: false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountingError);
    expect(error).toMatchObject({ code: "MIKRO_REJECTED", unknownOutcome: false, retryable: false });
  });
});

describe("Satıcı cari kartı", () => {
  it("lists exactly the missing invoice fields; TCKN sellers need no tax office", () => {
    expect(missingVendorTaxFields(vendor)).toEqual([]);
    expect(missingVendorTaxFields({ ...vendor, vendorType: "individual", taxId: "10000000146", taxOffice: null })).toEqual([]);
    expect(missingVendorTaxFields({ ...vendor, taxId: "12", legalAddress: "" })).toEqual(["vergi/TC kimlik no", "adres"]);
  });

  it("uses the legal title per vendor type and splits long addresses into Mikro's 50-char fields", () => {
    const long = "A".repeat(60);
    const cari = buildCariRecord("GS.S.7", { ...vendor, legalAddress: long });
    expect(cari).toMatchObject({ cari_kod: "GS.S.7", cari_unvan1: "Örnek Tekstil Ltd. Şti.", cari_vdaire_adi: "Kadıköy", cari_vdaire_no: "1234567890", cari_CepTel: "5321112233" });
    const [adres] = cari.adres as Record<string, string>[];
    expect(adres!.adr_cadde).toHaveLength(50);
    expect(adres!.adr_sokak).toHaveLength(10);
    expect(buildCariRecord("GS.S.7", { ...vendor, vendorType: "individual" }).cari_unvan1).toBe("Ayşe Yılmaz");
  });
});
