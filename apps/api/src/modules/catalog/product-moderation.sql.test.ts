import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { adminTakedownSql } from "./product-moderation.repository";

// bkz. listeleme denetimi PL-6: GET /vendor/products her satır için admin
// takedown bayrağını isProductUnderAdminTakedown ile aynı kurala göre hesaplar.
describe("adminTakedownSql", () => {
  it("reads the latest admin product status decision for the outer product", () => {
    const query = new PgDialect().sqlToQuery(adminTakedownSql(sql.raw(`"products"."id"`)));
    expect(query.sql).toContain(`= "products"."id"`);
    expect(query.sql).toContain(`'product'`);
    expect(query.sql).toMatch(/ORDER BY .*created_at.* DESC, .*id.* DESC LIMIT 1/);
    expect(query.sql.startsWith("COALESCE((SELECT")).toBe(true);
    expect(query.params).toEqual(["inactive", "rejected", "draft", "pending", "active", "inactive", "rejected"]);
  });
});
