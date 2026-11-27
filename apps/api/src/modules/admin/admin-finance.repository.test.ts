import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { earningNotRefundedSql } from "./admin-finance.repository";

// bkz. mağaza denetimi VU-23: iade edilen kalemlerin kazancı platform
// toplamlarından düşülür; filtre alt sorgu içinde de doğru tabloya bağlanmalı.
describe("earningNotRefundedSql", () => {
  it("correlates on the fully qualified vendor_earnings.order_item_id", () => {
    const { sql } = new PgDialect().sqlToQuery(earningNotRefundedSql);
    expect(sql).toBe(
      `NOT EXISTS (SELECT 1 FROM "order_items" oi WHERE oi.id = "vendor_earnings"."order_item_id" AND oi.vendor_status = 'refunded')`,
    );
  });
});
