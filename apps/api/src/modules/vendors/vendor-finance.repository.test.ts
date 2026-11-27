import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Sahte sorgu oluşturucu: her zincir çağrısını kaydeder, await edilince
// sıradaki sonuç kümesini döner.
const database = vi.hoisted(() => {
  const state = { results: [] as unknown[][], calls: [] as { method: string; args: unknown[] }[] };
  function makeChain(): unknown {
    const chain: unknown = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (value: unknown) => void) => resolve(state.results.shift() ?? []);
        }
        return (...args: unknown[]) => {
          state.calls.push({ method: String(prop), args });
          return chain;
        };
      },
    });
    return chain;
  }
  return { state, db: { select: (...args: unknown[]) => { state.calls.push({ method: "select", args }); return makeChain(); } } };
});

vi.mock("../../db/client", () => ({ db: database.db }));

import { orderItems } from "../../db/schema/index";
import { earningNotRefunded, getVendorWalletSummary, listVendorRefundsWithOrder } from "./vendor-finance.repository";

const dialect = new PgDialect();

beforeEach(() => {
  database.state.results = [];
  database.state.calls = [];
});

// bkz. mağaza denetimi VU-23.
describe("vendor finance totals and refund amounts", () => {
  it("excludes refunded order items from the lifetime earnings total", async () => {
    database.state.results = [
      [{ walletBalance: "0.00", commissionRate: null }],
      [{ totalGross: "100.00", totalNet: "90.00" }],
      [{ totalPaid: "0" }],
      [{ totalGross: "0" }],
    ];
    await getVendorWalletSummary(5);

    const earningsSelect = database.state.calls.findIndex((c) => c.method === "select" && JSON.stringify(Object.keys(c.args[0] as object)) === '["totalGross","totalNet"]');
    const afterSelect = database.state.calls.slice(earningsSelect + 1);
    const join = afterSelect.find((c) => c.method === "innerJoin");
    expect(join?.args[0]).toBe(orderItems);
    const where = afterSelect.find((c) => c.method === "where");
    const rendered = dialect.sqlToQuery(where!.args[0] as never);
    expect(rendered.sql).toContain('"order_items"."vendor_status" <>');
    expect(rendered.params).toContain("refunded");
  });

  it("renders the shared refunded-earning filter", () => {
    const rendered = dialect.sqlToQuery(earningNotRefunded as never);
    expect(rendered.sql).toBe('"order_items"."vendor_status" <> $1');
    expect(rendered.params).toEqual(["refunded"]);
  });

  it("shows the refunded or actually paid amount instead of the list line total", async () => {
    database.state.results = [
      [
        { id: 1, orderNumber: "A1", reason: "x", status: "refunded", total: "200.00", paidAmount: "150.00", refundedAmount: "150.00", requestedAt: new Date() },
        { id: 2, orderNumber: "A2", reason: "y", status: "pending", total: "200.00", paidAmount: "180.00", refundedAmount: null, requestedAt: new Date() },
        { id: 3, orderNumber: "A3", reason: "z", status: "pending", total: "80.00", paidAmount: null, refundedAmount: null, requestedAt: new Date() },
      ],
    ];
    const rows = await listVendorRefundsWithOrder(5);
    expect(rows.map((r) => r.amount)).toEqual(["150.00", "180.00", "80.00"]);
    expect(rows[0]).not.toHaveProperty("total");
    expect(rows[0]).not.toHaveProperty("paidAmount");
  });
});
