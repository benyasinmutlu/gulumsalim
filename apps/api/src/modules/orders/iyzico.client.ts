import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import Iyzipay from "iyzipay";
import { env } from "../../config/env";

const iyzipay = new Iyzipay({
  apiKey: env.IYZICO_API_KEY,
  secretKey: env.IYZICO_SECRET_KEY,
  uri: env.IYZICO_BASE_URL,
});

export interface CheckoutFormInitResult {
  status: string;
  token: string;
  checkoutFormContent?: string;
  errorCode?: string;
  paymentPageUrl?: string;
  errorMessage?: string;
}

function createCheckoutForm(request: Record<string, unknown>): Promise<CheckoutFormInitResult> {
  return new Promise((resolve, reject) => {
    iyzipay.checkoutFormInitialize.create(request, (err, result) => {
      if (err) reject(err);
      else resolve(result as CheckoutFormInitResult);
    });
  });
}

// bkz. satın alma denetimi PF-1/PF-4: iyzipay SDK'sı (postman-request)
// zaman aşımı geçirmiyor - yanıt gelmezse istek sonsuza kadar bekliyordu.
// nginx /api/'yi 30 sn'de kestiği için çağrılar bu sürelerin çok altında
// tutulur: retrieve deneme başına 10 sn (en fazla 2 deneme ≈ 20 sn),
// initialize tek deneme 20 sn. Zaman aşımında SDK isteği arka planda
// sürebilir; biz yalnız beklemeyi bırakırız (sonuç "bilinmiyor" sayılır).
export const IYZICO_RETRIEVE_TIMEOUT_MS = 10_000;
export const IYZICO_RETRIEVE_MAX_ATTEMPTS = 2;
export const IYZICO_INITIALIZE_TIMEOUT_MS = 20_000;
export const IYZICO_TIMEOUT_CODE = "IYZICO_TIMEOUT";

export class IyzicoTimeoutError extends Error {
  readonly code = IYZICO_TIMEOUT_CODE;
  constructor(operation: string, timeoutMs: number) {
    super(`iyzico ${operation} isteği ${timeoutMs} ms içinde yanıt vermedi`);
  }
}

function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new IyzicoTimeoutError(label, timeoutMs)), timeoutMs);
    operation().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", IYZICO_TIMEOUT_CODE]);

// iyzico'nun sandbox uç noktası zaman zaman TLS bağlantısını sıfırlıyor
// (ECONNRESET) - VPS'ten manuel curl/openssl testlerinde de görüldü, aynı
// istek bir sonraki denemede sorunsuz geçiyor. Bu, ödeme adımı olduğu için
// (sepet -> ödeme dönüşümünün tek noktası) sessizce başarısız olmaması adına
// kısa bir backoff ile birkaç kez yeniden denenir.
async function withNetworkRetry<T>(operation: () => Promise<T>, maxAttempts = 3): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const isRetryable = typeof code === "string" && RETRYABLE_CODES.has(code);
      if (!isRetryable || attempt === maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  throw new Error("unreachable");
}

// bkz. satın alma denetimi PF-4: tek deneme, 20 sn tavan. Zaman aşımı/ağ
// hatası çağıran tarafta (checkout.service.ts) mevcut PaymentInitError
// yoluna düşer. Yeniden deneme bilinçli olarak yok: üç deneme × bekleme
// nginx'in 30 sn sınırını aşıp tarayıcıya 504 döndürüyordu.
export function initializeCheckoutForm(request: Record<string, unknown>): Promise<CheckoutFormInitResult> {
  return withTimeout(() => createCheckoutForm(request), IYZICO_INITIALIZE_TIMEOUT_MS, "initialize");
}

export interface CheckoutFormRetrieveResult {
  status: string;
  paymentStatus: string;
  fraudStatus?: number;
  token: string;
  basketId: string;
  price: string;
  paidPrice: string;
  paymentId?: string;
  currency?: string;
  conversationId?: string;
  signature?: string;
  itemTransactions?: Array<{
    itemId?: string;
    paymentTransactionId?: string;
    price?: string;
    paidPrice?: string;
  }>;
  // Basarili odemede iyzico'nun urettigi islem kimligi - refundV2.create
  // bir odemeyi token'la degil bu ID ile geri alir (bkz. refundPayment).
  errorMessage?: string;
}

function trimDecimalZeros(value: string): string {
  if (!value.includes(".")) return value;
  const trimmed = value.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed || "0";
}

// iyzico CF Retrieve resmi imza sirasi:
// paymentStatus:paymentId:currency:basketId:conversationId:paidPrice:price:token
export function verifyCheckoutFormSignature(result: CheckoutFormRetrieveResult, secretKey = env.IYZICO_SECRET_KEY): boolean {
  const { paymentStatus, paymentId, currency, basketId, conversationId, paidPrice, price, token, signature } = result;
  if (!paymentStatus || !paymentId || currency !== "TRY" || !basketId || conversationId == null || !paidPrice || !price || !token || !signature) return false;
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const payload = [paymentStatus, paymentId, currency, basketId, conversationId, trimDecimalZeros(String(paidPrice)), trimDecimalZeros(String(price)), token].join(":");
  const expected = Buffer.from(createHmac("sha256", secretKey).update(payload).digest("hex"), "hex");
  const supplied = Buffer.from(signature, "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function retrieveCheckoutFormOnce(token: string): Promise<CheckoutFormRetrieveResult> {
  return new Promise((resolve, reject) => {
    iyzipay.checkoutForm.retrieve({ locale: "tr", token }, (err, result) => {
      if (err) reject(err);
      else resolve(result as CheckoutFormRetrieveResult);
    });
  });
}

export interface RefundResult {
  status: string;
  paymentId?: string;
  price?: string;
  currency?: string;
  conversationId?: string;
  signature?: string;
  retryable?: boolean;
  errorMessage?: string;
}

export function verifyRefundSignature(result: RefundResult, secretKey = env.IYZICO_SECRET_KEY): boolean {
  const { paymentId, price, currency, conversationId, signature } = result;
  if (!paymentId || !price || !currency || conversationId == null || !signature || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const payload = [paymentId, trimDecimalZeros(String(price)), currency, conversationId].join(":");
  const expected = Buffer.from(createHmac("sha256", secretKey).update(payload).digest("hex"), "hex");
  const supplied = Buffer.from(signature, "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

// conversationId çağıran tarafından verilebilir: iade talebi claim edilirken
// order_refunds.provider_refund_ref'e yazılır, böylece sonucu belirsiz kalan bir
// iade iyzico panelinde bu referansla aranabilir (bkz. admin-refunds.repository.ts).
export function refundItemPayment(params: { paymentTransactionId: string; price: string; ip: string; conversationId?: string }): Promise<RefundResult> {
  return new Promise((resolve, reject) => {
    const refund = (iyzipay as unknown as {
      refund: { create: (request: Record<string, unknown>, callback: (err: unknown, result: unknown) => void) => void };
    }).refund;
    refund.create(
      {
        locale: "tr",
        conversationId: params.conversationId ?? randomUUID(),
        paymentTransactionId: params.paymentTransactionId,
        price: params.price,
        currency: "TRY",
        ip: params.ip,
      },
      (err: unknown, result: unknown) => {
        if (err) reject(err);
        else resolve(result as RefundResult);
      },
    );
  });
}

// Mutabakat sorgusunda gecici ag hatasi siparisi pending birakmasin.
// bkz. satın alma denetimi PF-1: deneme başına 10 sn, en fazla 2 deneme.
export function retrieveCheckoutForm(token: string): Promise<CheckoutFormRetrieveResult> {
  return withNetworkRetry(
    () => withTimeout(() => retrieveCheckoutFormOnce(token), IYZICO_RETRIEVE_TIMEOUT_MS, "retrieve"),
    IYZICO_RETRIEVE_MAX_ATTEMPTS,
  );
}

export type CheckoutFormOutcome = "success" | "failure" | "unknown";

// bkz. satın alma denetimi PF-1: SDK her HTTP durumunda çözümlenir - JSON
// hata gövdesi ({status:"failure", errorMessage:"Sistem hatası"}), HTML 502
// sayfası (string) ya da 3-D Secure'u hâlâ süren bir token (INIT_THREEDS)
// eskiden "başarısız" sayılıp siparişi iptal ediyordu; para çekilmiş
// olabilirdi. Artık yalnız GEÇERLİ bir iyzico cevabı (status "success") ve
// paymentStatus "FAILURE" kesin başarısızlıktır. SUCCESS ayrıca imza/tutar
// doğrulamasından geçer (bkz. checkout.service.ts). Geri kalan her şey
// "unknown": sipariş bekler, mutabakat tekrar sorar.
export function classifyCheckoutFormResult(
  result: unknown,
  expected: { token: string; basketId?: string },
): CheckoutFormOutcome {
  if (!result || typeof result !== "object") return "unknown";
  const value = result as Partial<CheckoutFormRetrieveResult>;
  if (value.token !== undefined && value.token !== expected.token) return "unknown";
  if (value.basketId !== undefined && expected.basketId !== undefined && value.basketId !== expected.basketId) return "unknown";
  if (value.paymentStatus === "SUCCESS") return "success";
  if (value.status === "success" && value.paymentStatus === "FAILURE") return "failure";
  return "unknown";
}

// bkz. kullanıcı isteği: "ürün satıcıya teslim edildiğinden emin
// olduğumuzda müşteriye parasını iade edeceğiz" - admin-refunds.service.ts
// bu fonksiyonu, satıcı iade edilen ürünü fiziksel olarak aldığını
// işaretledikten SONRA çağırır, sipariş oluşturulurken değil.
export function refundPayment(params: { paymentId: string; price: string; ip: string; conversationId?: string }): Promise<RefundResult> {
  return new Promise((resolve, reject) => {
    iyzipay.refundV2.create(
      {
        locale: "tr",
        conversationId: params.conversationId ?? randomUUID(),
        paymentId: params.paymentId,
        price: params.price,
        currency: "TRY",
        ip: params.ip,
      },
      (err, result) => {
        if (err) reject(err);
        else resolve(result as RefundResult);
      },
    );
  });
}
