import { XMLParser } from "fast-xml-parser";

const UPLOAD_NS = "http://kabul.ptt.gov.tr";
const UPLOAD_XSD_NS = "http://kabul.ptt.gov.tr/xsd";
const TRACKING_NS = "http://takip.ptt.gov.tr";
const TRACKING_XSD_NS = "http://takip.ptt.gov.tr/xsd";
const SOAP_NS = "http://www.w3.org/2003/05/soap-envelope";

export const PTT_ENDPOINTS = {
  test: {
    upload: "https://pttws.ptt.gov.tr/PttVeriYuklemeTest/services/Sorgu",
    tracking: "https://pttws.ptt.gov.tr/GonderiTakipV2Test/services/Sorgu",
  },
  production: {
    upload: "https://pttws.ptt.gov.tr/PttVeriYukleme/services/Sorgu",
    tracking: "https://pttws.ptt.gov.tr/GonderiTakipV2/services/Sorgu",
  },
} as const;

export interface PttClientOptions {
  environment: keyof typeof PTT_ENDPOINTS;
  customerId: string;
  password: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  uploadUrl?: string;
  trackingUrl?: string;
}

export interface PttSender {
  name: string;
  address: string;
  city: string;
  district: string;
  phone: string;
  email?: string;
  postalCode?: string;
}

export interface PttRecipient extends PttSender {}

export interface PttPackage {
  weightGrams: number;
  widthCm?: number;
  lengthCm?: number;
  heightCm?: number;
  desi?: number;
}

export interface PttRegistrationInput {
  fileName: string;
  reference: string;
  recipient: PttRecipient;
  sender: PttSender;
  package: PttPackage;
}

export interface PttRegistrationResult {
  // PTT test servisi, barkod aralığı tanımlı olmayan müşterilerde başarılı
  // kabul (kod=1) sırasında barkodu boş bırakıp referans sorgu bağlantısını
  // açıklamada döndürebiliyor. Barkod bu durumda referans takibiyle alınır.
  barcode: string | null;
  code: number;
  description: string;
}

export interface PttDeletionResult {
  code: number;
  description: string;
  // true: PTT kaydı sildi (hataKodu=1). false: PTT bu referansla silinecek
  // bir kayıt olmadığını söyledi (açıklama "bulunamadı" vb.). Diğer bütün
  // yanıtlar PttError olarak atılır.
  deleted: boolean;
}

export interface PttTrackingEvent {
  sequence: number | null;
  statusId: string | null;
  description: string;
  location: string | null;
  date: string | null;
}

export interface PttTrackingResult {
  found: boolean;
  barcode: string | null;
  reference: string | null;
  resultCode: number;
  description: string;
  deliveredTo: string | null;
  events: PttTrackingEvent[];
}

export class PttError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly unknownOutcome = false,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "PttError";
  }
}

function escapeXml(value: string | number): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function normalizePttPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  const normalized = digits.startsWith("90") && digits.length === 12 ? digits.slice(2) : digits.startsWith("0") ? digits.slice(1) : digits;
  if (!/^\d{10}$/.test(normalized)) {
    throw new PttError("Telefon numarası PTT için başında 0 olmadan 10 hane olmalı", "PTT_INVALID_PHONE");
  }
  return normalized;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new PttError(`${name} sıfırdan büyük olmalı`, "PTT_INVALID_PACKAGE");
  return Math.ceil(value);
}

function requiredText(value: string, name: string, min: number, max: number): string {
  const normalized = value.trim();
  if (normalized.length < min || normalized.length > max) {
    throw new PttError(`${name} ${min}-${max} karakter olmalı`, "PTT_INVALID_ADDRESS");
  }
  return normalized;
}

function optionalText(value: string | undefined, name: string, max: number): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  if (normalized.length > max) throw new PttError(`${name} en fazla ${max} karakter olmalı`, "PTT_INVALID_ADDRESS");
  return normalized;
}

function senderNameParts(fullName: string): { firstName: string; lastName?: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { firstName: parts[0] ?? "" };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts.at(-1) };
}

function element(name: string, value: string | number | undefined): string {
  return value === undefined || value === "" ? "" : `<xsd:${name}>${escapeXml(value)}</xsd:${name}>`;
}

function soapEnvelope(body: string, namespace: string, xsdNamespace: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<soap:Envelope xmlns:soap="${SOAP_NS}" xmlns:svc="${namespace}" xmlns:xsd="${xsdNamespace}"><soap:Header/><soap:Body>${body}</soap:Body></soap:Envelope>`;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function asString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "object") return null;
  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : null;
}

function asNumber(value: unknown, fallback = -1): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asOptionalNumber(value: unknown): number | null {
  const text = asString(value);
  if (text === null) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function asBoolean(value: unknown): boolean | null {
  if (value === true || value === false) return value;
  const text = asString(value)?.toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  return null;
}

// fast-xml-parser öznitelikli öğeyi (SOAP 1.2 <Text xml:lang="..">) bir
// { "#text": ... } nesnesi olarak, birden çok dil varsa dizi olarak döndürür.
function textOf(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = textOf(entry);
      if (text) return text;
    }
    return null;
  }
  if (value && typeof value === "object") return asString((value as Record<string, unknown>)["#text"]);
  return asString(value);
}

// Fault Detail içindeki ilk Message (WSDL: SorguException > Exception.Message).
function detailMessage(value: unknown, depth = 0): string | null {
  if (!value || typeof value !== "object" || depth > 6) return null;
  const record = value as Record<string, unknown>;
  for (const key of ["Message", "message"]) {
    const text = textOf(record[key]);
    if (text) return text;
  }
  for (const child of Object.values(record)) {
    const text = detailMessage(child, depth + 1);
    if (text) return text;
  }
  return null;
}

function soapFaultMessage(fault: Record<string, any>): string {
  const reason = textOf(fault?.Reason?.Text) ?? textOf(fault?.faultstring);
  const detail = detailMessage(fault?.Detail ?? fault?.detail);
  if (reason && detail && !reason.includes(detail) && !detail.includes(reason)) return `${reason}: ${detail}`;
  return detail ?? reason ?? "PTT SOAP hatası";
}

// PTT metinleri hem Türkçe karakterli ("ŞİFRE") hem ASCII büyük harfli
// ("SIFRE", "TESLIM EDILDI") gelebilir: karşılaştırma için küçük harfe
// çevrilip Türkçe harfler ASCII karşılığına indirgenir.
export function foldPttText(value: string | null | undefined): string {
  return (value ?? "")
    .toLocaleLowerCase("tr-TR")
    .replace(/\u0307/g, "")
    .replace(/ı/g, "i")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u");
}

const AUTH_FAILURE_PATTERN = /sifre|parola|yetki|kullanici adi|password|unauthori[sz]ed|authenticat/;
const NOT_FOUND_PATTERN = /bulunamad|bulunmamakta|bulunmuyor|kayit yok|kaydi yok|mevcut degil|not found/;

// Kimlik doğrulama reddi (yanlış/ayrı takip şifresi gibi): kayıt sonucu
// belirsiz sayılmaz, takip turunda error seviyesinde loglanır.
export function isPttAuthFailureText(value: string): boolean {
  return AUTH_FAILURE_PATTERN.test(foldPttText(value));
}

function isPttNotFoundText(value: string): boolean {
  return NOT_FOUND_PATTERN.test(foldPttText(value));
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  parseTagValue: true,
  trimValues: true,
});

function parseXml(xml: string): Record<string, any> | null {
  try {
    const parsed = parser.parse(xml);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// PTT takip hareketinde tarih (ITARIH) ve saat (ISAAT, WSDL OutputDongu)
// ayrı alanlardır. Saat "SS:dd(:ss)" ya da sayıya çevrilmiş "SSdd(ss)"
// gelebilir; okunabiliyorsa tarihe eklenir (bkz. delivery-rules parsePttDate).
function eventTime(value: unknown): string | null {
  const text = asString(value);
  if (!text) return null;
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) return text;
  if (/^\d{3,6}$/.test(text)) {
    const padded = text.padStart(text.length <= 4 ? 4 : 6, "0");
    return padded.match(/\d{2}/g)!.join(":");
  }
  return null;
}

function eventDate(event: Record<string, unknown>): string | null {
  const date = asString(event.ITARIH);
  if (!date) return null;
  const time = eventTime(event.ISAAT);
  return time && !/\d{1,2}:\d{2}/.test(date) ? `${date} ${time}` : date;
}

interface PttHttpResponse {
  ok: boolean;
  status: number;
  text: string;
}

// PttClientOptions.customerId: WSDL'de musteriId xs:int.
export const PTT_CUSTOMER_ID_MAX = 2_147_483_647;

export class PttClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly uploadUrl: string;
  private readonly trackingUrl: string;

  constructor(private readonly options: PttClientOptions) {
    if (!/^\d{9,10}$/.test(options.customerId) || Number(options.customerId) > PTT_CUSTOMER_ID_MAX) {
      throw new PttError(`PTT müşteri numarası 9-10 haneli ve en fazla ${PTT_CUSTOMER_ID_MAX} olmalı`, "PTT_INVALID_CUSTOMER_ID");
    }
    if (!options.password) throw new PttError("PTT şifresi yapılandırılmamış", "PTT_NOT_CONFIGURED");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.uploadUrl = options.uploadUrl ?? PTT_ENDPOINTS[options.environment].upload;
    this.trackingUrl = options.trackingUrl ?? PTT_ENDPOINTS[options.environment].tracking;
  }

  private safeMessage(value: string): string {
    return value
      .replaceAll(this.options.customerId, "[PTT_MUSTERI]")
      .replaceAll(this.options.password, "[PTT_SECRET]");
  }

  // Yanıt gövdesi HTTP durumundan ÖNCE okunur: SOAP 1.2 / Axis2, WSDL'deki
  // SorguException fault'unu HTTP 500 ile döndürür. Fault, PTT'nin isteği
  // işleyip reddettiği kesin bir sonuçtur (unknownOutcome=false); PTT'nin
  // metni (kimlik bilgileri maskelenmiş) hataya taşınır. Fault olmayan 5xx,
  // zaman aşımı ya da çözülemeyen/eksik 200 yanıtı ise kayıt çağrısında
  // (mayHaveCommitted) sonucu belirsiz sayılır ve referansla uzlaştırılır.
  private interpret(response: PttHttpResponse, responseName: string, mayHaveCommitted: boolean): Record<string, unknown> {
    const parsed = parseXml(response.text);
    const fault = parsed?.Envelope?.Body?.Fault;
    if (fault && typeof fault === "object") {
      const message = this.safeMessage(soapFaultMessage(fault)).slice(0, 300);
      throw new PttError(message, isPttAuthFailureText(message) ? "PTT_AUTH_FAILED" : "PTT_SOAP_FAULT");
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new PttError(`PTT servisi HTTP ${response.status} döndürdü (kimlik doğrulama reddedildi)`, "PTT_AUTH_FAILED");
      }
      const retryable = response.status >= 500 || response.status === 408 || response.status === 429;
      throw new PttError(`PTT servisi HTTP ${response.status} döndürdü`, "PTT_HTTP_ERROR", mayHaveCommitted && retryable, retryable);
    }
    if (!parsed?.Envelope) throw new PttError("PTT geçersiz XML yanıtı döndürdü", "PTT_INVALID_XML", mayHaveCommitted, true);
    const result = parsed.Envelope.Body?.[responseName]?.return;
    if (!result || typeof result !== "object") {
      throw new PttError("PTT yanıtında beklenen sonuç alanı yok", "PTT_INVALID_RESPONSE", mayHaveCommitted, true);
    }
    return result as Record<string, unknown>;
  }

  private async call(url: string, action: string, body: string, mayHaveCommitted: boolean): Promise<PttHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": `application/soap+xml; charset=UTF-8; action="${action}"`,
          accept: "application/soap+xml, text/xml",
        },
        body,
        signal: controller.signal,
      });
      const text = await response.text();
      return { ok: response.ok, status: response.status, text };
    } catch (error) {
      if (error instanceof PttError) throw error;
      const timedOut = error instanceof Error && error.name === "AbortError";
      throw new PttError(
        timedOut ? "PTT servisi zaman aşımına uğradı" : "PTT servisine ulaşılamadı",
        timedOut ? "PTT_TIMEOUT" : "PTT_NETWORK_ERROR",
        mayHaveCommitted,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async registerShipment(input: PttRegistrationInput): Promise<PttRegistrationResult> {
    if (!/^[A-Za-z0-9._-]{1,50}$/.test(input.fileName)) {
      throw new PttError("PTT dosya adı 1-50 güvenli karakterden oluşmalı", "PTT_INVALID_FILE_NAME");
    }
    if (!/^[A-Za-z0-9]{1,100}$/.test(input.reference)) {
      throw new PttError("PTT müşteri referansı 1-100 ASCII harf/rakamdan oluşmalı", "PTT_INVALID_REFERENCE");
    }
    const recipientPhone = normalizePttPhone(input.recipient.phone);
    const senderPhone = normalizePttPhone(input.sender.phone);
    const recipientName = requiredText(input.recipient.name, "Alıcı adı", 5, 100);
    const recipientAddress = requiredText(input.recipient.address, "Alıcı adresi", 5, 255);
    const recipientCity = requiredText(input.recipient.city, "Alıcı ili", 3, 100);
    // İki harfli ilçeler var (Trabzon "Of"); alt sınır 2.
    const recipientDistrict = requiredText(input.recipient.district, "Alıcı ilçesi", 2, 100);
    const recipientEmail = optionalText(input.recipient.email, "Alıcı e-postası", 100);
    const senderName = requiredText(input.sender.name, "Gönderici adı", 1, 100);
    const senderAddress = requiredText(input.sender.address, "Gönderici adresi", 1, 255);
    const senderCity = requiredText(input.sender.city, "Gönderici ili", 1, 30);
    const senderDistrict = requiredText(input.sender.district, "Gönderici ilçesi", 1, 100);
    const senderEmail = optionalText(input.sender.email, "Gönderici e-postası", 100);
    const senderPostalCode = optionalText(input.sender.postalCode, "Gönderici posta kodu", 5);
    if (senderPostalCode && !/^\d{1,5}$/.test(senderPostalCode)) {
      throw new PttError("Gönderici posta kodu 1-5 haneli olmalı", "PTT_INVALID_ADDRESS");
    }
    const { firstName: senderFirstName, lastName: senderLastName } = senderNameParts(senderName);
    if (senderFirstName.length > 50 || (senderLastName?.length ?? 0) > 50) {
      throw new PttError("Gönderici adı ve soyadı ayrı ayrı en fazla 50 karakter olmalı", "PTT_INVALID_ADDRESS");
    }
    const weight = positiveInteger(input.package.weightGrams, "Ağırlık");
    const width = input.package.widthCm == null ? undefined : positiveInteger(input.package.widthCm, "En");
    const length = input.package.lengthCm == null ? undefined : positiveInteger(input.package.lengthCm, "Boy");
    const height = input.package.heightCm == null ? undefined : positiveInteger(input.package.heightCm, "Yükseklik");
    // desi = max(1, ⌈en×boy×yükseklik / 3000 × 100⌉ / 100); cm³/30 yüzde-desi
    // (epsilon kayan nokta artığını yutar, bkz. ptt-rules.ts pttDesiFromVolume).
    const calculatedDesi = width && length && height ? Math.max(1, Math.ceil((width * length * height) / 30 - 1e-9) / 100) : undefined;
    const desi = input.package.desi ?? calculatedDesi;
    if (desi !== undefined && (!Number.isFinite(desi) || desi <= 0 || desi > 99_999_999.99)) {
      throw new PttError("Desi 0'dan büyük ve en fazla 10,2 basamaklı olmalı", "PTT_INVALID_PACKAGE");
    }

    const dongu = [
      element("aAdres", recipientAddress),
      element("agirlik", weight),
      element("aliciAdi", recipientName),
      element("aliciEmail", recipientEmail),
      element("aliciIlAdi", recipientCity),
      element("aliciIlceAdi", recipientDistrict),
      element("aliciSms", recipientPhone),
      element("boy", length),
      element("desi", desi),
      element("en", width),
      `<xsd:gondericibilgi>${element("gonderici_adi", senderFirstName)}${element("gonderici_adresi", senderAddress)}${element("gonderici_email", senderEmail)}${element("gonderici_il_ad", senderCity)}${element("gonderici_ilce_ad", senderDistrict)}${element("gonderici_posta_kodu", senderPostalCode)}${element("gonderici_sms", senderPhone)}${element("gonderici_soyadi", senderLastName)}${element("gonderici_ulke_id", "052")}</xsd:gondericibilgi>`,
      element("musteriReferansNo", input.reference),
      element("odemesekli", "MH"),
      element("yukseklik", height),
    ].join("");
    const payload = soapEnvelope(
      `<svc:kabulEkle2><svc:input><xsd:dongu>${dongu}</xsd:dongu>${element("dosyaAdi", input.fileName)}${element("gonderiTip", "NORMAL")}${element("gonderiTur", "KARGO")}${element("kullanici", "PttWs")}${element("musteriId", this.options.customerId)}${element("sifre", this.options.password)}</svc:input></svc:kabulEkle2>`,
      UPLOAD_NS,
      UPLOAD_XSD_NS,
    );
    const result = this.interpret(await this.call(this.uploadUrl, "urn:kabulEkle2", payload, true), "kabulEkle2Response", true);
    const overallCode = asOptionalNumber(result.hataKodu);
    const overallDescription = asString(result.aciklama);
    const safeOverall = this.safeMessage(overallDescription ?? "açıklama yok").slice(0, 200);
    const definitiveOverallFailure = () => new PttError(
      safeOverall,
      isPttAuthFailureText(safeOverall) ? "PTT_AUTH_FAILED" : `PTT_REGISTER_${overallCode}`,
    );
    const row = asArray(result.dongu as Record<string, unknown> | Record<string, unknown>[])[0];
    if (!row) {
      // Satır sonucu yok. Açık bir genel hata kodu (≠1, ör. kimlik doğrulama)
      // isteğin bütünüyle reddedildiğini söyler; kod yoksa ya da 1 ise PTT'nin
      // kaydı oluşturup oluşturmadığı bilinmez: tekrar gönderilmez, referansla
      // uzlaştırılır.
      if (overallCode !== null && overallCode !== 1) throw definitiveOverallFailure();
      throw new PttError(
        `PTT kabul yanıtında gönderi sonucu yok (genel kod ${overallCode ?? "yok"}: ${safeOverall})`,
        "PTT_INVALID_RESPONSE",
        true,
        true,
      );
    }
    const rowResult = asBoolean(row.donguSonuc);
    const rowCode = asOptionalNumber(row.donguHataKodu);
    const rowDescription = asString(row.donguAciklama) ?? overallDescription ?? "PTT kayıt sonucu alınamadı";
    const barcode = asString(row.barkod) ?? asString(row.barkodNo);
    // donguSonuc=false her zaman hatadır (genel hataKodu 1 olsa bile). Satır
    // sonucu yoksa satır kodu belirler; o da yoksa genel kod 1 iken bile
    // sonuç belirsiz sayılır.
    if (rowResult === false || (rowResult === null && rowCode !== null && rowCode !== 1)) {
      throw new PttError(this.safeMessage(rowDescription).slice(0, 300), `PTT_REGISTER_${rowCode ?? "REJECTED"}`);
    }
    if (rowResult === null && rowCode === null) {
      if (overallCode !== null && overallCode !== 1) throw definitiveOverallFailure();
      throw new PttError(
        `PTT kabul satırının sonucu belirsiz (genel kod ${overallCode ?? "yok"}: ${safeOverall})`,
        "PTT_INVALID_RESPONSE",
        true,
        true,
      );
    }
    return { barcode, code: rowCode ?? 1, description: rowDescription };
  }

  async deleteByReference(fileName: string, reference: string): Promise<PttDeletionResult> {
    if (!/^[A-Za-z0-9._-]{1,50}$/.test(fileName)) {
      throw new PttError("PTT dosya adı 1-50 güvenli karakterden oluşmalı", "PTT_INVALID_FILE_NAME");
    }
    if (!/^[A-Za-z0-9]{1,100}$/.test(reference)) {
      throw new PttError("PTT müşteri referansı 1-100 ASCII harf/rakamdan oluşmalı", "PTT_INVALID_REFERENCE");
    }
    const payload = soapEnvelope(
      `<svc:referansVeriSil><svc:inpRefDelete>${element("dosyaAdi", fileName)}${element("musteriId", this.options.customerId)}${element("referansNo", reference)}${element("sifre", this.options.password)}</svc:inpRefDelete></svc:referansVeriSil>`,
      UPLOAD_NS,
      UPLOAD_XSD_NS,
    );
    const result = this.interpret(await this.call(this.uploadUrl, "urn:referansVeriSil", payload, true), "referansVeriSilResponse", true);
    const code = asOptionalNumber(result.hataKodu);
    const description = this.safeMessage(asString(result.aciklama) ?? "PTT silme sonucu alınamadı").slice(0, 300);
    if (code === 1) return { code, description, deleted: true };
    if (code === null) {
      throw new PttError(`PTT silme yanıtında sonuç kodu yok: ${description}`, "PTT_INVALID_RESPONSE", true, true);
    }
    if (isPttAuthFailureText(description)) throw new PttError(description, "PTT_AUTH_FAILED");
    // PTT'nin "silinecek kayıt bulunamadı" yanıtı: bu referansla canlı kayıt yok.
    if (isPttNotFoundText(description)) return { code, description, deleted: false };
    throw new PttError(description, `PTT_DELETE_${code}`);
  }

  async trackByReference(reference: string): Promise<PttTrackingResult> {
    const payload = soapEnvelope(
      `<svc:gonderiSorgu_referansNo2><svc:input>${element("kullanici", this.options.customerId)}${element("referansNo", reference)}${element("sifre", this.options.password)}</svc:input></svc:gonderiSorgu_referansNo2>`,
      TRACKING_NS,
      TRACKING_XSD_NS,
    );
    const response = await this.call(this.trackingUrl, "urn:gonderiSorgu_referansNo2", payload, false);
    return this.parseTracking(response, "gonderiSorgu_referansNo2Response", reference);
  }

  async trackByBarcode(barcode: string): Promise<PttTrackingResult> {
    const payload = soapEnvelope(
      `<svc:gonderiSorgu2><svc:input>${element("barkod", barcode)}${element("kullanici", this.options.customerId)}${element("sifre", this.options.password)}</svc:input></svc:gonderiSorgu2>`,
      TRACKING_NS,
      TRACKING_XSD_NS,
    );
    const response = await this.call(this.trackingUrl, "urn:gonderiSorgu2", payload, false);
    return this.parseTracking(response, "gonderiSorgu2Response", null);
  }

  private parseTracking(response: PttHttpResponse, responseName: string, reference: string | null): PttTrackingResult {
    const result = this.interpret(response, responseName, false);
    const code = asNumber(result.sonucKodu);
    const description = this.safeMessage(asString(result.sonucAciklama) ?? "");
    const barcode = asString(result.BARNO);
    const found = Boolean(barcode) && code >= 0;
    // Takip servisi kabul servisinden ayrı bir şifre isteyebilir; reddi
    // "henüz görünmüyor" ile karıştırılmaz.
    if (!found && isPttAuthFailureText(description)) {
      throw new PttError(`PTT takip servisi kimlik bilgilerini reddetti: ${description}`.slice(0, 300), "PTT_AUTH_FAILED");
    }
    const events = asArray(result.dongu as Record<string, unknown> | Record<string, unknown>[]).map((event) => ({
      sequence: event.siraNo == null ? null : asNumber(event.siraNo),
      statusId: asString(event.gonderiDurumId) ?? asString(event.IKODU),
      description: asString(event.ISLEM) ?? "",
      location: asString(event.IMERK),
      date: eventDate(event),
    }));
    return {
      found,
      barcode,
      reference: reference ?? asString(result.reserve2),
      resultCode: code,
      description,
      deliveredTo: asString(result.TESALAN),
      events,
    };
  }
}
