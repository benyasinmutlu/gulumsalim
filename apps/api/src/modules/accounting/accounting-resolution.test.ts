import { describe, expect, it } from "vitest";
import { accountingResolutionPatch, RESOLVABLE_STATUSES } from "./accounting-outbox.repository";

describe("admin muhasebe olayı çözümü", () => {
  const now = new Date("2026-12-15T10:00:00Z");

  it("retry puts the event back in the queue with a fresh attempt budget and releases any claim", () => {
    expect(accountingResolutionPatch("retry", 7, "Mikro'da GS.KOMISYON kartı açıldı", now)).toMatchObject({
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      lastError: null,
      processedAt: null,
      claimToken: null,
      leaseExpiresAt: null,
      reviewedBy: 7,
      reviewNote: "Mikro'da GS.KOMISYON kartı açıldı",
    });
  });

  it("skip closes the event as handled by hand and keeps the note", () => {
    const patch = accountingResolutionPatch("skip", 7, "İade faturası Mikro'da SYE-43 ile kesildi", now);
    expect(patch).toMatchObject({ status: "skipped", processedAt: now, claimToken: null, reviewedAt: now });
    expect(patch.lastError).toBe("ADMIN_ELLE_HALLEDILDI: İade faturası Mikro'da SYE-43 ile kesildi");
  });

  it("only unblocks the statuses that hold an order's queue", () => {
    expect([...RESOLVABLE_STATUSES]).toEqual(["needs_review", "failed", "unknown_outcome"]);
  });
});
