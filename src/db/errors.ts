/** PostgreSQL error fields we act on. Drizzle wraps driver errors, so the cause chain is searched. */
export interface PgErrorInfo {
  readonly code: string;
  readonly constraint: string | undefined;
  readonly detail: string | undefined;
}

export const PG_ERROR = {
  UNIQUE_VIOLATION: "23505",
  FOREIGN_KEY_VIOLATION: "23503",
  CHECK_VIOLATION: "23514",
  NOT_NULL_VIOLATION: "23502",
  SERIALIZATION_FAILURE: "40001",
  DEADLOCK_DETECTED: "40P01",
  /** Text the database cannot store, e.g. a NUL character. */
  INVALID_TEXT: "22021",
  UNTRANSLATABLE_CHARACTER: "22P05",
  /** Raised by reject_ledger_mutation() (migrations/0001). */
  APPEND_ONLY: "SS001",
  /** Raised by reject_posted_delete() (migrations/0001). */
  POSTED_DELETE: "SS002",
  /** Raised by reject_immutable_update() and the final-state guards (migrations/0016). */
  IMMUTABLE_UPDATE: "SS003",
  /** A journal entry whose debits and credits differ (deferred check at commit). */
  JOURNAL_UNBALANCED: "SS004",
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function pgError(error: unknown): PgErrorInfo | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && isRecord(current); depth += 1) {
    const { code } = current;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return {
        code,
        constraint: typeof current.constraint === "string" ? current.constraint : undefined,
        detail: typeof current.detail === "string" ? current.detail : undefined,
      };
    }
    current = current.cause;
  }
  return undefined;
}

export function isPgError(error: unknown, code: string, constraint?: string): boolean {
  const info = pgError(error);
  return (
    info !== undefined &&
    info.code === code &&
    (constraint === undefined || info.constraint === constraint)
  );
}
