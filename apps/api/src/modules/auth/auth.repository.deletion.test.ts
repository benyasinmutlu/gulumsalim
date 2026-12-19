import { beforeEach, describe, expect, it, vi } from "vitest";

// Zincirlenebilir sahte sorgu: her metot kendini döner, await edilince `rows` verir.
function chain(rows: unknown[]): unknown {
  const proxy: unknown = new Proxy({}, {
    get(_target, prop) {
      if (prop === "then") return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
      return () => proxy;
    },
  });
  return proxy;
}

const database = vi.hoisted(() => {
  const state = { hasFootprint: true, photoRows: [] as { productId: number }[], selectCalls: 0 };
  const updates: { table: unknown; values: Record<string, unknown> }[] = [];
  return { state, updates, tx: null as unknown };
});

vi.mock("../../db/client", () => ({
  db: {
    transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(database.tx)),
  },
}));
vi.mock("../orders/reward-coupon", () => ({ deactivateCustomerCouponsTx: vi.fn(async () => undefined) }));

import { productReviews } from "../../db/schema/index";
import { deleteCustomerAccountData } from "./auth.repository";

beforeEach(() => {
  database.state.selectCalls = 0;
  database.updates.length = 0;
  database.tx = {
    execute: vi.fn(async () => ({rowCount:0})),
    select: vi.fn(() => {
      database.state.selectCalls += 1;
      // İlk select müşteri kilidi, sonrakiler kalıcı iz kontrolleri.
      if (database.state.selectCalls === 1) return chain([{ id: 7, avatarUrl: null }]);
      return chain(database.state.hasFootprint ? [{ id: 1 }] : []);
    }),
    update: vi.fn((table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        database.updates.push({ table, values });
        return chain(table === productReviews ? database.state.photoRows : []);
      },
    })),
    delete: vi.fn(() => chain([{ id: 7 }])),
  };
});

// KVKK: hesap silinince yorum fotoğrafları da silinmeli.
describe("deleteCustomerAccountData review photos", () => {
  it("clears the customer's review photos and reports affected products once", async () => {
    database.state.hasFootprint = true;
    database.state.photoRows = [{ productId: 5 }, { productId: 5 }, { productId: 9 }];
    const result = await deleteCustomerAccountData(7);
    expect(result).toEqual({ status: "anonymized", avatarUrl: null, reviewPhotoProductIds: [5, 9] });
    expect(database.updates).toContainEqual({ table: productReviews, values: { photoWebp: null } });
  });

  it("reports no products when the customer had no review photos", async () => {
    database.state.hasFootprint = false;
    database.state.photoRows = [];
    const result = await deleteCustomerAccountData(7);
    expect(result).toEqual({ status: "deleted", avatarUrl: null, reviewPhotoProductIds: [] });
  });
});
