// =============================================================================
// fal.ai kuyruk (queue) API istemcisi.
// =============================================================================
// Akış: POST https://queue.fal.run/<endpoint> (girdi) -> { request_id,
// status_url, response_url } ; status_url GET -> IN_QUEUE | IN_PROGRESS |
// COMPLETED ; response_url GET -> modelin çıktısı. Kimlik doğrulama
// "Authorization: Key <FAL_KEY>" başlığıyla yapılır. Anahtar asla loglanmaz,
// hata mesajlarına yazılmaz. Webhook yerine yoklama (polling) kullanılır:
// API sunucusu dışarıdan imzalı webhook kabul etmek zorunda kalmaz.

export const FAL_QUEUE_BASE = "https://queue.fal.run";
export const FAL_MAX_VIDEO_BYTES = 50 * 1024 * 1024;

export type FalQueueStatus = "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED";

export interface FalSubmitResult {
  requestId: string;
  statusUrl: string;
  responseUrl: string;
}

export class FalError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "FalError";
  }
}

// Yalnız fal'ın kuyruk sunucusuna kimlik bilgisiyle istek atılır (SSRF ve
// anahtar sızıntısı koruması: dönen status/response URL'leri de doğrulanır).
export function isTrustedFalQueueUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "queue.fal.run";
  } catch {
    return false;
  }
}

// Üretilen dosyalar fal'ın CDN'inden (fal.media alt alan adları) indirilir;
// bu isteklere anahtar EKLENMEZ.
export function isTrustedFalMediaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "fal.media" || host.endsWith(".fal.media") || host === "fal.run" || host.endsWith(".fal.run");
  } catch {
    return false;
  }
}

// fal video modellerinin çıktısı çoğunlukla { video: { url } }; bazı
// uçlarda { video_url } ya da { videos: [{ url }] }.
export function extractVideoUrl(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const o = output as Record<string, unknown>;
  const candidates: unknown[] = [
    (o.video as Record<string, unknown> | undefined)?.url,
    o.video_url,
    Array.isArray(o.videos) ? (o.videos[0] as Record<string, unknown> | undefined)?.url : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

function classifyHttp(status: number, context: string): FalError {
  if (status === 401 || status === 403) return new FalError(`fal yetkilendirme hatası (${context})`, false, status);
  if (status === 404) return new FalError(`fal uç noktası/isteği bulunamadı (${context})`, false, status);
  if (status === 400 || status === 422) return new FalError(`fal girdiyi reddetti (${context})`, false, status);
  if (status === 429 || status >= 500) return new FalError(`fal geçici hata ${status} (${context})`, true, status);
  return new FalError(`fal beklenmeyen yanıt ${status} (${context})`, false, status);
}

export interface FalClient {
  submit(endpoint: string, input: Record<string, unknown>): Promise<FalSubmitResult>;
  status(statusUrl: string): Promise<FalQueueStatus>;
  result(responseUrl: string): Promise<unknown>;
  downloadVideo(url: string): Promise<Buffer>;
}

export function createFalClient(options: { key: string; fetchImpl?: typeof fetch; baseUrl?: string }): FalClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = (options.baseUrl ?? FAL_QUEUE_BASE).replace(/\/+$/, "");
  const authHeaders = { Authorization: `Key ${options.key}` };

  async function call(url: string, init: RequestInit, timeoutMs: number, context: string): Promise<Response> {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new FalError(`fal isteği zaman aşımı/ağ hatası (${context})`, true);
    }
    if (!response.ok) throw classifyHttp(response.status, context);
    return response;
  }

  return {
    async submit(endpoint, input) {
      const response = await call(
        `${base}/${endpoint}`,
        { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify(input) },
        20_000,
        "submit",
      );
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const requestId = typeof body?.request_id === "string" ? body.request_id : null;
      const statusUrl = typeof body?.status_url === "string" ? body.status_url : null;
      const responseUrl = typeof body?.response_url === "string" ? body.response_url : null;
      if (!requestId || !statusUrl || !responseUrl) throw new FalError("fal kuyruk yanıtı eksik", false);
      if (!isTrustedFalQueueUrl(statusUrl) || !isTrustedFalQueueUrl(responseUrl)) {
        throw new FalError("fal kuyruk yanıtı beklenmeyen bir adres içeriyor", false);
      }
      return { requestId, statusUrl, responseUrl };
    },

    async status(statusUrl) {
      if (!isTrustedFalQueueUrl(statusUrl)) throw new FalError("Güvenilmeyen fal durum adresi", false);
      const response = await call(statusUrl, { method: "GET", headers: authHeaders }, 10_000, "status");
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const status = body?.status;
      if (status === "IN_QUEUE" || status === "IN_PROGRESS" || status === "COMPLETED") return status;
      throw new FalError("fal durum yanıtı anlaşılamadı", true);
    },

    async result(responseUrl) {
      if (!isTrustedFalQueueUrl(responseUrl)) throw new FalError("Güvenilmeyen fal sonuç adresi", false);
      const response = await call(responseUrl, { method: "GET", headers: authHeaders }, 20_000, "result");
      return response.json().catch(() => {
        throw new FalError("fal sonuç yanıtı JSON değil", false);
      });
    },

    async downloadVideo(url) {
      if (!isTrustedFalMediaUrl(url)) throw new FalError("Video beklenmeyen bir adresten geliyor", false);
      const response = await call(url, { method: "GET" }, 60_000, "download");
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > FAL_MAX_VIDEO_BYTES) throw new FalError("Üretilen video çok büyük", false);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) throw new FalError("Üretilen video boş", true);
      if (buffer.length > FAL_MAX_VIDEO_BYTES) throw new FalError("Üretilen video çok büyük", false);
      return buffer;
    },
  };
}
