import { createHash, randomInt, timingSafeEqual } from "node:crypto";

// Google ile kayıt olmuş (şifresi olmayan) bireysel satıcı, banka/IBAN
// değişikliğinde "mevcut şifre" giremiyordu (bkz. mağaza denetimi VU-4 kalıntısı).
// Bu satıcılar için bağlı müşteri e-postasına tek kullanımlık 6 haneli kod
// gönderilir. Kod Redis'te yalnız özet (hash) olarak, 10 dk TTL ile tutulur;
// en fazla 5 deneme, 15 dk'da en fazla 3 kod isteği.
export const BANK_OTP_TTL_SECONDS = 10 * 60;
export const BANK_OTP_MAX_ATTEMPTS = 5;
export const BANK_OTP_REQUEST_WINDOW_SECONDS = 15 * 60;
export const BANK_OTP_MAX_REQUESTS = 3;

export interface BankOtpRedis {
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

export class BankOtpRateLimitedError extends Error {}

const codeKey = (vendorId: number) => `vendor-bank-otp:${vendorId}`;
const attemptsKey = (vendorId: number) => `vendor-bank-otp-attempts:${vendorId}`;
const requestsKey = (vendorId: number) => `vendor-bank-otp-requests:${vendorId}`;

function hashCode(vendorId: number, code: string) {
  return createHash("sha256").update(`bank-otp:${vendorId}:${code}`).digest("hex");
}

export async function issueBankOtp(redis: BankOtpRedis, vendorId: number, generate: () => string = () => String(randomInt(0, 1_000_000)).padStart(6, "0")): Promise<string> {
  const requests = await redis.incr(requestsKey(vendorId));
  if (requests === 1) await redis.expire(requestsKey(vendorId), BANK_OTP_REQUEST_WINDOW_SECONDS);
  if (requests > BANK_OTP_MAX_REQUESTS) throw new BankOtpRateLimitedError();

  const code = generate();
  await redis.set(codeKey(vendorId), hashCode(vendorId, code), "EX", BANK_OTP_TTL_SECONDS);
  await redis.del(attemptsKey(vendorId));
  return code;
}

// Tek kullanımlık: doğru kod ve 5. denemeyi aşan hatalı kod anahtarı siler.
export async function verifyBankOtp(redis: BankOtpRedis, vendorId: number, code: string): Promise<boolean> {
  const stored = await redis.get(codeKey(vendorId));
  if (!stored) return false;

  const attempts = await redis.incr(attemptsKey(vendorId));
  if (attempts === 1) await redis.expire(attemptsKey(vendorId), BANK_OTP_TTL_SECONDS);
  if (attempts > BANK_OTP_MAX_ATTEMPTS) {
    await redis.del(codeKey(vendorId), attemptsKey(vendorId));
    return false;
  }

  const expected = Buffer.from(stored, "hex");
  const actual = Buffer.from(hashCode(vendorId, code.trim()), "hex");
  const ok = expected.length === actual.length && timingSafeEqual(expected, actual);
  if (ok) await redis.del(codeKey(vendorId), attemptsKey(vendorId));
  return ok;
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${"*".repeat(Math.max(3, local.length - visible.length))}@${domain}`;
}
