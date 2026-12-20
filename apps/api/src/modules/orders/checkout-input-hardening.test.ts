import { describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { billingSchema, checkoutEmailSchema, shippingAddressSchema, turkishMobilePhoneSchema, turkishPhoneSchema } from "./checkout.schemas";
import { canonicalEmail } from "./coupon.repository";
import { hasPgErrorCode } from "./order-concurrency";
import { buildRequestRateLimiter, ipSubject, sessionSubject } from "./request-rate-limit";

// bkz. satın alma denetimi PF-2/PF-13: oturum + IP kotası.
describe("buildRequestRateLimiter", () => {
  function fakeRedis() {
    const counters = new Map<string, number>();
    return {
      counters,
      eval: vi.fn(async (_script: string, _keys: number, key: string) => {
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return [next, 900];
      }),
    };
  }
  function fakeReply() {
    const reply = { statusCode: 200, headers: {} as Record<string, string>, body: undefined as unknown };
    return Object.assign(reply, {
      header(name: string, value: string) {
        reply.headers[name] = value;
        return this;
      },
      status(code: number) {
        reply.statusCode = code;
        return this;
      },
      send(body: unknown) {
        reply.body = body;
        return this;
      },
    });
  }

  it("rejects with 429 once the session quota is used, per session", async () => {
    const redis = fakeRedis();
    const limiter = buildRequestRateLimiter(redis as never, "coupon-apply", [
      { scope: "session", max: 2, subject: sessionSubject },
      { scope: "ip", max: 100, subject: ipSubject },
    ]);
    const request = (sessionId: string) => ({ session: { sessionId }, ip: "198.51.100.7" }) as unknown as FastifyRequest;
    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const reply = fakeReply();
      await limiter(request("s1"), reply as unknown as FastifyReply);
      codes.push(reply.statusCode);
    }
    expect(codes).toEqual([200, 200, 429]);
    const other = fakeReply();
    await limiter(request("s2"), other as unknown as FastifyReply);
    expect(other.statusCode).toBe(200);
    // İstemci kimliği anahtarda düz metin tutulmaz.
    expect([...redis.counters.keys()].some((key) => key.includes("198.51.100.7") || key.includes("s1"))).toBe(false);
  });
});

const address = {
  fullName: "Ayşe Yılmaz",
  phone: "0532 123 45 67",
  city: "İstanbul",
  district: "Kadıköy",
  addressLine: "Test Sk. No:1",
};

// bkz. satın alma denetimi PF-16.
describe("Turkish mobile phone validation", () => {
  it.each(["05321234567", "5321234567", "+90 532 123 45 67", "90 (532) 123-45-67", " 0532.123.45.67 "])(
    "accepts and normalises %s",
    (input) => {
      expect(turkishMobilePhoneSchema.parse(input)).toBe("05321234567");
    },
  );

  it.each(["aaaaaaaaaa", "02121234567", "0532123456", "+44 7911 123456", "0".repeat(40)])("rejects %s", (input) => {
    expect(turkishMobilePhoneSchema.safeParse(input).success).toBe(false);
  });
});

// Fatura telefonu sabit hat da olabilir; teslimat telefonu cep kalır.
describe("billing phone validation", () => {
  it.each([
    ["0212 123 45 67", "02121234567"],
    ["+90 (312) 123-45-67", "03121234567"],
    ["4441234567", "04441234567"],
    ["0850 123 45 67", "08501234567"],
    ["0532 123 45 67", "05321234567"],
  ])("accepts and normalises %s", (input, expected) => {
    expect(turkishPhoneSchema.parse(input)).toBe(expected);
  });

  it.each(["0612 123 45 67", "0912 123 45 67", "0212123456", "abc", "+44 20 7946 0958"])("rejects %s", (input) => {
    expect(turkishPhoneSchema.safeParse(input).success).toBe(false);
  });

  it("accepts a landline on the billing address but not on the shipping address", () => {
    const landline = { ...address, phone: "0212 123 45 67" };
    expect(billingSchema.parse(landline).phone).toBe("02121234567");
    expect(shippingAddressSchema.safeParse(landline).success).toBe(false);
  });
});

describe("shipping address limits", () => {
  it("accepts a normal address and drops an empty zip code", () => {
    expect(shippingAddressSchema.parse({ ...address, zipCode: "" })).toMatchObject({ phone: "05321234567", zipCode: undefined });
    expect(shippingAddressSchema.parse({ ...address, zipCode: "34710" }).zipCode).toBe("34710");
  });

  it("rejects oversized fields and a malformed zip code", () => {
    expect(shippingAddressSchema.safeParse({ ...address, addressLine: "x".repeat(301) }).success).toBe(false);
    expect(shippingAddressSchema.safeParse({ ...address, fullName: "x".repeat(101) }).success).toBe(false);
    expect(shippingAddressSchema.safeParse({ ...address, city: "x".repeat(51) }).success).toBe(false);
    expect(shippingAddressSchema.safeParse({ ...address, zipCode: "3471" }).success).toBe(false);
  });
});

// bkz. satın alma denetimi PF-14 / PF-13.
describe("guest e-mail normalisation", () => {
  it("trims and lower-cases the checkout e-mail", () => {
    expect(checkoutEmailSchema.parse("  Ayse@Example.COM ")).toBe("ayse@example.com");
  });

  it("maps case and plus-tag variants to one coupon-limit key", () => {
    expect(canonicalEmail(" Ayse+promo@Example.com")).toBe("ayse@example.com");
    expect(canonicalEmail("ayse@example.com")).toBe("ayse@example.com");
  });
});

// drizzle-orm 0.45 sürücü hatasını DrizzleQueryError içinde (cause) taşır.
describe("hasPgErrorCode", () => {
  it("finds the PostgreSQL code on the cause chain", () => {
    const wrapped = Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("duplicate"), { code: "23505" }) });
    expect(hasPgErrorCode(wrapped, "23505")).toBe(true);
    expect(hasPgErrorCode(wrapped, "23503")).toBe(false);
    expect(hasPgErrorCode({ code: "23503" }, "23503")).toBe(true);
    expect(hasPgErrorCode(null, "23505")).toBe(false);
  });
});

describe("Ödeme alanı hataları", () => {
  it("teslimat ve fatura alanlarını Türkçe açıklar", () => {
    const result = billingSchema.safeParse({
      ...address, addressLine: "x", city: "", district: "", fullName: "",
      company: { name: "", taxOffice: "", taxNumber: "x" },
    });
    const messages = result.error?.issues.map(issue => issue.message).join(" ");
    for (const field of ["Açık adres", "İlçe", "İl ", "Ad ve soyad", "Ticari unvan", "Vergi dairesi", "Vergi numarası"]) {
      expect(messages).toContain(field);
    }
    expect(messages).not.toMatch(/Too small|Invalid input|expected/i);
  });
});
