import { describe, expect, it } from "vitest";
import { fitsMonthlyCap, istanbulDateKey, istanbulMonthStart, moneyToKurus, quoteAiVideo, InvalidAiPriceInputError } from "./ai-pricing";

describe("quoteAiVideo", () => {
  it("charges cost x 1.5 (50 TL cost -> 75 TL)", () => {
    const quote = quoteAiVideo({ priceUsdPerSecond: 0.1, durationSeconds: 5, fxRate: 100, markup: 1.5 });
    expect(quote).toMatchObject({
      priceUsdPerSecond: "0.100000",
      costUsd: "0.500000",
      fxRate: "100.0000",
      costTry: "50.00",
      markup: "1.5000",
      chargeTry: "75.00",
    });
    expect(quote.chargeKurus).toBe(7500n);
  });

  it("rounds half-up to kuruş without float drift", () => {
    // 0.0333 $/s x 3 s = 0.0999 $ ; x 34.5678 = 3.45332... TL -> 3.45 ; x1.5 = 5.175 -> 5.18
    const quote = quoteAiVideo({ priceUsdPerSecond: 0.0333, durationSeconds: 3, fxRate: 34.5678, markup: 1.5 });
    expect(quote.costUsd).toBe("0.099900");
    expect(quote.costTry).toBe("3.45");
    expect(quote.chargeTry).toBe("5.18");
  });

  it("never charges less than cost", () => {
    const quote = quoteAiVideo({ priceUsdPerSecond: 0.000001, durationSeconds: 1, fxRate: 1.0001, markup: 1 });
    expect(BigInt(quote.chargeTry.replace(".", ""))).toBeGreaterThanOrEqual(BigInt(quote.costTry.replace(".", "")));
  });

  it("rejects invalid inputs", () => {
    expect(() => quoteAiVideo({ priceUsdPerSecond: 0.1, durationSeconds: 0, fxRate: 40, markup: 1.5 })).toThrow(InvalidAiPriceInputError);
    expect(() => quoteAiVideo({ priceUsdPerSecond: 0.1, durationSeconds: 5, fxRate: 40, markup: 0.9 })).toThrow(InvalidAiPriceInputError);
    expect(() => quoteAiVideo({ priceUsdPerSecond: Number.NaN, durationSeconds: 5, fxRate: 40, markup: 1.5 })).toThrow(InvalidAiPriceInputError);
    expect(() => quoteAiVideo({ priceUsdPerSecond: 0.1, durationSeconds: 5, fxRate: 0, markup: 1.5 })).toThrow(InvalidAiPriceInputError);
  });
});

describe("monthly cap", () => {
  it("allows up to and including the cap", () => {
    expect(fitsMonthlyCap(29_000n, 1_000n, 300)).toBe(true);
    expect(fitsMonthlyCap(29_000n, 1_001n, 300)).toBe(false);
    expect(fitsMonthlyCap(0n, 1n, 0)).toBe(false);
  });

  it("parses DB numeric strings to kuruş", () => {
    expect(moneyToKurus("75.00")).toBe(7500n);
    expect(moneyToKurus("75")).toBe(7500n);
    expect(moneyToKurus("0.005")).toBe(1n);
    expect(moneyToKurus(null)).toBe(0n);
  });
});

describe("Istanbul calendar", () => {
  it("starts the month at 00:00 Istanbul (UTC+3)", () => {
    // 2026-11-30 22:00Z = 2026-12-01 01:00 İstanbul -> Aralık başı
    expect(istanbulMonthStart(new Date("2026-11-30T22:00:00Z")).toISOString()).toBe("2026-11-30T21:00:00.000Z");
    expect(istanbulMonthStart(new Date("2026-11-30T20:00:00Z")).toISOString()).toBe("2026-10-31T21:00:00.000Z");
  });

  it("keys days in Istanbul time", () => {
    expect(istanbulDateKey(new Date("2026-11-30T21:30:00Z"))).toBe("2026-12-01");
  });
});
