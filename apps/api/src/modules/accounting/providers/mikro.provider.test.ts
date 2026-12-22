import { describe, expect, it, vi } from "vitest";
import { AccountingError, type AccountingOutboxEvent } from "../accounting.provider";
import { MikroClient } from "./mikro.client";
import type { MikroMapperConfig } from "./mikro.mapper";
import { MikroAccountingProvider, buildCariRecord, missingVendorTaxFields, nextFreeCariCode, resolveVendorCari, type MikroVendorRecord } from "./mikro.provider";
import { DEFAULT_SERVICE_INVOICE_TEMPLATE } from "./mikro.template";

const mapper: MikroMapperConfig = {
  kdvOrani: 20,
  tutarlarKdvDahil: true,
  hizmet: { komisyon: "GS.KOMISYON" },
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
  mikroCariKod: null,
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

interface FakeCari {
  kod: string;
  vkn: string;
}

interface FakeState {
  docs: Record<string, unknown>[];
  cari: FakeCari[];
  services: string[];
  eFatura: Record<string, unknown>;
  writes: string[];
  taxpayerCalls: number;
  onWrite?: (path: string, body: Record<string, unknown>) => unknown;
  onSql?: (sql: string) => unknown;
}

// Bu satıcının (vendor.taxId) carisi.
const ours = (kod: string): FakeCari => ({ kod, vkn: "1234567890" });

// Dokümandaki yanıt biçimleri (apidocs.mikro.com.tr, "Yanıt Modelleri").
const ok = (data: unknown) => ({ result: [{ StatusCode: 200, Data: data, ErrorMessage: "", IsError: false }] });
const sqlOk = (rows: unknown[]) => ok([{ SQLResult1: rows }]);
const taxpayer = (eFatura: boolean) => ok({ EFatura: eFatura, EArsiv: !eFatura, EIrsaliye: false, EKamuKurumu: false });

function state(overrides: Partial<FakeState> = {}): FakeState {
  return { docs: [], cari: [], services: ["GS.KOMISYON"], eFatura: taxpayer(false), writes: [], taxpayerCalls: 0, ...overrides };
}

function cariQueryResult(s: FakeState, sql: string): Record<string, unknown>[] {
  const vkn = /cari_vdaire_no = '([^']+)'/.exec(sql)?.[1];
  const prefix = /LEFT\(cari_kod, \d+\) = '([^']+)'/.exec(sql)?.[1];
  const code = /WHERE cari_kod = '([^']+)'/.exec(sql)?.[1];
  return s.cari
    .filter((c) => (vkn === undefined || c.vkn === vkn) && (prefix === undefined || c.kod.startsWith(prefix)) && (code === undefined || c.kod === code))
    .map((c) => ({ cari_kod: c.kod }));
}

// Sahte MikroAPI: SqlVeriOkuV2 sorgusuna göre satır döndürür, yazmaları kaydeder.
function fakeMikro(s: FakeState) {
  return vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (path.endsWith("SqlVeriOkuV2")) {
      const sql = String(body.SQLSorgu);
      const custom = s.onSql?.(sql);
      if (custom !== undefined) return Response.json(custom);
      if (sql.includes("CARI_HESAP_HAREKETLERI")) {
        const ref = /cha_aciklama = '([^']+)'/.exec(sql)![1];
        return Response.json(sqlOk(s.docs.filter((doc) => doc.ref === ref).map(({ ref: _ref, ...row }) => row)));
      }
      if (sql.includes("HIZMET_HESAPLARI")) {
        const code = /hiz_kod = '([^']+)'/.exec(sql)![1];
        return Response.json(sqlOk(s.services.filter((c) => c === code).map((c) => ({ hiz_kod: c }))));
      }
      return Response.json(sqlOk(cariQueryResult(s, sql)));
    }
    if (path.endsWith("EMukellefSorgulamaV2")) {
      s.taxpayerCalls++;
      return Response.json(s.eFatura);
    }
    s.writes.push(path);
    const result = s.onWrite?.(path, body);
    if (result === undefined && path.endsWith("CariKaydetV2")) {
      for (const c of (body.Mikro as { cariler: { cari_kod: string; cari_vdaire_no: string }[] }).cariler) s.cari.push({ kod: c.cari_kod, vkn: c.cari_vdaire_no });
      return Response.json(ok({ cariGuid: [{ cariGuid: "C-1" }] }));
    }
    if (result === undefined && path.endsWith("FaturaKaydetV3")) {
      const evrak = (body.Mikro as { evraklar: Record<string, unknown>[] }).evraklar[0]!;
      s.docs.push({ ref: evrak.cha_aciklama, guid: "AAAA-1", seri: evrak.cha_evrakno_seri, sira: 42, cari: evrak.cha_kod });
      return Response.json(ok({ list: [{ guid: "AAAA-1", evrakno_seri: evrak.cha_evrakno_seri, evrakno_sira: "42" }] }));
    }
    return Response.json(result ?? ok(null));
  });
}

const codes = (s: FakeState) => s.cari.map((c) => c.kod);

function provider(fetchImpl: ReturnType<typeof vi.fn>, loadVendor = async (): Promise<MikroVendorRecord | null> => vendor) {
  const client = new MikroClient({ baseUrl: "http://mikro:8094", apiKey: "k", firmaKodu: "SKYWO", kullaniciKodu: "API", sifre: "s", fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 100 });
  return new MikroAccountingProvider({
    client,
    mapper,
    template: DEFAULT_SERVICE_INVOICE_TEMPLATE,
    cariMusteriOneki: "120.01.",
    cariTedarikciOneki: "320.01.",
    seriEfatura: "SYA",
    seriEarsiv: "SYE",
    kdvPntr: 4,
    loadVendor,
  });
}

const live = { dryRun: false, mustReconcile: false };

describe("MikroAccountingProvider", () => {
  it("opens the customer and supplier caris, writes an e-Arşiv commission invoice and links Mikro's number", async () => {
    const s = state();
    const result = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live);
    expect(s.writes).toEqual(["/API/APIMethods/CariKaydetV2", "/api/APIMethods/FaturaKaydetV3"]);
    expect(codes(s)).toEqual(["120.01.O007", "320.01.O007"]);
    expect(s.docs[0]).toMatchObject({ seri: "SYE", cari: "120.01.O007" });
    expect(result).toEqual({
      status: "done",
      refs: [
        { entityType: "order_item", entityId: 55, documentKind: "mikro_commission_invoice", externalId: "AAAA-1", externalNumber: "SYE-42", metadata: { ref: "GS-K-55", cariKod: "120.01.O007", gross: "100.00", net: "83.33", vat: "16.67" } },
        { entityType: "vendor", entityId: 7, documentKind: "mikro_cari", externalId: "120.01.O007", externalNumber: "120.01.O007", metadata: { tedarikciKod: "320.01.O007" } },
      ],
    });
  });

  it("uses the e-Fatura series for a registered taxpayer and caches the lookup", async () => {
    const s = state({ eFatura: taxpayer(true) });
    const p = provider(fakeMikro(s));
    await p.syncEvent(deliveredEvent, live);
    await p.syncEvent({ ...deliveredEvent, payload: { ...(deliveredEvent.payload as object), orderItemId: 56 } }, live);
    expect(s.docs.map((d) => d.seri)).toEqual(["SYA", "SYA"]);
    expect(s.taxpayerCalls).toBe(1);
  });

  it("also understands the older message-style taxpayer answers", async () => {
    const registered = state({ eFatura: { success: true, message: "Mükellef e-fatura sisteminde kayıtlıdır." } });
    await provider(fakeMikro(registered)).syncEvent(deliveredEvent, live);
    expect(registered.docs[0]).toMatchObject({ seri: "SYA" });
  });

  it("treats a 'not registered' failure answer as e-Arşiv and an unclear answer as a retryable error", async () => {
    const notRegistered = state({ eFatura: { success: false, message: "Mükellef bulunamadı" } });
    await provider(fakeMikro(notRegistered)).syncEvent(deliveredEvent, live);
    expect(notRegistered.docs[0]).toMatchObject({ seri: "SYE" });

    const unclear = state({ eFatura: { success: true, message: "İşlem tamam" } });
    const error = await provider(fakeMikro(unclear)).syncEvent(deliveredEvent, live).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountingError);
    expect(error).toMatchObject({ code: "MIKRO_MUKELLEF_BELIRSIZ", retryable: true, unknownOutcome: false });
    expect(unclear.writes).toEqual([]);
  });

  it("keeps the cari code stored earlier even if the vendor's title changed", async () => {
    const s = state({ cari: [ours("120.01.F007"), ours("320.01.F007")] });
    await provider(fakeMikro(s), async () => ({ ...vendor, mikroCariKod: "120.01.F007" })).syncEvent(deliveredEvent, live);
    expect(s.writes).toEqual(["/api/APIMethods/FaturaKaydetV3"]);
    expect(s.docs[0]).toMatchObject({ cari: "120.01.F007" });
  });

  it("opens only the missing supplier cari", async () => {
    const s = state({ cari: [ours("120.01.O007")] });
    await provider(fakeMikro(s)).syncEvent(deliveredEvent, live);
    expect(codes(s)).toEqual(["120.01.O007", "320.01.O007"]);
  });

  it("does not write when the service card is missing, and retries later", async () => {
    const s = state({ services: [] });
    const error = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "MIKRO_HIZMET_KARTI_YOK", retryable: true });
    expect(s.writes).toEqual([]);
  });

  it("does not write again when Mikro already has the document (retry after a timeout)", async () => {
    const s = state({ docs: [{ ref: "GS-K-55", guid: "AAAA-1", seri: "SYE", sira: 42, cari: "120.01.O007" }] });
    const result = await provider(fakeMikro(s)).syncEvent(deliveredEvent, { dryRun: false, mustReconcile: true });
    expect(s.writes).toEqual([]);
    expect(result).toMatchObject({ status: "done", refs: [{ externalId: "AAAA-1", externalNumber: "SYE-42" }, { documentKind: "mikro_cari" }] });
  });

  it("asks a human when the same reference already exists twice", async () => {
    const twin = { ref: "GS-K-55", guid: "X", seri: "SYE", sira: 1, cari: "120.01.O007" };
    const s = state({ docs: [twin, { ...twin, guid: "Y", sira: 2 }] });
    expect(await provider(fakeMikro(s)).syncEvent(deliveredEvent, live)).toMatchObject({ status: "needs_review" });
    expect(s.writes).toEqual([]);
  });

  it("never resends when Mikro says OK but the document cannot be found", async () => {
    const s = state({ cari: [ours("120.01.O007"), ours("320.01.O007")], onWrite: () => ({ result: ["200"] }) });
    const result = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live);
    expect(s.writes).toEqual(["/api/APIMethods/FaturaKaydetV3"]);
    expect(result).toEqual({ status: "needs_review", reason: "MIKRO_BELGE_DOGRULANAMADI:GS-K-55" });
  });

  it("writes nothing in dry-run but reports series and cari", async () => {
    const s = state();
    const result = await provider(fakeMikro(s)).syncEvent(deliveredEvent, { dryRun: true, mustReconcile: false });
    expect(s.writes).toEqual([]);
    expect(result).toMatchObject({ status: "skipped" });
    expect((result as { reason: string }).reason).toMatch(/^DRY_RUN: GS-K-55 100.00 TL, seri SYE \(e-Arşiv\), cari 120.01.O007 açılacak/);
  });

  it("holds the invoice for review when the vendor's tax identity is incomplete, without calling Mikro", async () => {
    const fetchImpl = fakeMikro(state());
    const result = await provider(fetchImpl, async () => ({ ...vendor, taxOffice: null, legalCity: null })).syncEvent(deliveredEvent, live);
    expect(result).toEqual({ status: "needs_review", reason: "SATICI_FATURA_BILGISI_EKSIK: vergi dairesi, il" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks for a manual credit note when a commission-invoiced item is refunded, and skips otherwise", async () => {
    const refund = { ...deliveredEvent, eventType: "refund.completed" as const, payload: { orderItemId: 55, refundId: 3 } };
    const invoiced = state({ docs: [{ ref: "GS-K-55", guid: "AAAA-1", seri: "SYE", sira: 42, cari: "120.01.O007" }] });
    const review = await provider(fakeMikro(invoiced)).syncEvent(refund, live);
    expect(review).toMatchObject({ status: "needs_review" });
    expect((review as { reason: string }).reason).toMatch(/^KOMISYONU_FATURALANMIS_KALEM_IADE_EDILDI: GS-K-55 \(SYE-42\)/);
    expect(invoiced.writes).toEqual([]);
    const notInvoiced = state();
    expect(await provider(fakeMikro(notInvoiced)).syncEvent(refund, live)).toEqual({ status: "skipped", reason: "URUN_FATURASINI_SATICI_KESER" });
  });

  it("returns skip plans without touching Mikro", async () => {
    const fetchImpl = fakeMikro(state());
    expect(await provider(fetchImpl).syncEvent({ ...deliveredEvent, eventType: "order.paid", payload: {} }, live)).toEqual({ status: "skipped", reason: "URUN_FATURASINI_SATICI_KESER" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces Mikro rejections as AccountingError so the outbox can classify them", async () => {
    const s = state({ cari: [ours("120.01.O007"), ours("320.01.O007")], onWrite: () => ({ result: [{ StatusCode: 400, Data: { list: [] }, ErrorMessage: "Evrak tarihi kapalı dönemde", IsError: true }] }) });
    const error = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountingError);
    expect(error).toMatchObject({ code: "MIKRO_REJECTED", unknownOutcome: false, retryable: false });
  });

  it("reuses a cari the accountant already opened for the same VKN instead of opening a second one", async () => {
    const s = state({ cari: [ours("120.01.O001"), { kod: "120.01.O007", vkn: "5555555555" }] });
    const result = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live);
    expect(s.docs[0]).toMatchObject({ cari: "120.01.O001" });
    expect(codes(s)).toEqual(["120.01.O001", "120.01.O007", "320.01.O001"]);
    expect(result).toMatchObject({ status: "done", refs: [{ metadata: { cariKod: "120.01.O001" } }, { externalId: "120.01.O001", metadata: { tedarikciKod: "320.01.O001" } }] });
  });

  it("never invoices someone else's cari: a taken code moves to the next free number of the same letter", async () => {
    // Aynı VKN'li diğer işletmenin (ör. Haliç Oto) müşterileri aynı firmada.
    const s = state({ cari: [{ kod: "120.01.O007", vkn: "5555555555" }, { kod: "120.01.O012", vkn: "6666666666" }, { kod: "120.01.OZEL", vkn: "7777777777" }] });
    await provider(fakeMikro(s)).syncEvent(deliveredEvent, live);
    expect(s.docs[0]).toMatchObject({ cari: "120.01.O013" });
    expect(codes(s).slice(3)).toEqual(["120.01.O013", "320.01.O013"]);
  });

  it("stops for the accountant when two caris share the vendor's VKN", async () => {
    const s = state({ cari: [ours("120.01.O001"), ours("120.01.O002")] });
    const error = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "MIKRO_CARI_BIRDEN_FAZLA", retryable: false, unknownOutcome: false });
    expect(s.writes).toEqual([]);
  });

  it("treats a lookup answer without the selected columns as an error, never as 'document exists'", async () => {
    // SQLResult sarmalayıcısı ya da tanınmayan satır "belge var" sayılırsa
    // fatura hiç yazılmadan olay done olurdu.
    const s = state({ onSql: (sql) => (sql.includes("CARI_HESAP_HAREKETLERI") ? ok([{ Sonuc: [{ x: 1 }] }]) : undefined) });
    const error = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "MIKRO_UNEXPECTED_RESPONSE", retryable: true });
    expect(s.writes).toEqual([]);
  });

  it("counts a multi-line invoice (same series/number) as one document", async () => {
    const line = { ref: "GS-K-55", guid: "AAAA-1", seri: "SYE", sira: 42, cari: "120.01.O007" };
    const s = state({ docs: [line, { ...line, guid: "AAAA-2" }] });
    expect(await provider(fakeMikro(s)).syncEvent(deliveredEvent, live)).toMatchObject({ status: "done", refs: [{ externalNumber: "SYE-42" }, {}] });
    expect(s.writes).toEqual([]);
  });

  it("keeps a timed-out invoice write as an unknown outcome (Mikro may still finish it)", async () => {
    const s = state({ cari: [ours("120.01.O007"), ours("320.01.O007")], onWrite: () => ({ result: [{ data: null, success: false, errorText: "MikroAPI - TimeOut" }] }) });
    const error = await provider(fakeMikro(s)).syncEvent(deliveredEvent, live).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "MIKRO_TIMEOUT", unknownOutcome: true, retryable: true });
  });
});

describe("Satıcı cari kartı", () => {
  it("lists exactly the missing invoice fields; TCKN sellers need no tax office", () => {
    expect(missingVendorTaxFields(vendor)).toEqual([]);
    expect(missingVendorTaxFields({ ...vendor, vendorType: "individual", taxId: "10000000146", taxOffice: null })).toEqual([]);
    expect(missingVendorTaxFields({ ...vendor, taxId: "12", legalAddress: "" })).toEqual(["vergi/TC kimlik no", "adres"]);
  });

  it("derives letter codes from the legal title, keeping a stored code's suffix", () => {
    expect(resolveVendorCari(vendor, "120.01.", "320.01.")).toEqual({ musteri: "120.01.O007", tedarikci: "320.01.O007" });
    expect(resolveVendorCari({ ...vendor, vendorType: "individual" }, "120.01.", "320.01.")).toEqual({ musteri: "120.01.A007", tedarikci: "320.01.A007" });
    expect(resolveVendorCari({ ...vendor, mikroCariKod: "120.01.F007" }, "120.01.", "320.01.")).toEqual({ musteri: "120.01.F007", tedarikci: "320.01.F007" });
    expect(resolveVendorCari({ ...vendor, mikroCariKod: "120.01.F007", mikroTedarikciKod: "320.01.F009" }, "120.01.", "320.01.")).toEqual({ musteri: "120.01.F007", tedarikci: "320.01.F009" });
  });

  it("picks the next free number of a letter, ignoring non-numeric codes", () => {
    expect(nextFreeCariCode("120.01.F", [])).toBe("120.01.F001");
    expect(nextFreeCariCode("120.01.F", ["120.01.F001", "120.01.f017", "120.01.FX", "120.01.F0099"])).toBe("120.01.F100");
  });

  it("uses the legal title per vendor type and splits long addresses into Mikro's 50-char fields", () => {
    const cari = buildCariRecord("120.01.O007", { ...vendor, legalAddress: "A".repeat(60) });
    expect(cari).toMatchObject({ cari_kod: "120.01.O007", cari_unvan1: "Örnek Tekstil Ltd. Şti.", cari_vdaire_adi: "Kadıköy", cari_vdaire_no: "1234567890", cari_CepTel: "5321112233" });
    const [adres] = cari.adres as Record<string, string>[];
    expect(adres!.adr_cadde).toHaveLength(50);
    expect(adres!.adr_sokak).toHaveLength(10);
  });
});
