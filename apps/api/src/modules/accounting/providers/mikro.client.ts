// =============================================================================
// MikroAPI istemcisi (Mikro Jump v17, şirket içi kurulum).
// =============================================================================
// Resmi doküman: https://apidocs.mikro.com.tr (OpenAPI bundle, "Yanıt
// Modelleri" sayfaları; 2026-12-22'de yeniden okundu). Önemli gerçekler:
//  - V2/V3 uçlarında oturum yok: kimlik her istekte gövdedeki "Mikro"
//    nesnesinde gider (ApiKey, CalismaYili, FirmaKodu, KullaniciKodu, Sifre).
//  - Sifre = MD5("yyyy-MM-dd" + " " + düz şifre), her gün yeniden hesaplanır.
//    Hangi saat dilimindeki "gün" olduğu yazılmıyor: sunucu Türkiye'de
//    olduğu için Europe/Istanbul günü kullanılır; gece yarısına yakın bir
//    kimlik hatasında komşu günün hash'i ile BİR kez yeniden denenir.
//  - V2/V3 (kuyruklu) çağrılarda HTTP durum kodu hatada da HER ZAMAN 200'dür.
//    Sonuç gövdededir: {"result":[ <tek eleman> ]} ve eleman iki yapıdan
//    biridir. Standart: StatusCode/Data/ErrorMessage/IsError (karar IsError'a
//    göre; ErrorMessage başarıda da bilgi içerebilir). Alternatif:
//    data/success/errorText (ApiKey/giriş bilgisi eksik, zaman aşımı).
//  - StatusCode 401 = kimlik/ApiKey/lisans hatası ("connection error - ...")
//    AMA beklenmeyen sunucu (SQL) hatası da 401 döner: mesaja bakılır.
//  - Zaman aşımı: kök seviyedeki TimeoutSaniye (10-600, varsayılan 120)
//    dolunca {"success":false,"errorText":"MikroAPI - TimeOut"} döner ve
//    işlem ARKA PLANDA SÜRÜYOR OLABİLİR: yazmada sonuç belirsizdir.
//  - SqlVeriOkuV2 satırları Data: [{ "SQLResult1": [ ...satırlar ] }] içinde
//    gelir. Tanınmayan bir okuma yanıtı ASLA "kayıt yok" sayılmaz.
//  - İdempotency anahtarı yok. Çift belgeyi önlemek adapter'ın işidir:
//    belgeye kendi referansımız yazılır ve göndermeden önce SqlVeriOkuV2 ile
//    aranır (bkz. mikro.provider.ts).
// Desen PttClient ile aynı: enjekte edilebilir fetchImpl, zaman aşımı,
// sınıflandırılmış hata, secret maskeleme.
import { createHash } from "node:crypto";

export class MikroError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    // İstek Mikro'ya ulaşmış ve yazmış olabilir (zaman aşımı, bağlantı kopması,
    // 5xx). Tekrar GÖNDERİLMEZ; önce referansla sorgulanır.
    public readonly unknownOutcome = false,
    // Geçici hata (ağ, 429/5xx, kimlik/anahtar sorunu): sonra tekrar denenebilir.
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "MikroError";
  }
}

export interface MikroClientOptions {
  // ör. http://10.8.0.10:8094 (sonunda / olmadan da olur)
  baseUrl: string;
  apiKey: string;
  firmaKodu: string;
  kullaniciKodu: string;
  sifre: string;
  firmaNo?: number;
  subeNo?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export type MikroCallMode = "read" | "write";

export interface MikroCallOptions {
  mode: MikroCallMode;
  // Belgenin ait olduğu mali yıl (Mikro "çalışma yılı"). Varsayılan: bugünün
  // İstanbul yılı.
  calismaYili?: number;
  // Bazı uç örnekleri CalismaYili'ni string gönderiyor ('2025').
  calismaYiliTipi?: "number" | "string";
}

export interface MikroResponse {
  status: number;
  json: unknown;
  text: string;
}

// Mikro'ya "en çok bu kadar bekle" dediğimiz süre (TimeoutSaniye) bizim HTTP
// zaman aşımımızdan 5 sn kısadır: böylece Mikro'nun kendi zaman aşımı yanıtı
// bize ulaşır, bağlantıyı biz koparmayız. Doküman sınırları: 10-600 sn.
export function mikroTimeoutSaniye(timeoutMs: number): number {
  return Math.max(10, Math.min(600, Math.floor(timeoutMs / 1000) - 5));
}

const ISTANBUL_OFFSET_MS = 3 * 60 * 60 * 1000; // Türkiye 2016'dan beri sabit UTC+3
const DAY_MS = 24 * 60 * 60 * 1000;
const MIDNIGHT_RETRY_WINDOW_MS = 10 * 60 * 1000;

export function istanbulDay(date: Date): { year: number; iso: string; tr: string } {
  const shifted = new Date(date.getTime() + ISTANBUL_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return { year, iso: `${year}-${month}-${day}`, tr: `${day}.${month}.${year}` };
}

export function mikroPasswordHash(password: string, date: Date): string {
  return createHash("md5").update(`${istanbulDay(date).iso} ${password}`, "utf8").digest("hex");
}

// İstanbul gece yarısına uzaklık (ms, mutlak). Kimlik hatasında komşu günün
// hash'ini denemek yalnız bu pencerede anlamlıdır (istemci/sunucu saat farkı).
function msFromIstanbulMidnight(date: Date): { ms: number; sign: -1 | 1 } {
  const local = (date.getTime() + ISTANBUL_OFFSET_MS) % DAY_MS;
  return local < DAY_MS / 2 ? { ms: local, sign: -1 } : { ms: DAY_MS - local, sign: 1 };
}

// SqlVeriOkuV2 serbest SQL çalıştırır: içine giren her değer bu kalıpla
// sınırlanır (tırnak, noktalı virgül, yorum işareti imkânsız).
const SQL_SAFE_VALUE = /^[A-Za-z0-9._-]{1,40}$/;

export function sqlLiteral(value: string): string {
  if (!SQL_SAFE_VALUE.test(value)) {
    throw new MikroError("SQL sorgusuna güvenli olmayan değer verildi", "MIKRO_UNSAFE_SQL_VALUE");
  }
  return `'${value}'`;
}

const ERROR_FLAG_KEYS = ["iserror", "haserror", "error"];
const SUCCESS_FLAG_KEYS = ["success", "issuccess", "basarili"];
const STATUS_KEYS = ["statuscode", "status", "code", "resultcode"];
const MESSAGE_KEYS = ["errormessage", "errortext", "message", "hatamesaji", "mesaj", "error", "errors", "detail"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lowerKeyed(obj: Record<string, unknown>): Map<string, unknown> {
  return new Map(Object.entries(obj).map(([key, value]) => [key.toLowerCase(), value]));
}

function messageOf(map: Map<string, unknown>): string | null {
  for (const key of MESSAGE_KEYS) {
    const value = map.get(key);
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.length > 0) return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("; ");
  }
  return null;
}

// Dokümandaki iki yanıt yapısı (bkz. dosya başı). result[0] (ya da sarmalayıcı
// yoksa gövdenin kendisi) IsError/success boolean'ı taşıyorsa zarf tanınır.
export interface MikroEnvelope {
  kind: "standard" | "alternative";
  ok: boolean;
  statusCode: number | null;
  message: string | null;
  data: unknown;
}

function firstResultItem(json: unknown): Record<string, unknown> | null {
  if (Array.isArray(json)) return json.length > 0 && isPlainObject(json[0]) ? json[0] : null;
  if (!isPlainObject(json)) return null;
  const result = lowerKeyed(json).get("result");
  if (Array.isArray(result)) return result.length > 0 && isPlainObject(result[0]) ? result[0] : null;
  if (isPlainObject(result)) return result;
  return json;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function readMikroEnvelope(json: unknown): MikroEnvelope | null {
  const item = firstResultItem(json);
  if (!item) return null;
  const map = lowerKeyed(item);
  const rawStatus = map.get("statuscode");
  const statusCode = typeof rawStatus === "number" ? rawStatus : typeof rawStatus === "string" && /^\d{3}$/.test(rawStatus.trim()) ? Number(rawStatus) : null;
  const isError = map.get("iserror");
  if (typeof isError === "boolean") {
    return { kind: "standard", ok: !isError, statusCode, message: nonEmptyString(map.get("errormessage")) ?? nonEmptyString(map.get("message")), data: map.get("data") };
  }
  const success = map.get("success");
  if (typeof success === "boolean") {
    return { kind: "alternative", ok: success, statusCode, message: nonEmptyString(map.get("errortext")) ?? nonEmptyString(map.get("message")), data: map.get("data") };
  }
  return null;
}

const SQL_RESULT_KEY = /^sqlresult(\d*)$/i;

// SqlVeriOkuV2'nin Data'sı: [{ "SQLResult1": [satırlar] }] (birden çok sorguda
// SQLResult2...). İlk sonuç kümesi döner. Satır dizisi olmayan her şey null.
function sqlResultSet(value: unknown): Record<string, unknown>[] | null {
  const parsed = parseMaybeJson(value);
  const wrapper = Array.isArray(parsed) ? (parsed.length > 0 && isPlainObject(parsed[0]) ? parsed[0] : null) : isPlainObject(parsed) ? parsed : null;
  if (!wrapper) return null;
  const key = Object.keys(wrapper)
    .filter((name) => SQL_RESULT_KEY.test(name))
    .sort((a, b) => Number(SQL_RESULT_KEY.exec(a)![1] || 0) - Number(SQL_RESULT_KEY.exec(b)![1] || 0))[0];
  if (!key) return null;
  const rows = parseMaybeJson(wrapper[key]);
  if (rows === null) return [];
  return Array.isArray(rows) && rows.every(isPlainObject) ? (rows as Record<string, unknown>[]) : null;
}

// Yanıtta "hata" işaretini arar (ilk 4 seviye). Zarf (readMikroEnvelope)
// tanınmadığında kullanılan toleranslı yedek: IsError:true, success:false,
// StatusCode>=400, status:"error".
export function detectMikroError(json: unknown, depth = 0): string | null {
  if (depth > 4 || json === null || json === undefined) return null;
  if (Array.isArray(json)) {
    for (const item of json) {
      const found = detectMikroError(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(json)) return null;
  const map = lowerKeyed(json);
  for (const key of ERROR_FLAG_KEYS) {
    const value = map.get(key);
    if (value === true || value === "true" || value === "True") return messageOf(map) ?? "Mikro hata döndürdü";
  }
  for (const key of ["error", "errors", "hata"]) {
    const value = map.get(key);
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.length > 0) return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("; ");
  }
  for (const key of SUCCESS_FLAG_KEYS) {
    const value = map.get(key);
    if (value === false || value === "false" || value === "False") return messageOf(map) ?? "Mikro işlemi başarısız döndürdü";
  }
  for (const key of STATUS_KEYS) {
    const value = map.get(key);
    const numeric = typeof value === "number" ? value : typeof value === "string" && /^\d{3}$/.test(value.trim()) ? Number(value) : null;
    if (numeric !== null && numeric >= 400 && numeric < 600) return messageOf(map) ?? `Mikro durum kodu ${numeric}`;
    if (typeof value === "string" && /^(error|fail|failed|hata)$/i.test(value.trim())) return messageOf(map) ?? "Mikro hata döndürdü";
  }
  for (const value of map.values()) {
    if (typeof value === "object" && value !== null) {
      const found = detectMikroError(value, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

const ROW_CONTAINER_KEYS = ["result", "data", "rows", "table", "table1", "value", "records", "items"];
// Yanıt zarfının alanları: bunları taşıyan nesne bir veritabanı satırı değildir.
const ENVELOPE_KEYS = new Set(["statuscode", "iserror", "errormessage", "success", "errortext"]);

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!(trimmed.startsWith("[") || trimmed.startsWith("{"))) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

// SqlVeriOkuV2 yanıtından satır dizisini çıkarır. Tanınmayan biçimde null
// döner: çağıran bunu "kayıt yok" değil "bilinmeyen yanıt" olarak ele alır.
// Önce dokümandaki biçim (zarf -> Data -> SQLResult1); o yoksa eski/toleranslı
// tarama. Bir SQLResult sarmalayıcısı ASLA satır sayılmaz.
export function extractMikroRows(json: unknown, depth = 0): Record<string, unknown>[] | null {
  if (depth === 0) {
    const envelope = readMikroEnvelope(json);
    if (envelope?.ok) {
      if (envelope.data === null || envelope.data === undefined) return null;
      const documented = sqlResultSet(envelope.data);
      if (documented) return documented;
      const data = parseMaybeJson(envelope.data);
      if (Array.isArray(data) && data.length === 0) return [];
    }
  }
  if (depth > 5) return null;
  const value = parseMaybeJson(json);
  const resultSet = sqlResultSet(value);
  if (resultSet) return resultSet;
  if (Array.isArray(value)) {
    // Okunamayan bir SQLResult sarmalayıcısı satır sayılmaz.
    if (value.some((item) => isPlainObject(item) && Object.keys(item).some((key) => SQL_RESULT_KEY.test(key)))) return null;
    if (value.every(isPlainObject)) {
      // [{ "Data": [...] }] gibi tek elemanlı sarmalayıcıları aç. İçi
      // okunamayan sarmalayıcı (Data/StatusCode/IsError taşıyan nesne) ASLA
      // satır sayılmaz: "belge var" yanılgısı faturanın hiç yazılmaması demek.
      if (value.length === 1) {
        const inner = lowerKeyed(value[0] as Record<string, unknown>);
        for (const key of ROW_CONTAINER_KEYS) {
          if (inner.has(key)) {
            const nested = extractMikroRows(inner.get(key), depth + 1);
            if (nested) return nested;
          }
        }
      }
      if (value.some((item) => [...lowerKeyed(item as Record<string, unknown>).keys()].some((key) => ROW_CONTAINER_KEYS.includes(key) || ENVELOPE_KEYS.has(key)))) return null;
      return value as Record<string, unknown>[];
    }
    if (value.length === 1) return extractMikroRows(value[0], depth + 1);
    return null;
  }
  if (isPlainObject(value)) {
    const map = lowerKeyed(value);
    for (const key of ROW_CONTAINER_KEYS) {
      if (map.has(key)) {
        const nested = extractMikroRows(map.get(key), depth + 1);
        if (nested) return nested;
      }
    }
  }
  return null;
}

// Satır alanını büyük/küçük harf duyarsız okur (Mikro kolon adları karışık:
// cha_Guid, cari_kod ...).
export function rowValue(row: Record<string, unknown>, column: string): unknown {
  const wanted = column.toLowerCase();
  for (const [key, value] of Object.entries(row)) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

const NOT_REGISTERED = /kay[ıi]tl[ıi]\s+de[ğg]il|bulunamad|kay[ıi]tl[ıi]\s+olmayan|not\s+registered|mükellef\s+de[ğg]il/i;
const REGISTERED = /kay[ıi]tl[ıi]d[ıi]r|kay[ıi]tl[ıi]\s*$|is\s+registered/i;

// Kimlik/anahtar/lisans/yetki ailesi (dokümandaki 401/403 mesajları hep
// "connection error - ..." ile başlar). Tek başına iş kuralı hatasında (400)
// kullanılmaz: "kullanıcı" geçen bir doğrulama mesajı kimlik hatası değildir.
const AUTH_MESSAGE = /connection error|api ?key|apikey|yetki|şifre|sifre|parola|kullanıcı|kullanici|oturum|login|unauthori|authenticat|lisans|veritaban[ıi]na eri[şs]ilemiyor/i;
const TIMEOUT_MESSAGE = /time ?out|zaman a[şs][ıi]m[ıi]/i;

export class MikroClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: MikroClientOptions) {
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new MikroError("MIKRO_API_URL geçerli bir adres değil", "MIKRO_NOT_CONFIGURED");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new MikroError("MIKRO_API_URL http(s) olmalı", "MIKRO_NOT_CONFIGURED");
    }
    for (const [name, value] of [["MIKRO_API_KEY", options.apiKey], ["MIKRO_FIRMA_KODU", options.firmaKodu], ["MIKRO_KULLANICI_KODU", options.kullaniciKodu], ["MIKRO_SIFRE", options.sifre]] as const) {
      if (!value) throw new MikroError(`${name} yapılandırılmamış`, "MIKRO_NOT_CONFIGURED");
    }
    this.baseUrl = url.toString().replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 45_000;
    this.now = options.now ?? (() => new Date());
  }

  safeMessage(value: string): string {
    let result = value;
    for (const secret of [this.options.apiKey, this.options.sifre]) {
      if (secret && secret.length >= 3) result = result.split(secret).join("[GIZLI]");
    }
    return result.replace(/\b[a-f0-9]{32}\b/gi, "[GIZLI]").slice(0, 300);
  }

  private credentials(dayOffset: number, opts: MikroCallOptions): Record<string, unknown> {
    const at = new Date(this.now().getTime() + dayOffset * DAY_MS);
    const year = opts.calismaYili ?? istanbulDay(this.now()).year;
    return {
      ApiKey: this.options.apiKey,
      CalismaYili: opts.calismaYiliTipi === "string" ? String(year) : year,
      FirmaKodu: this.options.firmaKodu,
      KullaniciKodu: this.options.kullaniciKodu,
      Sifre: mikroPasswordHash(this.options.sifre, at),
      FirmaNo: this.options.firmaNo ?? 0,
      SubeNo: this.options.subeNo ?? 0,
    };
  }

  // body.Mikro'ya kimlik bilgileri eklenir (gövdedeki aynı adlı alanları
  // ezer); "Mikro" dışındaki kök alanlar (ör. SqlVeriOkuV2'nin SQLSorgu'su)
  // olduğu gibi gider. TimeoutSaniye her zaman bizim değerimizdir.
  private buildBody(body: Record<string, unknown>, dayOffset: number, opts: MikroCallOptions): string {
    const mikro = isPlainObject(body.Mikro) ? body.Mikro : {};
    return JSON.stringify({ ...body, TimeoutSaniye: mikroTimeoutSaniye(this.timeoutMs), Mikro: { ...mikro, ...this.credentials(dayOffset, opts) } });
  }

  async post(path: string, body: Record<string, unknown>, opts: MikroCallOptions): Promise<MikroResponse> {
    try {
      return await this.send(path, this.buildBody(body, 0, opts), opts.mode);
    } catch (error) {
      // Gece yarısı civarında istemci ile Mikro sunucusunun "bugün"ü farklı
      // olabilir: kimlik hatası yazma yapmadığı için komşu günle bir kez dene.
      if (error instanceof MikroError && error.code === "MIKRO_AUTH") {
        const { ms, sign } = msFromIstanbulMidnight(this.now());
        if (ms <= MIDNIGHT_RETRY_WINDOW_MS) return this.send(path, this.buildBody(body, sign, opts), opts.mode);
      }
      throw error;
    }
  }

  private async send(path: string, payload: string, mode: MikroCallMode): Promise<MikroResponse> {
    if (!/^\/api\/apimethods\/[A-Za-z0-9]+$/i.test(path)) {
      throw new MikroError("Geçersiz MikroAPI yolu", "MIKRO_INVALID_PATH");
    }
    const write = mode === "write";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", accept: "application/json" },
        body: payload,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "AbortError";
      throw new MikroError(
        timedOut ? "MikroAPI zaman aşımına uğradı" : "MikroAPI'ye ulaşılamadı",
        timedOut ? "MIKRO_TIMEOUT" : "MIKRO_NETWORK_ERROR",
        write,
        true,
      );
    } finally {
      clearTimeout(timer);
    }

    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    // 1) Dokümandaki zarf (V2/V3: HTTP hep 200, karar gövdede).
    const envelope = response.ok ? readMikroEnvelope(json) : null;
    if (envelope) {
      if (envelope.ok) return { status: response.status, json, text };
      const raw = envelope.message ?? `Mikro durum kodu ${envelope.statusCode ?? "?"}`;
      const message = this.safeMessage(raw);
      if (envelope.kind === "alternative" && TIMEOUT_MESSAGE.test(raw)) {
        // İşlem arka planda sürüyor olabilir: yazmada sonuç belirsiz.
        throw new MikroError(`MikroAPI zaman aşımı bildirdi: ${message}`, "MIKRO_TIMEOUT", write, true);
      }
      if (envelope.statusCode !== 400 && AUTH_MESSAGE.test(raw)) {
        throw new MikroError(`MikroAPI kimlik doğrulamayı reddetti: ${message}`, "MIKRO_AUTH", false, true);
      }
      if (envelope.statusCode === 401) {
        // Beklenmeyen sunucu/SQL hatası (doküman: 500 değil 401 döner). Okuma
        // tekrar denenebilir; yazma insan incelemesine düşer (tekrar denemesi
        // de önce referansla arar).
        throw new MikroError(`MikroAPI sunucu hatası: ${message}`, "MIKRO_SERVER_ERROR", false, !write);
      }
      throw new MikroError(`MikroAPI işlemi reddetti: ${message}`, "MIKRO_REJECTED");
    }

    // 2) Tanınmayan biçim ya da HTTP hatası (V1 uçları, ara vekil): toleranslı.
    const problem = detectMikroError(json);
    const message = this.safeMessage(problem ?? (text || `HTTP ${response.status}`));

    if (response.status === 401 || response.status === 403 || (problem !== null && AUTH_MESSAGE.test(problem))) {
      // Kimlik/anahtar hatası yazma yapmaz; düzeltilince tekrar denenebilir.
      throw new MikroError(`MikroAPI kimlik doğrulamayı reddetti: ${message}`, "MIKRO_AUTH", false, true);
    }
    if (!response.ok) {
      const transient = response.status >= 500 || response.status === 408 || response.status === 429;
      throw new MikroError(
        `MikroAPI HTTP ${response.status}: ${message}`,
        transient ? "MIKRO_HTTP_TRANSIENT" : "MIKRO_HTTP_ERROR",
        // 429 istek işlenmeden reddedilir; 5xx/408 yazmış olabilir.
        write && transient && response.status !== 429,
        transient,
      );
    }
    if (problem !== null) {
      throw new MikroError(`MikroAPI işlemi reddetti: ${message}`, "MIKRO_REJECTED");
    }
    return { status: response.status, json, text };
  }

  async healthCheck(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/Api/APIMethods/HealthCheck`, { method: "GET", signal: controller.signal });
      await response.text();
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // VKN/TCKN e-Fatura sistemine kayıtlı mı (EMukellefSorgulamaV2)? Güncel
  // doküman: Data = { EFatura: bool, EArsiv: bool, EIrsaliye: bool, ... }.
  // Sunucudaki eski Postman örneği ise mesaj veriyordu ("Mükellef e-fatura
  // sisteminde kayıtlıdır."); boolean yoksa mesaja bakılır. İkisi de yoksa
  // TAHMİN EDİLMEZ: hata (fatura serisi yanlış seçilmesin).
  async isEInvoiceTaxpayer(vknTckn: string): Promise<boolean> {
    if (!/^(\d{10}|\d{11})$/.test(vknTckn)) throw new MikroError("Geçersiz VKN/TCKN", "MIKRO_INVALID_VKN");
    let message: string;
    try {
      const response = await this.post("/API/APIMethods/EMukellefSorgulamaV2", { Mikro: { EMukellef: { VKN_TCKN: vknTckn } } }, { mode: "read" });
      const json = response.json;
      const envelope = readMikroEnvelope(json);
      const data = parseMaybeJson(envelope?.data);
      const flags = isPlainObject(data) ? lowerKeyed(data) : null;
      const eFatura = flags?.get("efatura");
      if (typeof eFatura === "boolean") return eFatura;
      if (eFatura === "true" || eFatura === "True") return true;
      if (eFatura === "false" || eFatura === "False") return false;
      const found = envelope?.message ?? (typeof data === "string" ? data : null) ?? (typeof json === "string" ? json : isPlainObject(json) ? messageOf(lowerKeyed(json)) : null);
      message = found ?? response.text;
    } catch (error) {
      if (error instanceof MikroError && error.code === "MIKRO_REJECTED" && NOT_REGISTERED.test(error.message)) return false;
      throw error;
    }
    if (NOT_REGISTERED.test(message)) return false;
    if (REGISTERED.test(message)) return true;
    throw new MikroError(`Mükellef sorgusu yanıtı anlaşılamadı: ${this.safeMessage(message.slice(0, 160))}`, "MIKRO_MUKELLEF_BELIRSIZ", false, true);
  }

  // Salt okunur SELECT. Yanıt biçimi tanınmazsa hata (asla "boş" sayılmaz).
  // expectColumns: her satırda bulunması ZORUNLU kolonlar (SELECT'teki ad ya
  // da AS takma adı). Sarmalayıcı bir nesnenin yanlışlıkla "satır" sayılıp
  // "belge zaten var" kararına yol açmasını engeller.
  async sqlRows(query: string, calismaYili?: number, expectColumns: readonly string[] = []): Promise<Record<string, unknown>[]> {
    if (!/^\s*select\s/i.test(query) || /;|--|\/\*/.test(query)) {
      throw new MikroError("SqlVeriOkuV2 yalnız tek bir SELECT çalıştırır", "MIKRO_UNSAFE_SQL");
    }
    const response = await this.post("/Api/apiMethods/SqlVeriOkuV2", { Mikro: {}, SQLSorgu: query }, { mode: "read", calismaYili });
    const rows = extractMikroRows(response.json);
    const shapeOk = rows !== null && rows.every((row) => expectColumns.every((column) => rowValue(row, column) !== undefined));
    if (!shapeOk) {
      throw new MikroError(
        `SqlVeriOkuV2 yanıtı tanınmadı: ${this.safeMessage(response.text.slice(0, 200))}`,
        "MIKRO_UNEXPECTED_RESPONSE",
        false,
        true,
      );
    }
    return rows!;
  }
}
