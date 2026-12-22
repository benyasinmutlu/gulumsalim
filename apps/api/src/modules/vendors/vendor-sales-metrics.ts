import { and, eq, notInArray, sql, type SQL } from "drizzle-orm";
import { orderItems, orders } from "../../db/schema/index";

// Satıcı satış metriklerinin ortak tanımı - panel "Genel Bakış"
// (vendor-dashboard.repository.ts) ve "Raporlar" (vendor-reports.routes.ts)
// aynı kuralı kullanır: ödemesi alınmış siparişteki, iptal edilmemiş ve iade
// edilmemiş kalemler. Ödenmemiş/terk edilmiş sepetler ve iptal/iade kalemleri
// ciroya, adede ve en çok satanlara girmez.
export const EXCLUDED_SALE_ITEM_STATUSES = ["cancelled", "refunded"] as const;

export function countedVendorSale(vendorId: number): SQL {
  return and(
    eq(orderItems.vendorId, vendorId),
    eq(orders.paymentStatus, "paid"),
    notInArray(orderItems.vendorStatus, [...EXCLUDED_SALE_ITEM_STATUSES]),
  )!;
}

// Satış anı: ödemenin kesinleştiği an (paid_at; 0077 öncesi siparişlerde
// sipariş anı). Gün/ay kırılımı Europe/Istanbul takvimine göre yapılır;
// sunucunun ya da veritabanı oturumunun saat dilimine bağlı değildir.
export const saleAtSql = sql`COALESCE(${orders.paidAt}, ${orders.createdAt})`;
export const saleDayIstanbulSql = sql<string>`to_char(${saleAtSql} AT TIME ZONE 'Europe/Istanbul', 'YYYY-MM-DD')`;
export const saleMonthIstanbulSql = sql<string>`to_char(${saleAtSql} AT TIME ZONE 'Europe/Istanbul', 'YYYY-MM')`;

// Türkiye 2016'dan beri yaz saati uygulamadan sabit UTC+3 (bkz.
// vendor-payout-cycle.ts ISTANBUL_OFFSET_MS).
const ISTANBUL_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function istanbulParts(date: Date) {
  const shifted = new Date(date.getTime() + ISTANBUL_OFFSET_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate() };
}

// İstanbul takvim gününün başlangıcı (UTC anı olarak).
export function istanbulDayStart(now: Date): Date {
  const { year, month, day } = istanbulParts(now);
  return new Date(Date.UTC(year, month, day) - ISTANBUL_OFFSET_MS);
}

// İstanbul takvim ayının başlangıcı (UTC anı olarak).
export function istanbulMonthStart(now: Date): Date {
  const { year, month } = istanbulParts(now);
  return new Date(Date.UTC(year, month, 1) - ISTANBUL_OFFSET_MS);
}

// Son `days` İstanbul takvim gününün anahtarları (YYYY-MM-DD), eskiden yeniye.
export function istanbulDayKeys(now: Date, days: number): string[] {
  const today = istanbulDayStart(now).getTime() + ISTANBUL_OFFSET_MS;
  const keys: string[] = [];
  for (let i = days - 1; i >= 0; i--) keys.push(new Date(today - i * DAY_MS).toISOString().slice(0, 10));
  return keys;
}

// `months` ay önceki İstanbul takvim ayının başlangıcı (0 = bu ay).
export function istanbulMonthsAgoStart(now: Date, months: number): Date {
  const { year, month } = istanbulParts(now);
  return new Date(Date.UTC(year, month - months, 1) - ISTANBUL_OFFSET_MS);
}
