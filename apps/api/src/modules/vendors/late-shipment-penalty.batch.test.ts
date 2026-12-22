import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Geç kargo cezası taraması: SQL ön eleme, deterministik sıra ve tüm adayların
// keyset sayfalamayla taranması. Gerçek SQL davranışı (NOT EXISTS, kısmi
// benzersiz indeks) money-rules.integration.test.ts'de doğrulanır.
const database = vi.hoisted(() => {
  const state = {
    pages: [] as unknown[][],
    queries: [] as { method: string; args: unknown[] }[][],
  };
  function makeChain(calls: { method: string; args: unknown[] }[]): unknown {
    const chain: unknown = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then") return (resolve: (value: unknown) => void) => resolve(state.pages.shift() ?? []);
        return (...args: unknown[]) => {
          calls.push({ method: String(prop), args });
          return chain;
        };
      },
    });
    return chain;
  }
  return {
    state,
    db: {
      select: (...args: unknown[]) => {
        const calls = [{ method: "select", args }];
        state.queries.push(calls);
        return makeChain(calls);
      },
      transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({}),
    },
  };
});
const recordVendorAdjustmentTx = vi.hoisted(() => vi.fn());

vi.mock("../../db/client", () => ({ db: database.db }));
vi.mock("../../config/env", () => ({ env: {} }));
vi.mock("./vendor-adjustments", () => ({ recordVendorAdjustmentTx }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn().mockResolvedValue(undefined) }));
// Ceza tabanı (satıcı kampanya payı) ayrı bir okuma: aday sayfalarını tüketmesin.
vi.mock("./vendor-sale-value", () => ({ findVendorCampaignDiscount: vi.fn().mockResolvedValue("0.00") }));

import { applyLateShipmentPenalties } from "./late-shipment-penalty";

const dialect = new PgDialect();
const ist = (iso: string) => new Date(`${iso}+03:00`);
const now = ist("2026-12-12T10:00:00");

function row(id: number, paidAt: Date, shippedAt: Date | null) {
  return { id, vendorId: 3, orderNumber: `GS-${id}`, productName: "Ürün", total: "100.00", paidAmount: null, shippedAt, paidAt };
}

function rendered(query: { method: string; args: unknown[] }[], method: string) {
  const call = query.find((c) => c.method === method);
  return dialect.sqlToQuery(call!.args[0] as never);
}

beforeEach(() => {
  database.state.pages = [];
  database.state.queries = [];
  recordVendorAdjustmentTx.mockReset();
  recordVendorAdjustmentTx.mockResolvedValue({ id: 1 });
});

describe("applyLateShipmentPenalties paging", () => {
  it("pages through every candidate by id and penalises only late items", async () => {
    const monday = ist("2026-12-07T10:00:00"); // son tarih Çarşamba 10:00
    const friday = ist("2026-12-04T18:00:00"); // son tarih Salı 18:00
    database.state.pages = [
      // Hafta sonu yüzünden 48 takvim saatinden sonra ama zamanında kargolandı.
      [row(1, friday, ist("2026-12-08T17:00:00")), row(2, monday, null)],
      [row(5, monday, ist("2026-12-10T08:00:00")), row(6, friday, ist("2026-12-07T09:00:00"))],
      [row(9, monday, null)],
    ];
    const result = await applyLateShipmentPenalties(now, 2);

    expect(result).toEqual({ checked: 5, applied: 3 });
    expect(recordVendorAdjustmentTx.mock.calls.map((call) => call[1].orderItemId)).toEqual([2, 5, 9]);
    expect(recordVendorAdjustmentTx.mock.calls[0]![1]).toMatchObject({ kind: "late_shipment_penalty", amount: "25.00" });

    expect(database.state.queries).toHaveLength(3);
    const keysets = database.state.queries.map((query) => rendered(query, "where").params);
    expect(keysets[0]).toContain(0);
    expect(keysets[1]).toContain(2);
    expect(keysets[2]).toContain(6);
    for (const query of database.state.queries) {
      expect(rendered(query, "orderBy").sql).toBe('"order_items"."id" asc');
      expect(query.find((c) => c.method === "limit")!.args[0]).toBe(2);
    }
  });

  it("filters already penalised and on-time (within 48 calendar hours) items in SQL", async () => {
    database.state.pages = [[]];
    await applyLateShipmentPenalties(now);
    const where = rendered(database.state.queries[0]!, "where").sql;
    expect(where).toContain(`("order_items"."shipped_at" IS NULL OR "order_items"."shipped_at" > "orders"."paid_at" + interval '48 hours')`);
    expect(where).toContain("NOT EXISTS");
    expect(where).toContain(`"order_items"."id" > $`);
    expect(database.state.queries[0]!.find((c) => c.method === "limit")!.args[0]).toBe(200);
  });

  it("uses the PTT acceptance time when the vendor marked shipped late or never", async () => {
    const monday = ist("2026-12-07T10:00:00"); // son tarih Çarşamba 2026-12-09 10:00
    const kabul = (date: string) => [{ sequence: 1, statusId: null, description: "KABUL EDİLDİ", location: "ANKARA", date }];
    database.state.pages = [[
      // PTT Salı kabul etti, satıcı hiç işlemedi: zamanında.
      { ...row(1, monday, null), shipmentProvider: "ptt", providerEvents: kabul("08/12/2026 16:30"), inPttPackage: true },
      // PTT Salı kabul etti, satıcı Perşembe işledi: zamanında.
      { ...row(2, monday, ist("2026-12-10T11:00:00")), shipmentProvider: "ptt", providerEvents: kabul("08/12/2026 16:30"), inPttPackage: true },
      // PTT de geç kabul etti: geç.
      { ...row(3, monday, null), shipmentProvider: "ptt", providerEvents: kabul("10/12/2026 09:00"), inPttPackage: true },
      // PTT dışı, hiç kargolanmadı: geç.
      { ...row(4, monday, null), shipmentProvider: null, providerEvents: [] },
    ]];
    expect(await applyLateShipmentPenalties(now, 10)).toEqual({ checked: 4, applied: 2 });
    expect(recordVendorAdjustmentTx.mock.calls.map((call) => call[1].orderItemId)).toEqual([3, 4]);
    const query = database.state.queries[0]!;
    const join = query.find((c) => c.method === "leftJoin");
    expect(join).toBeDefined();
    expect(dialect.sqlToQuery(join!.args[1] as never).sql).toBe('"shipments"."id" = "order_items"."shipment_id"');
  });

  it("ignores the PTT acceptance time for an item that is not in the PTT package (split order)", async () => {
    const monday = ist("2026-12-07T10:00:00");
    const kabul = [{ sequence: 1, statusId: null, description: "KABUL EDİLDİ", location: "ANKARA", date: "08/12/2026 16:30" }];
    database.state.pages = [[
      // Aynı gönderinin PTT kabulü bu kalemi kapsamıyor; kalem hiç kargolanmadı: geç.
      { ...row(5, monday, null), shipmentProvider: "ptt", providerEvents: kabul, inPttPackage: false },
    ]];
    expect(await applyLateShipmentPenalties(now, 10)).toEqual({ checked: 1, applied: 1 });
  });

  it("stops after an empty page following a full one", async () => {
    const monday = ist("2026-12-07T10:00:00");
    database.state.pages = [[row(1, monday, null), row(2, monday, null)], []];
    expect(await applyLateShipmentPenalties(now, 2)).toEqual({ checked: 2, applied: 2 });
    expect(database.state.queries).toHaveLength(2);
  });

  it("does not count an item whose penalty already exists (unique violation)", async () => {
    const monday = ist("2026-12-07T10:00:00");
    recordVendorAdjustmentTx.mockRejectedValueOnce(Object.assign(new Error("Failed query"), { cause: { code: "23505" } }));
    database.state.pages = [[row(1, monday, null), row(2, monday, null)]];
    expect(await applyLateShipmentPenalties(now, 5)).toEqual({ checked: 2, applied: 1 });
  });
});
