import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// requestPayout'un dönem anahtarı ve benzersizlik ihlali eşlemesi. Gerçek
// rollback davranışı money-rules.integration.test.ts'de doğrulanır.
const database = vi.hoisted(() => {
  const state = {
    insertedValues: [] as Record<string, unknown>[],
    insertError: null as unknown,
    vendorRow: { id: 5, bankIban: "TR330006100519786457841326", bankAccountHolder: "Test Satıcı", bankAccountChangedAt: null as Date | null },
  };
  function chain(result: () => unknown): unknown {
    const proxy: unknown = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (value: unknown) => void, reject: (error: unknown) => void) => {
            try {
              resolve(result());
            } catch (error) {
              reject(error);
            }
          };
        }
        return () => proxy;
      },
    });
    return proxy;
  }
  const tx = {
    select: () => chain(() => [state.vendorRow]),
    update: () => chain(() => [{ id: state.vendorRow.id }]),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        state.insertedValues.push(values);
        return chain(() => {
          if (state.insertError) throw state.insertError;
          return [{ id: 77, ...values }];
        });
      },
    }),
  };
  return { state, db: { transaction: async (callback: (t: typeof tx) => Promise<unknown>) => callback(tx) } };
});

vi.mock("../../db/client", () => ({ db: database.db }));
vi.mock("./vendor-adjustments", () => ({
  settleOpenAdjustmentsTx: vi.fn().mockResolvedValue({ deducted: "0.00", settledIds: [] }),
  linkSettledAdjustmentsToPayoutTx: vi.fn().mockResolvedValue(undefined),
}));

import { BankAccountMismatchError, PayoutPeriodAlreadyRequestedError, requestPayout } from "./vendor-finance.service";

const iban = "TR330006100519786457841326";

beforeEach(() => {
  database.state.insertedValues = [];
  database.state.insertError = null;
});

describe("requestPayout period guard", () => {
  it("stamps a manual payout with the current 15-day period key", async () => {
    await requestPayout(5, 100, iban, "Test Satıcı", undefined, new Date("2026-12-15T20:00:00Z"));
    // 15 Aralık 23:00 İstanbul -> A dönemi; 16 Aralık 00:30 İstanbul -> B dönemi.
    await requestPayout(5, 100, iban, "Test Satıcı", undefined, new Date("2026-12-15T21:30:00Z"));
    expect(database.state.insertedValues.map((v) => v.periodKey)).toEqual(["2026-12-A", "2026-12-B"]);
  });

  it("maps a wrapped uniq_vendor_payout_period violation to a period error", async () => {
    database.state.insertError = Object.assign(new Error("Failed query"), {
      cause: { code: "23505", constraint: "uniq_vendor_payout_period" },
    });
    const result = requestPayout(5, 100, iban, "Test Satıcı", undefined, new Date("2026-12-03T09:00:00Z"));
    await expect(result).rejects.toBeInstanceOf(PayoutPeriodAlreadyRequestedError);
    await expect(result).rejects.toMatchObject({ periodKey: "2026-12-A" });
  });

  it("does not hide other unique violations", async () => {
    database.state.insertError = Object.assign(new Error("Failed query"), {
      cause: { code: "23505", constraint: "some_other_unique" },
    });
    const result = requestPayout(5, 100, iban, "Test Satıcı", undefined, new Date("2026-12-03T09:00:00Z"));
    await expect(result).rejects.not.toBeInstanceOf(PayoutPeriodAlreadyRequestedError);
    await expect(result).rejects.toThrow("Failed query");
  });
});

// 0104 öncesi boşluklu/küçük harfle kaydedilmiş IBAN: formdan gelen normalize
// değerle karşılaştırma eskiden 409 (bank_account_mismatch) veriyordu.
describe("requestPayout with a legacy stored IBAN", () => {
  const original = { ...database.state.vendorRow };
  afterEach(() => {
    database.state.vendorRow = { ...original };
  });

  it("compares normalized values on both sides and stores the normalized IBAN", async () => {
    database.state.vendorRow = { ...original, bankIban: "tr33 0006 1005 1978 6457 8413 26", bankAccountHolder: "Test Satıcı " };
    await requestPayout(5, 100, iban, "Test Satıcı", undefined, new Date("2026-12-03T09:00:00Z"));
    expect(database.state.insertedValues[0]).toMatchObject({ iban, accountHolder: "Test Satıcı" });
  });

  it("still refuses a different account", async () => {
    database.state.vendorRow = { ...original, bankIban: "tr33 0006 1005 1978 6457 8413 26" };
    await expect(requestPayout(5, 100, "TR280001009999901234567890", "Test Satıcı", undefined, new Date("2026-12-03T09:00:00Z")))
      .rejects.toBeInstanceOf(BankAccountMismatchError);
    expect(database.state.insertedValues).toHaveLength(0);
  });
});
