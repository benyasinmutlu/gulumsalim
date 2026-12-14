import { describe, expect, it } from "vitest";
import { AI_JOB_MAX_RETRYABLE_FAILURES, AI_JOB_TIMEOUT_MS, canTransition, decideAfterError, decideAfterStatus, isInFlight } from "./job-state";

const submittedAt = new Date("2026-11-30T10:00:00Z");
const at = (ms: number) => new Date(submittedAt.getTime() + ms);

describe("job transitions", () => {
  it("only moves forward and terminal states are final", () => {
    expect(canTransition("pending", "submitted")).toBe(true);
    expect(canTransition("submitted", "running")).toBe(true);
    expect(canTransition("running", "succeeded")).toBe(true);
    expect(canTransition("running", "submitted")).toBe(false);
    expect(canTransition("succeeded", "failed")).toBe(false);
    expect(canTransition("failed", "succeeded")).toBe(false);
    expect(isInFlight("running")).toBe(true);
    expect(isInFlight("succeeded")).toBe(false);
  });
});

describe("decideAfterStatus", () => {
  it("finalizes on COMPLETED", () => {
    expect(decideAfterStatus({ falStatus: "COMPLETED", submittedAt, now: at(5_000) })).toEqual({ action: "finalize" });
  });

  it("waits 10 s early, 30 s later, and maps IN_PROGRESS to running", () => {
    expect(decideAfterStatus({ falStatus: "IN_QUEUE", submittedAt, now: at(30_000) })).toEqual({ action: "wait", status: "submitted", nextPollAt: at(40_000) });
    expect(decideAfterStatus({ falStatus: "IN_PROGRESS", submittedAt, now: at(300_000) })).toEqual({ action: "wait", status: "running", nextPollAt: at(330_000) });
  });

  it("fails (free) after the timeout", () => {
    expect(decideAfterStatus({ falStatus: "IN_QUEUE", submittedAt, now: at(AI_JOB_TIMEOUT_MS + 1) }).action).toBe("fail");
  });
});

describe("decideAfterError", () => {
  it("fails immediately on permanent errors", () => {
    expect(decideAfterError({ retryable: false, submittedAt, now: at(1_000), pollAttempts: 0, message: "422" })).toEqual({ action: "fail", reason: "422" });
  });

  it("retries transient errors with backoff until the limit", () => {
    const first = decideAfterError({ retryable: true, submittedAt, now: at(1_000), pollAttempts: 0, message: "503" });
    expect(first).toEqual({ action: "retry", nextPollAt: at(1_000 + 15_000) });
    expect(decideAfterError({ retryable: true, submittedAt, now: at(1_000), pollAttempts: AI_JOB_MAX_RETRYABLE_FAILURES - 1, message: "503" }).action).toBe("fail");
    expect(decideAfterError({ retryable: true, submittedAt, now: at(AI_JOB_TIMEOUT_MS + 1), pollAttempts: 0, message: "503" }).action).toBe("fail");
  });
});
