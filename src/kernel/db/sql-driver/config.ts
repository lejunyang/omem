import { z } from "zod";
import { lstatSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

/** Read before opening any database: which backend the service uses and how to reach PostgreSQL. */
export const databaseSchema = z.object({
  backend: z.enum(["sqlite", "postgres"]).default("sqlite"),
  postgres: z.object({
    textRanking: z.enum(["auto", "ts_rank", "bm25", "pg_textsearch"]).default("auto"),
    connectionString: z.string().refine(value => {
      try { const url = new URL(value); return ["postgres:", "postgresql:"].includes(url.protocol) && !url.password && !url.searchParams.has("password"); }
      catch { return false; }
    }, "连接串不能带密码；密码用环境变量或 secrets/postgres.json").optional(),
    host: z.string().optional(), port: z.number().int().min(1).max(65535).optional(),
    database: z.string().optional(), user: z.string().optional(),
    ssl: z.union([z.boolean(), z.object({ ca: z.string().optional(), cert: z.string().optional(), key: z.string().optional(), rejectUnauthorized: z.literal(true).default(true) }).strict()]).optional(),
    connectionTimeoutMillis: z.number().int().positive().default(5000),
    statement_timeout: z.number().int().nonnegative().optional(),
    lock_timeout: z.number().int().nonnegative().optional(),
    deadlineMillis: z.number().int().positive().default(30000),
    passwordEnv: z.string().default("OMEM_POSTGRES_PASSWORD"),
    enableChannelBinding: z.boolean().optional(),
  }).strict().optional(),
}).strict().default({ backend: "sqlite" });
export type DatabaseConfig = z.infer<typeof databaseSchema>;
export type PostgresOptions = Omit<NonNullable<DatabaseConfig["postgres"]>, "deadlineMillis" | "passwordEnv" | "connectionTimeoutMillis" | "textRanking"> & { password?: string; connectionTimeoutMillis?: number; /** Startup `-c` settings (libpq `options`). */ options?: string };

export function databaseSelection(config: DatabaseConfig, env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const backend = env.OMEM_DATABASE_BACKEND;
  if (backend && backend !== "sqlite" && backend !== "postgres") throw new Error("OMEM_DATABASE_BACKEND 应为 sqlite 或 postgres");
  return backend ? { ...config, backend: backend as "sqlite" | "postgres" } : config;
}
export function postgresOptions(config: DatabaseConfig, home: string, env: NodeJS.ProcessEnv = process.env): { connection: PostgresOptions; deadlineMillis: number } {
  const { deadlineMillis, passwordEnv, textRanking: _textRanking, ...connection } = databaseSchema.parse({ backend: "postgres", postgres: config.postgres ?? {} }).postgres!;
  const file = join(home, "secrets", "postgres.json");
  let password = env[passwordEnv];
  if (password === undefined) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile()) throw new Error("PostgreSQL 密钥文件必须是普通文件，不能是目录或符号链接（secrets/postgres.json）");
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
        throw new Error("PostgreSQL 密钥文件权限过宽；请执行 chmod 600 secrets/postgres.json");
      try { password = z.object({ password: z.string() }).parse(JSON.parse(readFileSync(file, "utf8"))).password; }
      catch { throw new Error("PostgreSQL 密钥文件格式不正确（secrets/postgres.json）"); }
    }
  }
  // A URL supplied through the environment is itself a secret and is never persisted or displayed.
  if (env.OMEM_POSTGRES_URL) connection.connectionString = env.OMEM_POSTGRES_URL;
  if (connection.ssl && connection.connectionString && /[?&]ssl(?:mode|cert|key|rootcert)=/i.test(connection.connectionString))
    throw new Error("显式 TLS 配置不能与连接串的 TLS 参数混用");
  // Like SQLite's busy_timeout (5 s): unless configured, a writer waits this long for row locks and the single-writer lock.
  connection.lock_timeout ??= 5000;
  return { connection: { ...connection, ...(password !== undefined ? { password } : {}) }, deadlineMillis };
}
export function savePostgresPassword(home: string, password: string) {
  const dir = join(home, "secrets"), file = join(dir, "postgres.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ password }), { mode: 0o600 });
  chmodSync(file, 0o600);
}
