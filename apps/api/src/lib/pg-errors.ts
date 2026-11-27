// drizzle-orm (0.44+) sürücü hatasını DrizzleQueryError içine sarar; asıl
// node-postgres hatası (code/constraint alanlarıyla) `cause` içindedir. Bu
// yüzden `(err as { code }).code === "23505"` kontrolü sarılı hatada hiç
// eşleşmez. Birkaç katman cause zincirini tarar (bkz. orders/order-concurrency.ts
// isRetryableTransactionError aynı desen).
// bkz. mağaza denetimi VB-12.
interface PgErrorLike {
  code?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

function findPgError(error: unknown, code: string): PgErrorLike | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as PgErrorLike;
    if (candidate.code === code) return candidate;
    current = candidate.cause;
  }
  return null;
}

// 23505 unique_violation. `constraint` verilirse yalnızca o kısıt/index adı eşleşir.
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const pgError = findPgError(error, "23505");
  if (!pgError) return false;
  return constraint === undefined || pgError.constraint === constraint;
}

// 23503 foreign_key_violation.
export function isForeignKeyViolation(error: unknown): boolean {
  return findPgError(error, "23503") !== null;
}

export function uniqueViolationConstraint(error: unknown): string | null {
  const pgError = findPgError(error, "23505");
  return pgError && typeof pgError.constraint === "string" ? pgError.constraint : null;
}
