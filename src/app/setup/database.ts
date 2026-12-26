import { choosePostgresTextRanking, resolvePostgresTextRanking } from "../../context/search/postgres/postgres-text-ranking.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { confirm, input, password, select } from "@inquirer/prompts";
import type { App } from "../../core/app.ts";
import type { Config } from "../../core/config.ts";
import { databaseSchema, postgresOptions, savePostgresPassword } from "../../kernel/db/sql-driver/config.ts";
import { driverDirectory, inspectDriver, installDriver, installSource, postgresManifest } from "../../kernel/db/sql-driver/dependencies.ts";
import { checkPostgres, describeSchemaState, initPostgres, migratePostgres } from "../../kernel/db/sql-driver/setup.ts";
import { out } from "./output.ts";

// ---- entry ----------------------------------------------------------------

/**
 * `omem setup database`: choose SQLite or PostgreSQL, install the optional driver packages, and for
 * PostgreSQL check the connection and the structure version. `--init` installs the baseline into an
 * empty database; `--migrate` runs the scripts for later SQLite migrations. The service itself never
 * changes the PostgreSQL structure: it starts only when the version matches. `--import-sqlite` copies a
 * SQLite database into a PostgreSQL database `--init` just set up (kernel/db/sql-driver/import-sqlite.ts).
 */
export async function setupDatabaseSection(config: Config, home: string, options: { installDriver?: boolean; check?: boolean; backend?: string; init?: boolean; migrate?: boolean; importSqlite?: string | boolean; restart?: boolean; switch?: boolean; app?: App } = {}) {
  if (options.importSqlite) return importSqliteSection(config, home, { source: typeof options.importSqlite === "string" ? options.importSqlite : undefined, restart: options.restart, switch: options.switch });
  if (options.restart || options.switch) throw new Error("--restart / --switch 只和 --import-sqlite 一起用");
  const noninteractive = options.installDriver || options.check || options.backend || options.init || options.migrate;
  const backend = options.backend ?? (options.installDriver ? "postgres" : noninteractive ? config.database.backend : await select({ message: "数据库", default: config.database.backend, choices: [{ value: "sqlite", name: "SQLite（默认，数据在数据目录的 omem.db）" }, { value: "postgres", name: "PostgreSQL（外部数据库：检测驱动、连接和表结构）" }] }));
  if (backend === "sqlite") {
    if (options.init || options.migrate) throw new Error("--init / --migrate 只用于 PostgreSQL；SQLite 在服务启动时自己迁移");
    config.database = { backend: "sqlite" }; return true;
  }
  const database = databaseSchema.parse({ ...config.database, backend, postgres: config.database.postgres ?? {} });
  if (!noninteractive) {
    const connectionString = await input({ message: "PostgreSQL 连接串（不带密码）", default: database.postgres!.connectionString ?? "postgresql://postgres@localhost/postgres" });
    const parsed = databaseSchema.safeParse({ backend: "postgres", postgres: { ...database.postgres, connectionString } });
    if (!parsed.success) throw new Error("请填写有效的 PostgreSQL 连接串，不带密码；密码在下一项输入");
    database.postgres!.connectionString = connectionString;
    const secret = await password({ message: "数据库密码（留空使用环境变量或已有密钥）" });
    if (secret) savePostgresPassword(home, secret);
  }
  config.database = databaseSchema.parse(database);
  const dir = driverDirectory(home), status = inspectDriver(dir);
  out(status.message);
  if (!status.ready) {
    if (options.check && !options.installDriver) return false;
    const dependencies = (JSON.parse(postgresManifest.manifest) as { dependencies: Record<string, string> }).dependencies;
    out(`要安装 ${Object.entries(dependencies).map(([name, version]) => `${name}@${version}`).join("、")}\n目录：${dir}\n源：${installSource(home)}\n不会运行安装脚本；osdk 失败时退回 npm 配置的源。`);
    if (options.installDriver || !noninteractive && await confirm({ message: "安装 PostgreSQL 驱动依赖？", default: false })) {
      installDriver(dir); out(inspectDriver(dir).message);
    } else return false;
  }
  // Validate TLS/secret sources before starting a worker; never print the connection options.
  if (options.check || options.init || options.migrate || !noninteractive) postgresOptions(config.database, home);
  if (options.init) {
    const result = await initPostgres(config, home);
    out(`已初始化：结构版本 ${result.version}，全文排序 ${result.ranking.ranking}（${result.ranking.reason}）`);
  }
  if (options.migrate) {
    const result = await migratePostgres(config, home);
    out(result.applied.length ? `已升级：结构版本 ${result.from} → ${result.to}（执行 ${result.applied.length} 个脚本）` : `结构版本 ${result.from}，不用升级`);
  }
  if (options.check || !noninteractive) {
    const result = await checkPostgres(config, home);
    const ranking = options.app ? await resolvePostgresTextRanking(options.app, result.capabilities)
      : choosePostgresTextRanking(result.capabilities, config.embeddings.provider !== "none", config.database.postgres?.textRanking);
    out(`连接成功：${result.version}\n表结构：${describeSchemaState(result.schema, result.required)}`);
    out(`全文排序：${ranking.ranking}\n理由：${ranking.reason}`);
    if (ranking.fallback) out(`指定排序已回退：${ranking.fallback.reason}`);
    const versioned = result.schema.kind === "versioned";
    if (versioned && result.missingTables.length) out(`缺表：${result.missingTables.join("、")}`);
    if (versioned && result.missingFunctions.length) out(`缺函数：${result.missingFunctions.join("、")}（运行 omem setup database --migrate 补上）`);
    if (!noninteractive && result.schema.kind === "empty" && await confirm({ message: "现在在这个空库里装 omem 的表？", default: true })) {
      const init = await initPostgres(config, home);
      out(`已初始化：结构版本 ${init.version}，全文排序 ${init.ranking.ranking}`);
      if (existsSync(join(home, "omem.db"))) out("数据目录里还有 SQLite 的 omem.db：要把它搬进这个库，停掉服务后运行 omem setup database --import-sqlite");
      return true;
    }
    return result.schema.kind === "versioned" && result.schema.version === result.required &&!result.missingTables.length && !result.missingFunctions.length;
  }
  return true;
}

/**
 * `omem setup database --import-sqlite [file]`: copy the SQLite database into the configured PostgreSQL
 * database. Ctrl-C stops after the batch in flight; the same command continues. The configuration changes
 * only with `--switch`, after the check passed; the SQLite file is never touched.
 */
async function importSqliteSection(config: Config, home: string, options: { source?: string; restart?: boolean; switch?: boolean }) {
  const { importSqlite, REPORT_FILE } = await import("../../kernel/db/sql-driver/import-sqlite.ts");
  const controller = new AbortController();
  const stop = () => { out("\n收到中断：写完手上这一批就停，再运行同样的命令接着搬"); controller.abort(); };
  process.once("SIGINT", stop);
  let report: Awaited<ReturnType<typeof importSqlite>>;
  try { report = await importSqlite({ home, config, source: options.source, restart: options.restart, signal: controller.signal, log: out }); }
  finally { process.removeListener("SIGINT", stop); }
  const rows = report.tables.reduce((sum, t) => sum + t.rows, 0);
  out(`搬完并核对通过：${report.tables.length} 张表、${rows.toLocaleString()} 行，抽查 ${report.tables.reduce((sum, t) => sum + (t.sampled ?? 0), 0)} 行没有差别；报告在 ${join(home, REPORT_FILE)}`);
  const changed = Object.entries(Object.fromEntries(report.tables.flatMap(t => Object.entries(t.columns).map(([column, c]) => [`${t.table}.${column}`, c]))));
  for (const [column, c] of changed) {
    const notes = [c.invalidJson && `${c.invalidJson} 个不是合法 JSON，按 JSON 字符串存`, c.nul && `${c.nul} 个含 NUL 字符，已去掉`, c.blobAsText && `${c.blobAsText} 个是二进制，按 UTF-8 转成文字`].filter(Boolean);
    if (notes.length) out(`  ${column}：${notes.join("；")}`);
  }
  if (report.textIndex && !report.textIndex.done) out(`全文索引：${report.textIndex.note ?? "没建完"}`);
  if (config.database.backend === "postgres") out("配置里选的已经是 PostgreSQL：启动服务就用这个库。SQLite 文件留着没动");
  else if (options.switch) {
    config.database = databaseSchema.parse({ ...config.database, backend: "postgres" });
    out("已把 config.json 的 database.backend 改成 postgres；启动服务就用这个库。SQLite 文件留着没动，要退回去把它改回 sqlite");
  } else out("要让服务改用 PostgreSQL：运行 omem setup database --backend postgres --check（只改 database.backend）。SQLite 文件留着没动");
  return true;
}
