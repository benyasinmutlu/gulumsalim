// =============================================================================
// MikroAPI istemcisi (Mikro Jump v17, şirket içi kurulum).
// =============================================================================
// Resmi doküman: https://apidocs.mikro.com.tr (OpenAPI bundle). Önemli
// gerçekler (2026-12-14 itibarıyla doğrulanan / dokümanda OLMAYAN):
//  - V2/V3 uçlarında oturum yok: kimlik her istekte gövdedeki "Mikro"
//    nesnesinde gider (ApiKey, CalismaYili, FirmaKodu, KullaniciKodu, Sifre).
//  - Sifre = MD5("yyyy-MM-dd" + " " + düz şifre), her gün yeniden hesaplanır.
//    Hangi saat dilimindeki "gün" olduğu yazılmıyor: sunucu Türkiye'de
//    olduğu için Europe/Istanbul günü kullanılır; gece yarısına yakın bir
//    kimlik hatasında komşu günün hash'i ile BİR kez yeniden denenir.
//  - Yanıt gövdelerinin şeması dokümanda YOK ("Başarılı yanıt"). HealthCheck
//    canlıda {"result":["200"]} döndü. Bu yüzden hata/satır tespiti toleranslı
//    yapılır ve tanınmayan bir okuma yanıtı ASLA "kayıt yok" sayılmaz.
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
const MESSAGE_KEYS = ["errormessage", "message", "hatamesaji", "mesaj", "error", "errors", "detail"];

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

// Yanıtta "hata" işaretini arar (ilk 4 seviye). Dokümanda şema olmadığı için
// bilinen .NET/Mikro kalıpları taranır: IsError:true, success:false,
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
export function extractMikroRows(json: unknown, depth = 0): Record<string, unknown>[] | null {
  if (depth > 5) return null;
  const value = parseMaybeJson(json);
  if (Array.isArray(value)) {
    if (value.every(isPlainObject)) {
      // [{ "Data": [...] }] gibi tek elemanlı sarmalayıcıları aç.
      if (value.length === 1) {
        const inner = lowerKeyed(value[0] as Record<string, unknown>);
        for (const key of ROW_CONTAINER_KEYS) {
          if (inner.has(key)) {
            const nested = extractMikroRows(inner.get(key), depth + 1);
            if (nested) return nested;
          }
        }
      }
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

const AUTH_MESSAGE =/api ?key|apikey|yetki|şifre|sifre|parola|kullanıcı|kullanici|oturum|login|unauthori|authenticat|lisans/i;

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
    this.timeoutMs = options.timeoutMs ?? 20_000;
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
  // olduğu gibi gider.
  private buildBody(body: Record<string, unknown>, dayOffset: number, opts: MikroCallOptions): string {
    const mikro = isPlainObject(body.Mikro) ? body.Mikro : {};
    return JSON.stringify({ ...body, Mikro: { ...mikro, ...this.credentials(dayOffset, opts) } });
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

  // VKN/TCKN e-Fatura sistemine kayıtlı mı (EMukellefSorgulamaV2)? Doküman
  // yalnız kayıtlı örneğini veriyor: {"success":true,"message":"Mükellef
  // e-fatura sisteminde kayıtlıdır."}. Kayıtlı olmayan yanıt "değil /
  // bulunamadı" içerir (başarısız işaretli de gelebilir). Mesaj iki kalıba da
  // uymazsa TAHMİN EDİLMEZ: hata (fatura serisi yanlış seçilmesin).
  async isEInvoiceTaxpayer(vknTckn: string): Promise<boolean> {
    if (!/^(\d{10}|\d{11})$/.test(vknTckn)) throw new MikroError("Geçersiz VKN/TCKN", "MIKRO_INVALID_VKN");
    let message: string;
    try {
      const response = await this.post("/API/APIMethods/EMukellefSorgulamaV2", { Mikro: { EMukellef: { VKN_TCKN: vknTckn } } }, { mode: "read" });
      const json = response.json;
      const found = typeof json === "string" ? json : isPlainObject(json) ? messageOf(lowerKeyed(json)) : null;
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
  async sqlRows(query: string, calismaYili?: number): Promise<Record<string, unknown>[]> {
    if (!/^\s*select\s/i.test(query) || /;|--|\/\*/.test(query)) {
      throw new MikroError("SqlVeriOkuV2 yalnız tek bir SELECT çalıştırır", "MIKRO_UNSAFE_SQL");
    }
    const response = await this.post("/Api/apiMethods/SqlVeriOkuV2", { Mikro: {}, SQLSorgu: query }, { mode: "read", calismaYili });
    const rows = extractMikroRows(response.json);
    if (rows === null) {
      throw new MikroError(
        `SqlVeriOkuV2 yanıtı tanınmadı: ${this.safeMessage(response.text.slice(0, 200))}`,
        "MIKRO_UNEXPECTED_RESPONSE",
        false,
        true,
      );
    }
    return rows;
  }
}
