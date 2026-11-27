import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { isAdminTakedownAction } from "./product-moderation.repository";
import { stockRestoreStatusSql } from "../orders/order.repository";

// bkz. güvenlik denetimi M2.
describe("isAdminTakedownAction", () => {
  it("treats only an admin inactive/rejected decision as a takedown", () => {
    expect(isAdminTakedownAction("inactive")).toBe(true);
    expect(isAdminTakedownAction("rejected")).toBe(true);
    expect(isAdminTakedownAction("active")).toBe(false);
    expect(isAdminTakedownAction("pending")).toBe(false);
    expect(isAdminTakedownAction(null)).toBe(false);
    expect(isAdminTakedownAction(undefined)).toBe(false);
  });
});

describe("stockRestoreStatusSql", () => {
  it("reactivates only a stock-out product that nobody edited after the reservation", () => {
    const reservedAt = new Date("2026-11-27T10:00:00.000Z");
    const query = new PgDialect().sqlToQuery(stockRestoreStatusSql(reservedAt));
    expect(query.sql).toBe(
      `CASE WHEN "products"."status" = 'inactive' AND "products"."stock" <= 0 AND "products"."updated_at" <= $1 THEN 'active' ELSE "products"."status" END`,
    );
    expect(query.params).toHaveLength(1);
  });
});
