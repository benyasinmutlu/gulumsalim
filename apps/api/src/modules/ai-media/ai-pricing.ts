// =============================================================================
// Yapay zekâ üretim fiyatlandırması (SAF: DB/ağ yok).
// =============================================================================
// Satıcıdan alınan tutar = fal.ai maliyeti (USD) × USD/TRY kuru × kâr çarpanı
// (varsayılan 1.5: 50 TL maliyet -> 75 TL). Float ile para hesaplanmaz:
// fiyat mikro-dolar (1e-6), kur on-binde-bir (1e-4), çarpan baz puan (1e-4)
// tamsayılarına çevrilir, kuruş BigInt ile yarım-yukarı yuvarlanır.

const TEN_THOUSAND = 10_000n;

export interface AiPriceInput {
  priceUsdPerSecond: number;
  durationSeconds: number;
  fxRate: number;
  markup: number;
}

export interface AiPriceQuote {
  durationSeconds: number;
  priceUsdPerSecond: string;
  costUsd: string;
  fxRate: string;
  costTry: string;
  markup: string;
  chargeTry: string;
  chargeKurus: bigint;
}

export class InvalidAiPriceInputError extends Error {}

// Pozitif sonlu sayıyı verilen ölçekte tamsayıya çevirir (ör. 0.1 -> 100000 mikro).
function toScaled(value: number, scale: number, label: string): bigint {
  if (!Number.isFinite(value) || value < 0) throw new InvalidAiPriceInputError(`${label} geçersiz`);
  // toFixed ondalık gösterimi kesinleştirir; 1e21 üstü değerler zaten env sınırlarıyla engelli.
  const [whole, frac = ""] = value.toFixed(scale + 2).split(".");
  const digits = BigInt(`${whole}${frac.slice(0, scale)}`);
  const nextTwo = Number(frac.slice(scale, scale + 2).padEnd(2, "0"));
  return nextTwo >= 50 ? digits + 1n : digits;
}

function formatScaled(value: bigint, scale: number): string {
  const base = 10n ** BigInt(scale);
  return `${value / base}.${(value % base).toString().padStart(scale, "0")}`;
}

// a / b, yarım-yukarı (negatif olmayan değerler için).
function divRoundHalfUp(a: bigint, b: bigint): bigint {
  return (a * 2n + b) / (b * 2n);
}

export function formatKurusTry(kurus: bigint): string {
  return formatScaled(kurus, 2);
}

export function quoteAiVideo(input: AiPriceInput): AiPriceQuote {
  if (!Number.isInteger(input.durationSeconds) || input.durationSeconds <= 0) {
    throw new InvalidAiPriceInputError("Süre geçersiz");
  }
  if (!(input.markup >= 1)) throw new InvalidAiPriceInputError("Kâr çarpanı 1'den küçük olamaz");
  if (!(input.fxRate > 0)) throw new InvalidAiPriceInputError("Kur geçersiz");

  const priceMicroUsd = toScaled(input.priceUsdPerSecond, 6, "Fiyat");
  const costMicroUsd = priceMicroUsd * BigInt(input.durationSeconds);
  const fx4 = toScaled(input.fxRate, 4, "Kur");
  const markupBp = toScaled(input.markup, 4, "Kâr çarpanı");

  // mikro-USD (1e-6) × kur (1e-4) = 1e-10 TL; kuruş 1e-2 -> 1e8'e böl.
  const costKurus = divRoundHalfUp(costMicroUsd * fx4, 100_000_000n);
  const chargeKurus = divRoundHalfUp(costKurus * markupBp, TEN_THOUSAND);

  return {
    durationSeconds: input.durationSeconds,
    priceUsdPerSecond: formatScaled(priceMicroUsd, 6),
    costUsd: formatScaled(costMicroUsd, 6),
    fxRate: formatScaled(fx4, 4),
    costTry: formatScaled(costKurus, 2),
    markup: formatScaled(markupBp, 4),
    chargeTry: formatScaled(chargeKurus, 2),
    chargeKurus,
  };
}

// Aylık harcama sınırı kontrolü (kuruş). `committedKurus`: bu ay ücretlenen +
// devam eden işlerin tahmini tutarı.
export function fitsMonthlyCap(committedKurus: bigint, nextChargeKurus: bigint, capTry: number): boolean {
  const capKurus = toScaled(capTry, 2, "Aylık sınır");
  return committedKurus + nextChargeKurus <= capKurus;
}

// "149.90" gibi numeric string'i kuruşa çevirir (DB toplamları için).
export function moneyToKurus(value: string | number | null | undefined): bigint {
  if (value === null || value === undefined || value === "") return 0n;
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match?.[1]) return 0n;
  const frac = (match[2] ?? "").padEnd(2, "0");
  const base = BigInt(match[1]) * 100n + BigInt(frac.slice(0, 2));
  return Number(frac[2] ?? "0") >= 5 ? base + 1n : base;
}

// Türkiye 2016'dan beri sabit UTC+3 (yaz saati yok). Aylık sınır İstanbul
// takvim ayına göre sayılır.
export function istanbulMonthStart(now: Date): Date {
  const shifted = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1) - 3 * 60 * 60 * 1000);
}

export function istanbulDateKey(now: Date): string {
  return new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

