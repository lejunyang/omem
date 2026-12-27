export type ErrorCategory = "deadlock" | "unique" | "not-null" | "check" | "foreign-key" | "failed-transaction" | "timeout" | "disconnected" | "unknown-result" | "range" | "type" | "sql";
const categories: Record<string, ErrorCategory> = { "23505": "unique", "23502": "not-null", "23514": "check", "23503": "foreign-key", "25P02": "failed-transaction", "22003": "range", "57014": "timeout", "55P03": "timeout", "57P01": "disconnected", "57P02": "disconnected", "57P03": "disconnected" };
const mysqlCategories: Partial<Record<number, ErrorCategory>> = {
  1062: "unique", 1048: "not-null", 1364: "not-null", 3819: "check", 1451: "foreign-key", 1452: "foreign-key",
  1213: "deadlock", 1205: "timeout", 3024: "timeout", 1264: "range", 1690: "range", 1317: "disconnected",
};
const sqliteCodes: Partial<Record<ErrorCategory, number>> = { unique: 2067, "not-null": 1299, check: 275, "foreign-key": 787 };
const transportCodes: Record<string, ErrorCategory> = { EPIPE: "disconnected", ETIMEDOUT: "timeout" };
export class SqlDriverError extends Error {
  category: ErrorCategory;
  sqlState?: string;
  constraint?: string;
  table?: string;
  column?: string;
  errno?: number;
  errcode?: number;
  code = "ERR_SQL_DRIVER";
  constructor(category: ErrorCategory, fields: { errno?: number; sqlState?: string; constraint?: string; table?: string; column?: string } = {}, backend = "PostgreSQL") {
    // Server detail/message may contain values, usernames or credentials. Only structured identifiers survive,
    // and they are named in the text the way SQLite names them ("no such table: t").
    const said = [fields.sqlState && `SQLSTATE ${fields.sqlState}`, (fields.sqlState === "53300" || fields.errno === 1040 || fields.errno === 1203) && "数据库的连接数满了", fields.table && `表 ${fields.table}`, fields.column && `列 ${fields.column}`, fields.constraint && `约束 ${fields.constraint}`].filter(Boolean);
    super(`${backend} ${category}${fields.errno ? " " + fields.errno : ""}${said.length ? `（${said.join("，")}）` : ""}`);
    this.name = "SqlDriverError";
    this.category = category;
    Object.assign(this, fields);
    this.errcode = sqliteCodes[category];
  }
}
export function driverError(error: unknown, committing = false, mysql = false): SqlDriverError {
  if (error instanceof SqlDriverError && !(committing && (error.category === "disconnected" || error.category === "timeout" && !error.sqlState))) return error;
  const e = error as { errno?: number; fatal?: boolean; code?: string; sqlState?: string; constraint?: string; table?: string; column?: string; message?: string; category?: ErrorCategory };
  if (mysql) {
    const code = e.errno;
    const category = e.category ?? transportCodes[e.code ?? ""] ?? mysqlCategories[code ?? 0] ?? (e.fatal || e.code === "PROTOCOL_CONNECTION_LOST" ? "disconnected"
      : e.sqlState ? "sql" : "disconnected");
    const unknown = committing && (category === "disconnected" || category === "timeout" && !e.sqlState);
    const column = code === 1054 ? /^Unknown column '([\w.]+)' in '[\w ]+'$/.exec(e.message ?? "")?.[1] : undefined;
    const table = code === 1146 ? /^Table '[^']*\.(\w+)' doesn't exist$/.exec(e.message ?? "")?.[1] : undefined;
    const failure = new SqlDriverError(unknown ? "unknown-result" : category, { sqlState: e.sqlState, errno: code, column, table }, "MySQL");
    if (e.code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED") failure.message += "，账号验证需要 TLS，请配置 database.mysql.ssl";
    return failure;
  }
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
