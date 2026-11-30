import { describe, expect, it } from "vitest";
import {
  BANK_OTP_MAX_ATTEMPTS,
  BANK_OTP_MAX_REQUESTS,
  BankOtpRateLimitedError,
  issueBankOtp,
  maskEmail,
  verifyBankOtp,
  type BankOtpRedis,
} from "./vendor-bank-otp";

function fakeRedis(): BankOtpRedis & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async set(key, value) { store.set(key, value); return "OK"; },
    async get(key) { return store.get(key) ?? null; },
    async del(...keys) { let n = 0; for (const k of keys) if (store.delete(k)) n++; return n; },
    async incr(key) { const v = Number(store.get(key) ?? "0") + 1; store.set(key, String(v)); return v; },
    async expire() { return 1; },
  };
}

describe("vendor bank OTP", () => {
  it("stores only a hash and accepts the code once", async () => {
    const redis = fakeRedis();
    const code = await issueBankOtp(redis, 7, () => "123456");
    expect(code).toBe("123456");
    expect([...redis.store.values()].some((v) => v.includes("123456"))).toBe(false);
    expect(await verifyBankOtp(redis, 7, "123456")).toBe(true);
    expect(await verifyBankOtp(redis, 7, "123456")).toBe(false);
  });

  it("rejects wrong codes and burns the code after max attempts", async () => {
    const redis = fakeRedis();
    await issueBankOtp(redis, 7, () => "123456");
    for (let i = 0; i < BANK_OTP_MAX_ATTEMPTS; i++) expect(await verifyBankOtp(redis, 7, "000000")).toBe(false);
    expect(await verifyBankOtp(redis, 7, "123456")).toBe(false);
  });

  it("codes are per vendor", async () => {
    const redis = fakeRedis();
    await issueBankOtp(redis, 7, () => "123456");
    expect(await verifyBankOtp(redis, 8, "123456")).toBe(false);
  });

  it("limits code requests", async () => {
    const redis = fakeRedis();
    for (let i = 0; i < BANK_OTP_MAX_REQUESTS; i++) await issueBankOtp(redis, 7);
    await expect(issueBankOtp(redis, 7)).rejects.toBeInstanceOf(BankOtpRateLimitedError);
  });

  it("masks e-mail addresses", () => {
    expect(maskEmail("ayse.yilmaz@gmail.com")).toBe("ay*********@gmail.com");
    expect(maskEmail("a@x.com")).toBe("a***@x.com");
  });
});
