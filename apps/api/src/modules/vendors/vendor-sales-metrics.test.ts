import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  countedVendorSale,
  istanbulDayKeys,
  istanbulDayStart,
  istanbulMonthStart,
  istanbulMonthsAgoStart,
  saleDayIstanbulSql,
} from "./vendor-sales-metrics";

const ist = (iso: string) => new Date(`${iso}+03:00`);

// Panel Genel Bakış ve Raporlar aynı satış tanımını ve İstanbul takvimini
// kullanır. Eskiden bugün/ay sınırı sunucunun yerel saatiyle (setHours)
// hesaplanıyordu; UTC sunucuda İstanbul'un 00:00-03:00 arası satışları
// "dün"e düşüyordu.
describe("Istanbul calendar boundaries", () => {
  it("starts the day at 00:00 Istanbul even when UTC is still on the previous day", () => {
    const justAfterMidnight = new Date("2026-12-21T21:30:00Z"); // 22 Aralık 00:30 İstanbul
    expect(istanbulDayStart(justAfterMidnight)).toEqual(ist("2026-12-22T00:00:00"));
    expect(istanbulDayStart(ist("2026-12-22T23:59:00"))).toEqual(ist("2026-12-22T00:00:00"));
  });

  it("starts the month at the 1st 00:00 Istanbul", () => {
    expect(istanbulMonthStart(new Date("2026-11-30T21:30:00Z"))).toEqual(ist("2026-12-01T00:00:00"));
    expect(istanbulMonthsAgoStart(ist("2027-01-10T12:00:00"), 5)).toEqual(ist("2026-08-01T00:00:00"));
  });

  it("builds chart day keys in the Istanbul calendar, oldest first", () => {
    expect(istanbulDayKeys(new Date("2026-12-21T21:30:00Z"), 3)).toEqual(["2026-12-20", "2026-12-21", "2026-12-22"]);
  });
});

describe("counted vendor sale", () => {
  const dialect = new PgDialect();

  it("counts only paid orders and skips cancelled/refunded items", () => {
    const query = dialect.sqlToQuery(countedVendorSale(7));
    expect(query.sql).toContain(`"order_items"."vendor_id" = $1`);
    expect(query.sql).toContain(`"orders"."payment_status" = $2`);
    expect(query.sql).toMatch(/"order_items"\."vendor_status" not in \(\$3, \$4\)/);
    expect(query.params).toEqual([7, "paid", "cancelled", "refunded"]);
  });

  it("buckets days by payment time in Europe/Istanbul", () => {
    const query = dialect.sqlToQuery(saleDayIstanbulSql);
    expect(query.sql).toBe(`to_char(COALESCE("orders"."paid_at", "orders"."created_at") AT TIME ZONE 'Europe/Istanbul', 'YYYY-MM-DD')`);
  });
});
