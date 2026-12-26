import { z } from "zod";
import { lstatSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

type External = "postgres" | "mysql";
function common(backend: External) {
  return {
    connectionString: z.string().refine(value => {
      try {
        const url = new URL(value);
        const protocols = backend === "mysql" ? ["mysql:"] : ["postgres:", "postgresql:"];
        return protocols.includes(url.protocol) && !url.password && !url.searchParams.has("password");
      } catch { return false; }
    }, `连接串不能带密码；密码用环境变量或 secrets/${backend}.json`).optional(),
    host: z.string().optional(), port: z.number().int().min(1).max(65535).optional(),
    database: z.string().optional(), user: z.string().optional(),
    ssl: z.union([z.boolean(), z.object({ ca: z.string().optional(), cert: z.string().optional(), key: z.string().optional(), rejectUnauthorized: z.literal(true).default(true) }).strict()]).optional(),
    connectionTimeoutMillis: z.number().int().positive().default(5000),
    deadlineMillis: z.number().int().positive().default(30000),
    passwordEnv: z.string().default(`OMEM_${backend.toUpperCase()}_PASSWORD`),
  };
}

export const databaseSchema = z.object({
  backend: z.enum(["sqlite", "postgres", "mysql"]).default("sqlite"),
  mysql: z.object(common("mysql")).strict().optional(),
  postgres: z.object({
    textRanking: z.enum(["auto", "ts_rank", "bm25", "pg_textsearch"]).default("auto"),
    ...common("postgres"),
    statement_timeout: z.number().int().nonnegative().optional(),
    lock_timeout: z.number().int().nonnegative().optional(),
    enableChannelBinding: z.boolean().optional(),
  }).strict().optional(),
}).strict().default({ backend: "sqlite" });
export type DatabaseConfig = z.infer<typeof databaseSchema>;
export type PostgresOptions = Omit<NonNullable<DatabaseConfig["postgres"]>, "deadlineMillis" | "passwordEnv" | "connectionTimeoutMillis" | "textRanking"> & { password?: string; connectionTimeoutMillis?: number; options?: string };
export type MysqlOptions = Omit<NonNullable<DatabaseConfig["mysql"]>, "connectionString" | "deadlineMillis" | "passwordEnv" | "connectionTimeoutMillis"> & { password?: string; connectTimeout?: number; readOnly?: boolean; readDeadline?: () => number | undefined };

export function databaseSelection(config: DatabaseConfig, env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const backend = env.OMEM_DATABASE_BACKEND;
  if (!backend) return config;
  if (backend !== "sqlite" && backend !== "postgres" && backend !== "mysql") throw new Error("OMEM_DATABASE_BACKEND 应为 mysql、sqlite 或 postgres");
  return { ...config, backend };
}

function secret(home: string, backend: External, password: string | undefined) {
  if (password !== undefined) return password;
  const path = `secrets/${backend}.json`, file = join(home, path);
  const name = backend === "mysql" ? "MySQL" : "PostgreSQL";
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`${name} 密钥文件必须是普通文件，不能是目录或符号链接（${path}）`);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    throw new Error(`${name} 密钥文件权限过宽；请执行 chmod 600 ${path}`);
  try { return z.object({ password: z.string() }).parse(JSON.parse(readFileSync(file, "utf8"))).password; }
  catch { throw new Error(`${name} 密钥文件格式不正确（${path}）`); }
}
export function postgresOptions(config: DatabaseConfig, home: string, env: NodeJS.ProcessEnv = process.env): { connection: PostgresOptions; deadlineMillis: number } {
  const { deadlineMillis, passwordEnv, textRanking: _textRanking, ...connection } = databaseSchema.parse({ postgres: config.postgres ?? {} }).postgres!;
  const password = secret(home, "postgres", env[passwordEnv]);
  if (env.OMEM_POSTGRES_URL) connection.connectionString = env.OMEM_POSTGRES_URL;
  if (connection.ssl && connection.connectionString && /[?&]ssl(?:mode|cert|key|rootcert)=/i.test(connection.connectionString))
    throw new Error("显式 TLS 配置不能与连接串的 TLS 参数混用");
  connection.lock_timeout ??= 5000;
  return { connection: { ...connection, ...(password !== undefined ? { password } : {}) }, deadlineMillis };
}
export function mysqlOptions(config: DatabaseConfig, home: string, env: NodeJS.ProcessEnv = process.env) {
  const { deadlineMillis, passwordEnv, connectionString, connectionTimeoutMillis, ...fields } = databaseSchema.parse({ mysql: config.mysql ?? {} }).mysql!;
  const connection: MysqlOptions = { ...fields, connectTimeout: connectionTimeoutMillis };
  const address = env.OMEM_MYSQL_URL ?? connectionString;
  if (address) {
    if (!URL.canParse(address)) throw new Error("MySQL 连接串格式不正确");
    const url = new URL(address);
    if (url.protocol !== "mysql:") throw new Error("MySQL 连接串应以 mysql:// 开头");
    connection.host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.port) connection.port = Number(url.port);
    if (url.username) connection.user = decodeURIComponent(url.username);
    if (url.pathname.length > 1) connection.database = decodeURIComponent(url.pathname.slice(1));
    if (url.password) connection.password = decodeURIComponent(url.password);
    if (url.searchParams.has("ssl")) {
      if (connection.ssl !== undefined) throw new Error("显式 TLS 配置不能与连接串的 TLS 参数混用");
      connection.ssl = url.searchParams.get("ssl") !== "false";
    }
  }
  connection.password = secret(home, "mysql", env[passwordEnv] ?? connection.password);
  return { connection, deadlineMillis };
}
export function saveDatabasePassword(home: string, backend: External, password: string) {
  const dir = join(home, "secrets"), file = join(dir, backend + ".json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ password }), { mode: 0o600 });
  chmodSync(file, 0o600);
}
export function savePostgresPassword(home: string, password: string) { saveDatabasePassword(home, "postgres", password); }
