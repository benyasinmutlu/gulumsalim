import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./accounting-outbox.repository", () => ({
  claimDueAccountingEvents: vi.fn(),
  markAccountingEventDone: vi.fn(),
  markAccountingEventFailure: vi.fn(),
  markAccountingEventSettled: vi.fn(),
  peekPendingAccountingEvents: vi.fn(),
}));

import { env } from "../../config/env";
import { ACCOUNTING_LEASE_MS, drainAccountingOutboxOnce } from "./accounting-drainer";
import { AccountingError, getAccountingProvider, resolveAccountingProvider, type AccountingProvider } from "./accounting.provider";
import {
  claimDueAccountingEvents,
  markAccountingEventDone,
  markAccountingEventFailure,
  markAccountingEventSettled,
  peekPendingAccountingEvents,
} from "./accounting-outbox.repository";
import { ACCOUNTING_MAX_ATTEMPTS, accountingDrainerMode, decideAccountingFailure, mustReconcileBeforeSend } from "./accounting-sync.service";

const now = new Date("2026-11-27T10:00:00.000Z");
const log = { info: vi.fn(), warn: vi.fn() };

function fakeProvider(syncEvent: AccountingProvider["syncEvent"]): AccountingProvider {
  return { name: "fake", testConnection: async () => ({ ok: true }), syncEvent: vi.fn(syncEvent) };
}

const claimed = {
  id: 1,
  eventType: "order.paid" as const,
  aggregateType: "order" as const,
  aggregateId: 42,
  orderId: 42,
  vendorId: null,
  idempotencyKey: "order.paid:42",
  payload: {},
  attempts: 0,
  createdAt: now,
  claimToken: "token-1",
  previousStatus: "pending" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("accounting env defaults", () => {
  it("boots with the worker disabled and dry-run on when nothing is configured", () => {
    expect(env.ACCOUNTING_ENABLED).toBe(false);
    expect(env.ACCOUNTING_DRY_RUN).toBe(true);
    expect(env.ACCOUNTING_PROVIDER).toBeUndefined();
  });

  it("parses explicit flags as booleans (\"false\" is not truthy)", async () => {
    const saved = { ...process.env };
    try {
      vi.resetModules();
      process.env.ACCOUNTING_ENABLED = "true";
      process.env.ACCOUNTING_DRY_RUN = "false";
      process.env.ACCOUNTING_PROVIDER = " Parasut ";
      const { env: parsed } = await import("../../config/env");
      expect(parsed.ACCOUNTING_ENABLED).toBe(true);
      expect(parsed.ACCOUNTING_DRY_RUN).toBe(false);
      expect(parsed.ACCOUNTING_PROVIDER).toBe("parasut");
    } finally {
      process.env = saved;
      vi.resetModules();
    }
  });
});

describe("provider resolution and drainer mode", () => {
  it("resolves no provider today, whatever ACCOUNTING_PROVIDER says", () => {
    expect(resolveAccountingProvider({ ...env, ACCOUNTING_PROVIDER: undefined })).toBeNull();
    expect(resolveAccountingProvider({ ...env, ACCOUNTING_PROVIDER: "none" })).toBeNull();
    expect(resolveAccountingProvider({ ...env, ACCOUNTING_PROVIDER: "parasut" })).toBeNull();
    expect(resolveAccountingProvider({ ...env, ACCOUNTING_PROVIDER: "constructor" })).toBeNull();
    expect(() => getAccountingProvider({ ...env, ACCOUNTING_PROVIDER: "parasut" })).toThrow();
  });

  it("resolves a registered adapter by name", () => {
    const provider = fakeProvider(async () => ({ status: "done" }));
    expect(resolveAccountingProvider({ ...env, ACCOUNTING_PROVIDER: "fake" }, { fake: () => provider })).toBe(provider);
  });

  it("runs only when enabled AND a provider exists; dry-run unless explicitly turned off", () => {
    const provider = fakeProvider(async () => ({ status: "done" }));
    expect(accountingDrainerMode({ enabled: false, dryRun: false }, provider)).toBe("off");
    expect(accountingDrainerMode({ enabled: true, dryRun: false }, null)).toBe("off");
    expect(accountingDrainerMode({ enabled: true, dryRun: true }, provider)).toBe("dry_run");
    expect(accountingDrainerMode({ enabled: true, dryRun: false }, provider)).toBe("live");
  });
});

describe("decideAccountingFailure", () => {
  it("retries a retryable provider rejection with backoff", () => {
    const decision = decideAccountingFailure(new AccountingError("rate limited", "X_429", false, true), 0, now);
    expect(decision.status).toBe("pending");
    expect(decision.error).toBe("X_429: rate limited");
    expect(decision.status !== "failed" && decision.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it("never blindly re-sends an unknown outcome or an unexpected error", () => {
    expect(decideAccountingFailure(new AccountingError("timeout", "X_TIMEOUT", true, true), 0, now).status).toBe("unknown_outcome");
    expect(decideAccountingFailure(new Error("adapter bug"), 0, now)).toMatchObject({ status: "unknown_outcome", error: "ACCOUNTING_UNEXPECTED: adapter bug" });
  });

  it("fails permanently on a final rejection or after the attempt budget", () => {
    expect(decideAccountingFailure(new AccountingError("invalid tax id", "X_VALIDATION"), 0, now).status).toBe("failed");
    expect(decideAccountingFailure(new AccountingError("timeout", "X_TIMEOUT", true), ACCOUNTING_MAX_ATTEMPTS - 1, now).status).toBe("failed");
  });

  it("asks the adapter to reconcile after an unknown outcome or an expired lease", () => {
    expect(mustReconcileBeforeSend("pending")).toBe(false);
    expect(mustReconcileBeforeSend("unknown_outcome")).toBe(true);
    expect(mustReconcileBeforeSend("processing")).toBe(true);
  });
});

describe("drainAccountingOutboxOnce", () => {
  it("dry-run never claims or changes event status", async () => {
    vi.mocked(peekPendingAccountingEvents).mockResolvedValue([claimed]);
    const provider = fakeProvider(async () => ({ status: "done" }));
    const result = await drainAccountingOutboxOnce(provider, "dry_run", log, 10);
    expect(result).toEqual({ handled: 1, failed: 0 });
    expect(provider.syncEvent).toHaveBeenCalledWith(claimed, { dryRun: true, mustReconcile: false });
    expect(claimDueAccountingEvents).not.toHaveBeenCalled();
    expect(markAccountingEventDone).not.toHaveBeenCalled();
    expect(markAccountingEventFailure).not.toHaveBeenCalled();
  });

  it("live mode commits done with refs under the claim token", async () => {
    vi.mocked(claimDueAccountingEvents).mockResolvedValueOnce([claimed]).mockResolvedValue([]);
    vi.mocked(markAccountingEventDone).mockResolvedValue(true);
    const refs = [{ entityType: "order", entityId: 42, documentKind: "sales_invoice", externalId: "INV-1" }];
    const provider = fakeProvider(async () => ({ status: "done", refs }));
    await drainAccountingOutboxOnce(provider, "live", log, 10);
    expect(provider.syncEvent).toHaveBeenCalledWith(claimed, { dryRun: false, mustReconcile: false });
    expect(markAccountingEventDone).toHaveBeenCalledWith(1, "token-1", "fake", refs);
    // Olaylar tek tek ve uzun lease ile claim edilir.
    expect(claimDueAccountingEvents).toHaveBeenNthCalledWith(1, 1, ACCOUNTING_LEASE_MS);
  });

  it("live mode passes mustReconcile for a re-claimed unknown outcome and records failures", async () => {
    vi.mocked(claimDueAccountingEvents).mockResolvedValueOnce([{ ...claimed, previousStatus: "unknown_outcome" }]).mockResolvedValue([]);
    const provider = fakeProvider(async () => {
      throw new AccountingError("timeout", "X_TIMEOUT", true, true);
    });
    const result = await drainAccountingOutboxOnce(provider, "live", log, 10);
    expect(result.failed).toBe(1);
    expect(vi.mocked(provider.syncEvent).mock.calls[0]![1]).toEqual({ dryRun: false, mustReconcile: true });
    expect(vi.mocked(markAccountingEventFailure).mock.calls[0]![2]).toMatchObject({ status: "unknown_outcome" });
  });

  it("routes a provider success whose refs cannot be stored to human review instead of re-sending", async () => {
    vi.mocked(claimDueAccountingEvents).mockResolvedValueOnce([claimed]).mockResolvedValue([]);
    vi.mocked(markAccountingEventDone).mockRejectedValue(new Error("duplicate external id"));
    const provider = fakeProvider(async () => ({ status: "done", refs: [] }));
    await drainAccountingOutboxOnce(provider, "live", log, 10);
    expect(markAccountingEventSettled).toHaveBeenCalledWith(1, "token-1", "needs_review", expect.stringContaining("duplicate external id"));
    expect(markAccountingEventFailure).not.toHaveBeenCalled();
  });
});
