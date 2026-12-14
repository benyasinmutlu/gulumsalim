// İş saati hesabı (geç kargo cezası): Cumartesi, Pazar ve Türkiye resmi
// tatilleri (bkz. turkish-holidays.ts) sayılmaz. "48 iş saati" = takvimde
// yalnız iş günlerinin saatleri ilerletilerek 48 saat; ödeme bir tatil/hafta
// sonu günü yapıldıysa sayım bir sonraki iş gününün 00:00'ında başlar.
// Zaman dilimi Europe/Istanbul (2016'dan beri sabit UTC+3, yaz saati yok).
import { isTurkishPublicHoliday } from "./turkish-holidays";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ISTANBUL_OFFSET_MS = 3 * HOUR_MS;

function istanbulDayStartUtc(date: Date): number {
  const local = date.getTime() + ISTANBUL_OFFSET_MS;
  return Math.floor(local / DAY_MS) * DAY_MS - ISTANBUL_OFFSET_MS;
}

function isoDateOfDayStart(dayStartUtc: number): string {
  return new Date(dayStartUtc + ISTANBUL_OFFSET_MS).toISOString().slice(0, 10);
}

export function isBusinessDay(dayStartUtc: number): boolean {
  const weekday = new Date(dayStartUtc + ISTANBUL_OFFSET_MS).getUTCDay(); // 0 Pazar, 6 Cumartesi
  if (weekday === 0 || weekday === 6) return false;
  return !isTurkishPublicHoliday(isoDateOfDayStart(dayStartUtc));
}

export function isBusinessDate(date: Date): boolean {
  return isBusinessDay(istanbulDayStartUtc(date));
}

// start'tan itibaren yalnız iş günlerinin saatlerini sayarak `hours` iş saati
// sonrasını döndürür.
export function addBusinessHours(start: Date, hours: number): Date {
  let remaining = hours * HOUR_MS;
  let dayStart = istanbulDayStartUtc(start);
  let cursor = start.getTime();
  // Güvenlik sınırı: en fazla ~1 yıl ilerle.
  for (let guard = 0; guard < 400; guard++) {
    if (isBusinessDay(dayStart)) {
      const dayEnd = dayStart + DAY_MS;
      const available = dayEnd - cursor;
      if (remaining <= available) return new Date(cursor + remaining);
      remaining -= available;
    }
    dayStart += DAY_MS;
    cursor = dayStart;
  }
  return new Date(cursor + remaining);
}

export const LATE_SHIPMENT_BUSINESS_HOURS = 48;

export function lateShipmentDeadline(paidAt: Date): Date {
  return addBusinessHours(paidAt, LATE_SHIPMENT_BUSINESS_HOURS);
}
