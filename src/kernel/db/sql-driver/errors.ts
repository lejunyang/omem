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
    // Server detail/message may contain values, usernames or credentials. Only structured identifiers survive,
    // and they are named in the text the way SQLite names them ("no such table: t").
    const said = [fields.sqlState && `SQLSTATE ${fields.sqlState}`, fields.sqlState === "53300" && "数据库的连接数满了", fields.table && `表 ${fields.table}`, fields.column && `列 ${fields.column}`, fields.constraint && `约束 ${fields.constraint}`].filter(Boolean);
    super(`PostgreSQL ${category}${said.length ? `（${said.join("，")}）` : ""}`);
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
  let category = e.category ?? transportCategory ?? (sqlState ? categories[sqlState] ?? (sqlState.startsWith("08") ? "disconnected" : "sql") : /timed-out|timeout/i.test(e.message ?? "") ? "timeout" : "disconnected");
  if (committing && (category === "disconnected" || category === "timeout" && !sqlState)) category = "unknown-result";
  const missing = e.table || e.column ? {} : missingObject(sqlState, e.message);
  return new SqlDriverError(category, { sqlState, constraint: e.constraint, table: e.table ?? missing.table, column: e.column ?? missing.column });
}
/**
 * PostgreSQL leaves the table and column fields empty when the object itself does not exist (42P01, 42703) and
 * names it only in the message. The name is read from the server's English message by its fixed shape; the rest
 * of the message is dropped, and a server set to another language simply gives no name.
 */
function missingObject(sqlState: string | undefined, message = ""): { table?: string; column?: string } {
  if (sqlState === "42P01") { const m = /^relation "([^"]+)" does not exist$/.exec(message); return m ? { table: m[1] } : {}; }
  if (sqlState === "42703") { const m = /^column "([^"]+)"(?: of relation "([^"]+)")? does not exist$/.exec(message); return m ? { column: m[1], table: m[2] } : {}; }
  return {};
}
