import { describe, expect, it } from "vitest";
import { isForeignKeyViolation, isUniqueViolation, uniqueViolationConstraint } from "./pg-errors";

// drizzle'ın DrizzleQueryError sarmalayıcısını taklit eder (bkz. pg-errors.ts).
function wrapped(cause: object) {
  const error = new Error("Failed query: insert ...") as Error & { cause?: unknown };
  error.cause = cause;
  return error;
}

describe("pg-errors (bkz. mağaza denetimi VB-12)", () => {
  it("detects a unique violation both bare and wrapped by drizzle", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation(wrapped({ code: "23505", constraint: "vendors_email_unique" }))).toBe(true);
  });

  it("matches a specific constraint name when asked", () => {
    const err = wrapped({ code: "23505", constraint: "vendors_store_slug_unique" });
    expect(isUniqueViolation(err, "vendors_store_slug_unique")).toBe(true);
    expect(isUniqueViolation(err, "vendors_email_unique")).toBe(false);
    expect(uniqueViolationConstraint(err)).toBe("vendors_store_slug_unique");
  });

  it("detects foreign key violations and ignores unrelated errors", () => {
    expect(isForeignKeyViolation(wrapped({ code: "23503" }))).toBe(true);
    expect(isForeignKeyViolation(wrapped({ code: "23505" }))).toBe(false);
    expect(isUniqueViolation(new Error("boom"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(uniqueViolationConstraint(new Error("boom"))).toBeNull();
  });
});
