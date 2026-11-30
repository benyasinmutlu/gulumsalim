import { describe, expect, it, vi } from "vitest";
import { FxUnavailableError, getUsdTryRate, parseTcmbUsdSelling } from "./fx-rate";

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<Tarih_Date Tarih="30.11.2026" Date="11/30/2026">
  <Currency CrossOrder="0" Kod="USD" CurrencyCode="USD">
    <Unit>1</Unit><Isim>ABD DOLARI</Isim><CurrencyName>US DOLLAR</CurrencyName>
    <ForexBuying>42.9512</ForexBuying><ForexSelling>43.0286</ForexSelling>
  </Currency>
  <Currency CrossOrder="1" Kod="EUR" CurrencyCode="EUR">
    <ForexSelling>49.1000</ForexSelling>
  </Currency>
</Tarih_Date>`;

function memoryRedis(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    }),
  };
}

const now = new Date("2026-11-30T09:00:00Z");

describe("parseTcmbUsdSelling", () => {
  it("reads USD ForexSelling only", () => {
    expect(parseTcmbUsdSelling(XML)).toBe(43.0286);
  });

  it("rejects missing or absurd values", () => {
    expect(parseTcmbUsdSelling("<x/>")).toBeNull();
    expect(parseTcmbUsdSelling(XML.replace("43.0286", "0.0001"))).toBeNull();
  });
});

describe("getUsdTryRate", () => {
  it("uses today's cache first", async () => {
    const redis = memoryRedis({ "fx:usdtry:2026-11-30": "42.5" });
    const fetchImpl = vi.fn();
    await expect(getUsdTryRate({ redis, fetchImpl: fetchImpl as never, now })).resolves.toEqual({ rate: 42.5, source: "cache" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fetches TCMB and caches the day and the last-known rate", async () => {
    const redis = memoryRedis();
    const fetchImpl = vi.fn(async () => new Response(XML, { status: 200 }));
    await expect(getUsdTryRate({ redis, fetchImpl: fetchImpl as never, now })).resolves.toEqual({ rate: 43.0286, source: "tcmb" });
    expect(redis.store.get("fx:usdtry:2026-11-30")).toBe("43.0286");
    expect(redis.store.get("fx:usdtry:last")).toBe("43.0286");
  });

  it("falls back to the last known rate, then the env fallback", async () => {
    const failing = vi.fn(async () => {
      throw new Error("down");
    });
    await expect(getUsdTryRate({ redis: memoryRedis({ "fx:usdtry:last": "41" }), fetchImpl: failing as never, now })).resolves.toEqual({ rate: 41, source: "last_known" });
    await expect(getUsdTryRate({ redis: memoryRedis(), fetchImpl: failing as never, fallback: 40, now })).resolves.toEqual({ rate: 40, source: "fallback" });
  });

  it("refuses to price without any rate", async () => {
    const notOk = vi.fn(async () => new Response("err", { status: 503 }));
    await expect(getUsdTryRate({ redis: null, fetchImpl: notOk as never, now })).rejects.toBeInstanceOf(FxUnavailableError);
  });
});
