import { istanbulDateKey } from "./ai-pricing";

// USD/TRY kuru: TCMB'nin günlük gösterge kuru (today.xml, USD ForexSelling).
// Sıra: bugünün önbelleği -> TCMB -> son bilinen kur (en fazla 7 gün) ->
// FX_USD_TRY_FALLBACK. Hiçbiri yoksa üretim fiyatlanamaz ve başlatılmaz.

export const TCMB_TODAY_URL = "https://www.tcmb.gov.tr/kurlar/today.xml";
const LAST_KNOWN_KEY = "fx:usdtry:last";
const LAST_KNOWN_TTL_SEC = 7 * 24 * 60 * 60;
const DAY_TTL_SEC = 26 * 60 * 60;
// Makul aralık dışı bir değer (ayrıştırma hatası, bozuk yanıt) kullanılmaz.
const MIN_RATE = 1;
const MAX_RATE = 1000;

export type FxSource = "tcmb" | "cache" | "last_known" | "fallback";

export interface FxRate {
  rate: number;
  source: FxSource;
}

export class FxUnavailableError extends Error {
  constructor() {
    super("Döviz kuru alınamadı");
    this.name = "FxUnavailableError";
  }
}

interface FxRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", ttl: number): Promise<unknown>;
}

function sane(rate: number): boolean {
  return Number.isFinite(rate) && rate >= MIN_RATE && rate <= MAX_RATE;
}

// <Currency ... CurrencyCode="USD"> ... <ForexSelling>43.1234</ForexSelling>
export function parseTcmbUsdSelling(xml: string): number | null {
  const block = /<Currency\b[^>]*CurrencyCode="USD"[^>]*>([\s\S]*?)<\/Currency>/.exec(xml)?.[1];
  if (!block) return null;
  const raw = /<ForexSelling>\s*([\d.,]+)\s*<\/ForexSelling>/.exec(block)?.[1];
  if (!raw) return null;
  const rate = Number(raw.replace(",", "."));
  return sane(rate) ? rate : null;
}

export async function getUsdTryRate(options: {
  redis: FxRedis | null;
  fetchImpl?: typeof fetch;
  fallback?: number;
  now?: Date;
  timeoutMs?: number;
}): Promise<FxRate> {
  const now = options.now ?? new Date();
  const dayKey = `fx:usdtry:${istanbulDateKey(now)}`;
  const redis = options.redis;

  if (redis) {
    const cached = Number(await redis.get(dayKey).catch(() => null));
    if (sane(cached)) return { rate: cached, source: "cache" };
  }

  try {
    const response = await (options.fetchImpl ?? fetch)(TCMB_TODAY_URL, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
      headers: { Accept: "application/xml" },
    });
    if (response.ok) {
      const rate = parseTcmbUsdSelling(await response.text());
      if (rate !== null) {
        if (redis) {
          await redis.set(dayKey, String(rate), "EX", DAY_TTL_SEC).catch(() => undefined);
          await redis.set(LAST_KNOWN_KEY, String(rate), "EX", LAST_KNOWN_TTL_SEC).catch(() => undefined);
        }
        return { rate, source: "tcmb" };
      }
    }
  } catch {
    // ağ hatası/zaman aşımı: aşağıdaki yedeklere düş
  }

  if (redis) {
    const last = Number(await redis.get(LAST_KNOWN_KEY).catch(() => null));
    if (sane(last)) return { rate: last, source: "last_known" };
  }
  if (options.fallback !== undefined && sane(options.fallback)) {
    return { rate: options.fallback, source: "fallback" };
  }
  throw new FxUnavailableError();
}
