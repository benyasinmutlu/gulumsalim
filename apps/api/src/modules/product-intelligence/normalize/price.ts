import { CONFIDENCE, type FieldValue } from "../types";

// Satıcı elektronik tablolarındaki para biçimlerini toleranslı ayrıştırır:
// "₺1.234,56", "199,90 TL", "1,234.56", " 299.90 " vb. -> "1234.56".
// (Kaynak: vendor-bulk-import.service.ts toPriceString - buraya tek doğruluk
// kaynağı olarak taşındı; TR "1.500"=1500 binlik-ayraç düzeltmesi dahil.)
//
// Dönüş: FieldValue<string> - value "0.00" biçiminde ya da null (geçersiz).
// confidence: temiz girdi -> EXACT; kural temizlediyse -> CLEANED.
//
// bkz. listeleme denetimi PL-14: XML/feed ayrıştırıcısı da artık bu fonksiyonu
// kullanır (merchant-feed.parser.ts parseMoney). Tek ayraçta yalnız TAM 3 hane
// binlik sayılır; ERP/feed çıktılarındaki "149.9000" gibi 4+ haneli kesirler
// ondalıktır (binlik grubu her zaman 3 hanedir) - aksi halde 1.499.000 olurdu.
function isDecimalFraction(fraction: string): boolean {
  return fraction.length !== 3;
}

// Fiyat kolonları (products.base_price / compare_at_price, product_variants.
// price_override) numeric(10,2): en fazla 99.999.999,99 TL. Daha büyük bir
// değer INSERT'te "numeric field overflow" ile patlıyor ve toplu yüklemede
// bütün dosyayı ham SQL hatasıyla düşürüyordu - burada geçersiz sayılır.
export const MAX_PRICE = 99_999_999.99;
export const MAX_PRICE_LABEL = "99.999.999,99 TL";

// Girdi sayı olarak okunabiliyor ama fiyat kolonuna sığmıyor mu? (Satıcıya
// "geçersiz" yerine "çok yüksek" demek için.)
export function isPriceAboveLimit(raw: string | undefined | null): boolean {
  const parsed = parsePriceNumber(raw);
  return parsed !== null && Number(parsed.toFixed(2)) > MAX_PRICE;
}

export function normalizePrice(raw: string | undefined | null): FieldValue<string> {
  const input = (raw ?? "").trim();
  const parsed = parsePriceNumber(raw);
  if (parsed === null || Number(parsed.toFixed(2)) > MAX_PRICE) return { value: null, source: "input", confidence: CONFIDENCE.NONE };
  const neededCleanup = input.replace(/[^\d.,-]/g, "") !== input;
  return {
    value: parsed.toFixed(2),
    source: neededCleanup ? "rule" : "input",
    confidence: neededCleanup ? CONFIDENCE.CLEANED : CONFIDENCE.EXACT,
  };
}

function parsePriceNumber(raw: string | undefined | null): number | null {
  const input = (raw ?? "").trim();
  if (!input) return null;

  // Para sembolü/harf/boşluk temizle - sadece rakam, nokta, virgül, eksi kalsın.
  let s = input.replace(/[^\d.,-]/g, "");
  if (!s || s === "-") return null;

  const hasComma = s.includes(",");
  const hasDot = s.includes(".");
  if (hasComma && hasDot) {
    // İki ayraç: en sağdaki ondalık, diğerleri binlik.
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) {
      s = s.replace(/\./g, "").replace(",", "."); // TR: 1.234,56
    } else {
      s = s.replace(/,/g, ""); // EN: 1,234.56
    }
  } else if (hasComma) {
    const parts = s.split(",");
    if (parts.length === 2 && isDecimalFraction(parts[1]!)) s = parts[0] + "." + parts[1];
    else s = s.replace(/,/g, "");
  } else if (hasDot) {
    // Tek nokta + 3 hane dışı -> ondalık (12.99, 149.9000). Tam 3 hane ya da
    // birden çok nokta -> binlik (TR "1.500"=1500, "1.234.567").
    const parts = s.split(".");
    if (!(parts.length === 2 && isDecimalFraction(parts[1]!))) s = s.replace(/\./g, "");
  }

  const parsed = Number(s);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

// Stok adedi: "10", "10 adet" -> 10. Ondalık ("3.5") geçersiz (10x şişmeyi önler).
// Boş -> null (belirtilmemiş; çağıran varsayılan uygular).
export function normalizeStock(raw: string | undefined | null): FieldValue<number> {
  const input = (raw ?? "").trim();
  if (!input) return { value: null, source: "input", confidence: CONFIDENCE.NONE };
  if (/[.,]\d/.test(input)) return { value: null, source: "input", confidence: CONFIDENCE.NONE };
  const digits = input.replace(/[^\d-]/g, "");
  if (!digits) return { value: null, source: "input", confidence: CONFIDENCE.NONE };
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n < 0 || n > 1_000_000) return { value: null, source: "input", confidence: CONFIDENCE.NONE };
  const neededCleanup = digits !== input;
  return { value: n, source: neededCleanup ? "rule" : "input", confidence: neededCleanup ? CONFIDENCE.CLEANED : CONFIDENCE.EXACT };
}
