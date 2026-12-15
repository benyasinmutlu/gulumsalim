import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => {
  const state = { addressCount: 0, billingTitles: [] as string[] };
  const insertValues = vi.fn(() => ({
    returning: vi.fn(async () => [{ id: 1 }]),
    onConflictDoUpdate: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 1 }]) })),
  }));
  const insert = vi.fn(() => ({ values: insertValues }));
  const update = vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => undefined) })) }));
  const select = vi.fn((fields: Record<string, unknown>) => ({
    from: vi.fn(() => ({
      where: vi.fn(() => {
        // Müşteri kilidi (.for("update")), adres sayımı (total) ya da fatura başlıkları.
        const rows = "total" in fields
          ? [{ total: state.addressCount }]
          : "title" in fields
            ? state.billingTitles.map((title) => ({ title }))
            : [{ id: 7 }];
        return Object.assign(Promise.resolve(rows), { for: vi.fn(async () => rows) });
      }),
    })),
  }));
  const tx = { select, insert, update };
  return {
    state,
    insert,
    db: { transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)) },
  };
});

vi.mock("../../db/client", () => ({ db: database.db }));

import {
  createAddress,
  CustomerRecordLimitError,
  MAX_ADDRESSES_PER_CUSTOMER,
  MAX_BILLING_PROFILES_PER_CUSTOMER,
  upsertBillingProfile,
} from "./customer-addresses.repository";

const address = { fullName: "Ayşe Yılmaz", phone: "05321234567", city: "İstanbul", district: "Kadıköy", addressLine: "Moda Cad. 1" };
const billing = (title: string) => ({ title, details: {}, isDefault: false });

beforeEach(() => {
  vi.clearAllMocks();
  database.state.addressCount = 0;
  database.state.billingTitles = [];
});

describe("customer address cap", () => {
  it("creates an address below the cap", async () => {
    database.state.addressCount = MAX_ADDRESSES_PER_CUSTOMER - 1;
    await expect(createAddress(7, address)).resolves.toEqual({ id: 1 });
    expect(database.insert).toHaveBeenCalled();
  });

  it("refuses a new address at the cap", async () => {
    database.state.addressCount = MAX_ADDRESSES_PER_CUSTOMER;
    await expect(createAddress(7, address)).rejects.toBeInstanceOf(CustomerRecordLimitError);
    expect(database.insert).not.toHaveBeenCalled();
  });
});

describe("billing profile cap", () => {
  const full = () => Array.from({ length: MAX_BILLING_PROFILES_PER_CUSTOMER }, (_, index) => `Profil ${index + 1}`);

  it("refuses a new title at the cap", async () => {
    database.state.billingTitles = full();
    await expect(upsertBillingProfile(7, billing("Yeni şirket"))).rejects.toBeInstanceOf(CustomerRecordLimitError);
    expect(database.insert).not.toHaveBeenCalled();
  });

  it("still updates an existing title at the cap", async () => {
    database.state.billingTitles = full();
    await expect(upsertBillingProfile(7, billing("Profil 3"))).resolves.toEqual({ id: 1 });
    expect(database.insert).toHaveBeenCalled();
  });

  it("creates a new title below the cap", async () => {
    database.state.billingTitles = full().slice(1);
    await expect(upsertBillingProfile(7, billing("Yeni şirket"))).resolves.toEqual({ id: 1 });
  });
});
