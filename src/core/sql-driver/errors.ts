export type ErrorCategory = "unique" | "not-null" | "check" | "foreign-key" | "failed-transaction" | "timeout" | "disconnected" | "unknown-result" | "range" | "type" | "sql";
const categories: Record<string, ErrorCategory> = { "23505": "unique", "23502": "not-null", "23514": "check", "23503": "foreign-key", "25P02": "failed-transaction", "22003": "range", "57014": "timeout", "55P03": "timeout", "57P01": "disconnected", "57P02": "disconnected", "57P03": "disconnected" };
const sqliteCodes: Partial<Record<ErrorCategory, number>> = { unique: 2067, "not-null": 1299, check: 275, "foreign-key": 787 };
const transportCodes: Record<string, ErrorCategory> = { EPIPE: "disconnected", ETIMEDOUT: "timeout" };
export class SqlDriverError extends Error {
  category: ErrorCategory;
  sqlState?: string;
  constraint?: string;
  table?: string;
  column?: string;
  errcode?: number;
  code = "ERR_SQL_DRIVER";
  constructor(category: ErrorCategory, fields: { sqlState?: string; constraint?: string; table?: string; column?: string } = {}) {
    // Server detail/message may contain values, usernames or credentials. Only structured identifiers survive.
    super(`PostgreSQL ${category}${fields.sqlState ? `（SQLSTATE ${fields.sqlState}）` : ""}`);
    this.name = "SqlDriverError";
    this.category = category;
    Object.assign(this, fields);
    this.errcode = sqliteCodes[category];
  }
}
export function driverError(error: unknown, committing = false): SqlDriverError {
  if (error instanceof SqlDriverError && !(committing && (error.category === "disconnected" || error.category === "timeout" && !error.sqlState))) return error;
  const e = error as { code?: string; sqlState?: string; constraint?: string; table?: string; column?: string; message?: string; category?: ErrorCategory };
  const transportCategory = e.sqlState ? undefined : transportCodes[e.code ?? ""];
  const sqlState = e.sqlState ?? (!transportCategory && /^[0-9A-Z]{5}$/.test(e.code ?? "") ? e.code : undefined);
  let category = e.category ?? transportCategory ?? (sqlState ? categories[sqlState] ?? (sqlState.startsWith("08") ? "disconnected" : "sql") : /timed-out|timeout|Atomics.wait/i.test(e.message ?? "") ? "timeout" : "disconnected");
  if (committing && (category === "disconnected" || category === "timeout" && !sqlState)) category = "unknown-result";
  return new SqlDriverError(category, { sqlState, constraint: e.constraint, table: e.table, column: e.column });
}
