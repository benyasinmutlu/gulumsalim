import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MikroClient, MikroError, detectMikroError, extractMikroRows, istanbulDay, mikroPasswordHash, mikroTimeoutSaniye, readMikroEnvelope, sqlLiteral } from "./mikro.client";

const SECRET = "Gizli-Sifre-123";
const API_KEY = "api-key-abcdef-123456";

function client(fetchImpl: typeof fetch, now = new Date("2026-12-14T09:00:00Z")) {
  return new MikroClient({
    baseUrl: "http://10.8.0.10:8094/",
    apiKey: API_KEY,
    firmaKodu: "SKYWO",
    kullaniciKodu: "API",
    sifre: SECRET,
    timeoutMs: 50,
    fetchImpl,
    now: () => now,
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Mikro şifre ve tarih", () => {
  it("hashes 'yyyy-MM-dd' + space + password with MD5 on the Istanbul day", () => {
    // 2026-12-13 22:30 UTC = 14 Aralık 01:30 İstanbul
    const at = new Date("2026-12-13T22:30:00Z");
    expect(istanbulDay(at)).toEqual({ year: 2026, iso: "2026-12-14", tr: "14.12.2026" });
    expect(mikroPasswordHash("123asd", at)).toBe(createHash("md5").update("2026-12-14 123asd").digest("hex"));
  });
});

describe("MikroClient", () => {
  it("merges credentials into body.Mikro and keeps root fields (SQLSorgu) outside", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse([{ cari_kod: "GS.S.1" }]));
    const rows = await client(fetchImpl as unknown as typeof fetch).sqlRows("SELECT TOP 1 cari_kod FROM CARI_HESAPLAR", 2026);
    expect(rows).toEqual([{ cari_kod: "GS.S.1" }]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://10.8.0.10:8094/Api/apiMethods/SqlVeriOkuV2");
    const body = JSON.parse(String(init.body));
    expect(body.SQLSorgu).toBe("SELECT TOP 1 cari_kod FROM CARI_HESAPLAR");
    expect(body.Mikro).toMatchObject({ ApiKey: API_KEY, CalismaYili: 2026, FirmaKodu: "SKYWO", KullaniciKodu: "API", FirmaNo: 0, SubeNo: 0 });
    expect(body.Mikro.Sifre).toBe(mikroPasswordHash(SECRET, new Date("2026-12-14T09:00:00Z")));
    expect(body.TimeoutSaniye).toBe(10);
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it("sends CalismaYili as a string when the endpoint example uses strings", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ result: ["200"] }));
    await client(fetchImpl as unknown as typeof fetch).post("/API/APIMethods/CariKaydetV2", { Mikro: { cariler: [] } }, { mode: "write", calismaYili: 2027, calismaYiliTipi: "string" });
    const body = JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.Mikro.CalismaYili).toBe("2027");
    expect(body.Mikro.cariler).toEqual([]);
  });

  it("never lets a template override credentials", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    await client(fetchImpl as unknown as typeof fetch).post("/api/APIMethods/FaturaKaydetV3", { Mikro: { ApiKey: "sahte", evraklar: [] } }, { mode: "write" });
    const body = JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.Mikro.ApiKey).toBe(API_KEY);
  });

  it("marks a write timeout as unknown outcome, a read timeout as plain retryable", async () => {
    const hang = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    const c = client(hang as unknown as typeof fetch);
    await expect(c.post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" })).rejects.toMatchObject({ code: "MIKRO_TIMEOUT", unknownOutcome: true, retryable: true });
    await expect(c.post("/Api/apiMethods/SqlVeriOkuV2", { Mikro: {} }, { mode: "read" })).rejects.toMatchObject({ code: "MIKRO_TIMEOUT", unknownOutcome: false, retryable: true });
  });

  it("classifies HTTP errors: 5xx write = unknown outcome, 429 = retryable without unknown outcome, 400 = permanent", async () => {
    const c = (status: number) => client((async () => jsonResponse("hata", status)) as unknown as typeof fetch);
    await expect(c(503).post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" })).rejects.toMatchObject({ code: "MIKRO_HTTP_TRANSIENT", unknownOutcome: true, retryable: true });
    await expect(c(429).post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" })).rejects.toMatchObject({ code: "MIKRO_HTTP_TRANSIENT", unknownOutcome: false, retryable: true });
    await expect(c(400).post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" })).rejects.toMatchObject({ code: "MIKRO_HTTP_ERROR", unknownOutcome: false, retryable: false });
  });

  it("treats an error flag in a 200 body as a rejection, and an invalid API key as a retryable auth error", async () => {
    const rejected = client((async () => jsonResponse({ result: [{ StatusCode: 200, IsError: true, ErrorMessage: "Cari kodu bulunamadı" }] })) as unknown as typeof fetch);
    await expect(rejected.post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" })).rejects.toMatchObject({ code: "MIKRO_REJECTED", retryable: false });
    const auth = client((async () => jsonResponse({ ErrorMessage: "Geçersiz api key", IsError: true })) as unknown as typeof fetch);
    await expect(auth.post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" })).rejects.toMatchObject({ code: "MIKRO_AUTH", retryable: true, unknownOutcome: false });
  });

  it("retries an auth failure once with the neighbouring day's hash near Istanbul midnight", async () => {
    // 23:55 İstanbul: Mikro sunucusu çoktan ertesi güne geçmiş olabilir.
    const now = new Date("2026-12-14T20:55:00Z");
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const sifre = JSON.parse(String(init.body)).Mikro.Sifre;
      calls.push(sifre);
      return sifre === mikroPasswordHash(SECRET, new Date("2026-12-15T09:00:00Z")) ? jsonResponse([]) : jsonResponse("Unauthorized", 401);
    });
    const rows = await client(fetchImpl as unknown as typeof fetch, now).sqlRows("SELECT TOP 1 cari_kod FROM CARI_HESAPLAR");
    expect(rows).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("does not retry auth failures in the middle of the day", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse("Unauthorized", 401));
    await expect(client(fetchImpl as unknown as typeof fetch).sqlRows("SELECT TOP 1 cari_kod FROM CARI_HESAPLAR")).rejects.toMatchObject({ code: "MIKRO_AUTH" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("masks the API key, the password and any MD5 hash in error messages", async () => {
    const leaky = client((async () => jsonResponse({ IsError: true, ErrorMessage: `Hata: ${API_KEY} ${SECRET} ${"a".repeat(32)}` })) as unknown as typeof fetch);
    const error = (await leaky.post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" }).catch((e: unknown) => e)) as MikroError;
    expect(error).toBeInstanceOf(MikroError);
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toMatch(/[a-f0-9]{32}/);
  });

  it("refuses non-SELECT SQL and unsafe literal values", async () => {
    const c = client((async () => jsonResponse([])) as unknown as typeof fetch);
    await expect(c.sqlRows("DELETE FROM CARI_HESAPLAR")).rejects.toMatchObject({ code: "MIKRO_UNSAFE_SQL" });
    await expect(c.sqlRows("SELECT 1; DROP TABLE X")).rejects.toMatchObject({ code: "MIKRO_UNSAFE_SQL" });
    expect(() => sqlLiteral("GS-K-1' OR '1'='1")).toThrow(MikroError);
    expect(sqlLiteral("GS-K-12")).toBe("'GS-K-12'");
  });

  it("never treats an unrecognised read response as 'no rows'", async () => {
    const c = client((async () => jsonResponse({ result: ["200"] })) as unknown as typeof fetch);
    await expect(c.sqlRows("SELECT TOP 1 cari_kod FROM CARI_HESAPLAR")).rejects.toMatchObject({ code: "MIKRO_UNEXPECTED_RESPONSE", retryable: true });
  });

  it("rejects a malformed base URL or missing secrets at construction", () => {
    expect(() => new MikroClient({ baseUrl: "ftp://x", apiKey: "k", firmaKodu: "F", kullaniciKodu: "U", sifre: "s" })).toThrow(MikroError);
    expect(() => new MikroClient({ baseUrl: "http://x:8094", apiKey: "", firmaKodu: "F", kullaniciKodu: "U", sifre: "s" })).toThrow(/MIKRO_API_KEY/);
  });
});

// apidocs.mikro.com.tr "Yanıt Modelleri" sayfalarındaki örnek gövdeler.
const DOC = {
  sqlRows: { result: [{ StatusCode: 200, Data: [{ SQLResult1: [{ cari_kod: "120.01.F001" }, { cari_kod: "120.01.F002" }] }], ErrorMessage: "", IsError: false }] },
  sqlEmpty: { result: [{ StatusCode: 200, Data: [{ SQLResult1: [] }], ErrorMessage: "", IsError: false }] },
  writeTimeout: { result: [{ data: null, success: false, errorText: "MikroAPI - TimeOut" }] },
  readTimeout: { result: [{ data: null, success: false, errorText: "MikroAPI - TimeOut (Reader)" }] },
  apiKeyMissing: { result: [{ data: null, success: false, errorText: "Json da ApiKey bilgisi eksik!" }] },
  loginMissing: { result: [{ data: null, success: false, errorText: "Json da Login bilgileri eksik! FirmaKodu, KullaniciKodu, Şifre, CalismaYili bilgilerini içermeli." }] },
  wrongPassword: { result: [{ StatusCode: 401, Data: null, ErrorMessage: "connection error - Şifre Hatalı!", IsError: true }] },
  invalidKey: { result: [{ StatusCode: 401, Data: null, ErrorMessage: "connection error - Geçersiz ApiKey!", IsError: true }] },
  licenceSeats: { result: [{ StatusCode: 401, Data: null, ErrorMessage: "connection error - MikroAPI lisans sayınız : 2, aktif kullanıcı sayısı : 2 olduğundan sisteme giremezsiniz!", IsError: true }] },
  serverError: { result: [{ StatusCode: 401, Data: null, ErrorMessage: "String or binary data would be truncated. - ", IsError: true }] },
  businessRule: { result: [{ StatusCode: 400, Data: null, ErrorMessage: "1. Satır : Cari kodu: YCK141 ,Gönderilen cari sistemde mevcuttur!", IsError: true }] },
  ruleWithUserWord: { result: [{ StatusCode: 400, Data: null, ErrorMessage: "1. Satır : Plasiyer kullanıcı kodu tanımsız", IsError: true }] },
  deleteInfo: { result: [{ StatusCode: 200, Data: { list: [] }, ErrorMessage: "6F1C Silme başarılı.", IsError: false }] },
  taxpayerYes: { result: [{ StatusCode: 200, Data: { EFatura: true, EArsiv: false, EIrsaliye: true, EKamuKurumu: false }, ErrorMessage: "", IsError: false }] },
  taxpayerNo: { result: [{ StatusCode: 200, Data: { EFatura: false, EArsiv: true, EIrsaliye: false, EKamuKurumu: false }, ErrorMessage: "", IsError: false }] },
};

describe("MikroClient - dokümandaki yanıt modelleri", () => {
  const answer = (body: unknown) => client((async () => jsonResponse(body)) as unknown as typeof fetch);
  const write = (body: unknown) => answer(body).post("/api/APIMethods/FaturaKaydetV3", { Mikro: {} }, { mode: "write" });
  const read = (body: unknown) => answer(body).post("/Api/apiMethods/SqlVeriOkuV2", { Mikro: {} }, { mode: "read" });

  it("reads SqlVeriOkuV2 rows from Data[0].SQLResult1 and an empty result set as no rows", async () => {
    expect(await answer(DOC.sqlRows).sqlRows("SELECT cari_kod FROM CARI_HESAPLAR", 2026, ["cari_kod"])).toEqual([{ cari_kod: "120.01.F001" }, { cari_kod: "120.01.F002" }]);
    expect(await answer(DOC.sqlEmpty).sqlRows("SELECT cari_kod FROM CARI_HESAPLAR", 2026, ["cari_kod"])).toEqual([]);
  });

  it("never hands back the SQLResult wrapper as a row, and rejects rows without the selected columns", async () => {
    expect(extractMikroRows({ result: [{ StatusCode: 200, Data: [{ SQLResult1: [] }] }] })).toEqual([]);
    expect(extractMikroRows({ result: [{ StatusCode: 200, Data: [{ SQLResult1: "bozuk" }] }] })).toBeNull();
    expect(extractMikroRows({ result: [{ StatusCode: 200, Data: [{ SQLResult1: "bozuk" }], ErrorMessage: "", IsError: false }] })).toBeNull();
    await expect(answer(DOC.sqlRows).sqlRows("SELECT cari_kod FROM CARI_HESAPLAR", 2026, ["hiz_kod"])).rejects.toMatchObject({ code: "MIKRO_UNEXPECTED_RESPONSE" });
  });

  it("maps Mikro's own timeout: write = unknown outcome, read = plain retry", async () => {
    await expect(write(DOC.writeTimeout)).rejects.toMatchObject({ code: "MIKRO_TIMEOUT", unknownOutcome: true, retryable: true });
    await expect(read(DOC.readTimeout)).rejects.toMatchObject({ code: "MIKRO_TIMEOUT", unknownOutcome: false, retryable: true });
  });

  it("maps credential, key and licence answers (HTTP 200, StatusCode 401) to retryable auth errors", async () => {
    for (const body of [DOC.apiKeyMissing, DOC.loginMissing, DOC.wrongPassword, DOC.invalidKey, DOC.licenceSeats]) {
      await expect(write(body)).rejects.toMatchObject({ code: "MIKRO_AUTH", unknownOutcome: false, retryable: true });
    }
  });

  it("keeps an unexpected server error (StatusCode 401 without a login message) apart from auth", async () => {
    await expect(write(DOC.serverError)).rejects.toMatchObject({ code: "MIKRO_SERVER_ERROR", unknownOutcome: false, retryable: false });
    await expect(read(DOC.serverError)).rejects.toMatchObject({ code: "MIKRO_SERVER_ERROR", retryable: true });
  });

  it("treats business-rule errors as permanent rejections even when they mention a user", async () => {
    await expect(write(DOC.businessRule)).rejects.toMatchObject({ code: "MIKRO_REJECTED", retryable: false });
    await expect(write(DOC.ruleWithUserWord)).rejects.toMatchObject({ code: "MIKRO_REJECTED", retryable: false });
  });

  it("decides success by IsError, not by a non-empty ErrorMessage", async () => {
    await expect(write(DOC.deleteInfo)).resolves.toMatchObject({ status: 200 });
    expect(readMikroEnvelope(DOC.deleteInfo)).toMatchObject({ kind: "standard", ok: true });
    expect(readMikroEnvelope(DOC.writeTimeout)).toMatchObject({ kind: "alternative", ok: false, message: "MikroAPI - TimeOut" });
  });

  it("reads e-invoice registration from Data.EFatura", async () => {
    expect(await answer(DOC.taxpayerYes).isEInvoiceTaxpayer("1234567890")).toBe(true);
    expect(await answer(DOC.taxpayerNo).isEInvoiceTaxpayer("12345678901")).toBe(false);
  });

  it("retries a documented wrong-password answer with the neighbouring day's hash near midnight", async () => {
    const now = new Date("2026-12-14T20:55:00Z");
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const sifre = JSON.parse(String(init.body)).Mikro.Sifre;
      return jsonResponse(sifre === mikroPasswordHash(SECRET, new Date("2026-12-15T09:00:00Z")) ? DOC.sqlEmpty : DOC.wrongPassword);
    });
    expect(await client(fetchImpl as unknown as typeof fetch, now).sqlRows("SELECT TOP 1 cari_kod FROM CARI_HESAPLAR")).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("asks Mikro to give up 5 s before our own HTTP timeout, within 10-600 s", () => {
    expect(mikroTimeoutSaniye(45_000)).toBe(40);
    expect(mikroTimeoutSaniye(1_000)).toBe(10);
    expect(mikroTimeoutSaniye(10_000_000)).toBe(600);
  });
});

describe("Mikro yanıt ayrıştırma", () => {
  it("finds rows in the usual wrappers", () => {
    expect(extractMikroRows([{ a: 1 }])).toEqual([{ a: 1 }]);
    expect(extractMikroRows([])).toEqual([]);
    expect(extractMikroRows({ result: [{ a: 1 }] })).toEqual([{ a: 1 }]);
    expect(extractMikroRows({ result: [{ StatusCode: 200, Data: [{ a: 1 }] }] })).toEqual([{ a: 1 }]);
    expect(extractMikroRows({ Data: "[{\"a\":1}]" })).toEqual([{ a: 1 }]);
    expect(extractMikroRows({ success: true, data: [] })).toEqual([]);
    expect(extractMikroRows({ result: ["200"] })).toBeNull();
    expect(extractMikroRows("ok")).toBeNull();
  });

  it("detects errors in the common .NET shapes and ignores success bodies", () => {
    expect(detectMikroError({ result: ["200"] })).toBeNull();
    expect(detectMikroError({ success: true, data: [] })).toBeNull();
    expect(detectMikroError({ errors: [] })).toBeNull();
    expect(detectMikroError({ success: false, message: "Olmadı" })).toBe("Olmadı");
    expect(detectMikroError({ result: [{ StatusCode: "500", ErrorMessage: "Sunucu" }] })).toBe("Sunucu");
    expect(detectMikroError({ status: "error", message: "x" })).toBe("x");
    expect(detectMikroError({ error: "Geçersiz istek" })).toBe("Geçersiz istek");
  });
});
