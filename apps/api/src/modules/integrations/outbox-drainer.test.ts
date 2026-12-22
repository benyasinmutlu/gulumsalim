import { beforeEach, describe, expect, it, vi } from "vitest";

// bkz. satıcı paneli denetimi C1: varyant seçilmeden yapılmış (stok kaynağı
// belirsiz) eşlemeye kuyruktaki eski 0-stok olayı itilmez.

const mocks = vi.hoisted(() => ({
  claimDueOutbox: vi.fn(),
  markOutboxDone: vi.fn(async () => true),
  markOutboxFailed: vi.fn(async () => true),
  markOutboxRetry: vi.fn(async () => true),
  updateListingSyncError: vi.fn(async () => undefined),
  updateListingSynced: vi.fn(async () => undefined),
  pushStock: vi.fn(async () => ({ ok: true })),
  getVendorCredentials: vi.fn(async () => ({ supplierId: "1" })),
}));

vi.mock("./inventory-sync.repository", () => ({
  claimDueOutbox: mocks.claimDueOutbox,
  markOutboxDone: mocks.markOutboxDone,
  markOutboxFailed: mocks.markOutboxFailed,
  markOutboxRetry: mocks.markOutboxRetry,
  updateListingSyncError: mocks.updateListingSyncError,
  updateListingSynced: mocks.updateListingSynced,
}));
vi.mock("./credentials.repository", () => ({ getVendorCredentials: mocks.getVendorCredentials }));
vi.mock("./channel-client", () => ({ getChannelClient: vi.fn(() => ({ pushStock: mocks.pushStock })) }));

import { drainOnce } from "./outbox-drainer";

const row = (overrides: Record<string, unknown>) => ({
  id: 1, listingId: 10, targetStock: 0, attempts: 0, claimToken: "tok", channel: "trendyol",
  externalBarcode: "TY-1", externalProductId: null, enabled: true, stockSourceValid: true, vendorId: 7, ...overrides,
});

beforeEach(() => vi.clearAllMocks());

describe("outbox drainer", () => {
  it("never pushes stock to a mapping whose stock source is ambiguous", async () => {
    mocks.claimDueOutbox.mockResolvedValue([row({ stockSourceValid: false })]);
    await drainOnce();
    expect(mocks.pushStock).not.toHaveBeenCalled();
    expect(mocks.markOutboxFailed).toHaveBeenCalledWith(1, "tok", expect.stringContaining("varyant"));
    expect(mocks.updateListingSyncError).toHaveBeenCalledWith(10, expect.stringContaining("varyant"));
  });

  it("still pushes valid mappings", async () => {
    mocks.claimDueOutbox.mockResolvedValue([row({ id: 2, targetStock: 4 })]);
    await drainOnce();
    expect(mocks.pushStock).toHaveBeenCalledWith([{ externalBarcode: "TY-1", externalId: undefined, stock: 4 }]);
    expect(mocks.markOutboxDone).toHaveBeenCalledWith(2, "tok");
  });
});
