import { choosePostgresTextRanking, resolvePostgresTextRanking } from "../../context/search/postgres/postgres-text-ranking.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { confirm, input, password, select } from "@inquirer/prompts";
import type { App } from "../../core/app.ts";
import type { Config } from "../../core/config.ts";
import { databaseSchema, saveDatabasePassword, postgresOptions, savePostgresPassword } from "../../kernel/db/sql-driver/config.ts";
import { driverDirectory, inspectDriver, installDriver, installSource, mysqlManifest, postgresManifest } from "../../kernel/db/sql-driver/dependencies.ts";
import { checkPostgres, describeSchemaState, initPostgres, migratePostgres } from "../../kernel/db/sql-driver/setup.ts";
import { mysqlDriver } from "../../kernel/db/sql-driver/open.ts";
import { checkMysql, initMysql, migrateMysql } from "../../kernel/db/sql-driver/mysql-schema.ts";
import { requiredVersion } from "../../kernel/db/sql-driver/schema.ts";
import { out } from "./output.ts";

// ---- entry ----------------------------------------------------------------

/** 先配置和安装驱动，再打开选定的外部库。服务启动时只检查版本。 */
export async function setupDatabaseSection(config: Config, home: string, options: { installDriver?: boolean; check?: boolean; backend?: string; init?: boolean; migrate?: boolean; importSqlite?: string | boolean; restart?: boolean; switch?: boolean; app?: App } = {}) {
  const selected = options.backend ?? config.database.backend;
  if (options.importSqlite) return importSqliteSection(config, home, selected === "mysql" ? "mysql" : "postgres", { source: typeof options.importSqlite === "string" ? options.importSqlite : undefined, restart: options.restart, switch: options.switch });
  if (options.restart || options.switch) throw new Error("--restart / --switch 只和 --import-sqlite 一起用");
  const noninteractive = options.installDriver || options.check || options.backend || options.init || options.migrate;
  const backend = options.backend ?? (options.installDriver && selected !== "mysql" ? "postgres" : noninteractive ? selected : await select({
    message: "数据库", default: config.database.backend, choices: [
      { value: "sqlite", name: "SQLite（默认，数据在数据目录的 omem.db）" },
      { value: "postgres", name: "PostgreSQL（外部数据库：检测驱动、连接和表结构）" },
      { value: "mysql", name: "MySQL（外部数据库：检测驱动、连接和表结构）" },
    ],
  }));
  if (backend === "sqlite") {
    if (options.init || options.migrate) throw new Error("--init / --migrate 只用于 PostgreSQL 或 MySQL；SQLite 在服务启动时自己迁移");
    config.database = { backend: "sqlite" }; return true;
  }
  const mysql = backend === "mysql";
  const name = mysql ? "MySQL" : "PostgreSQL", key = mysql ? "mysql" : "postgres";
  const manifest = mysql ? mysqlManifest : postgresManifest;
  const database = databaseSchema.parse({ ...config.database, backend, [key]: config.database[key] ?? {} });
  if (!noninteractive) {
    const connectionString = await input({ message: name + " 连接串（不带密码）", default: database[key]!.connectionString ?? (mysql ? "mysql://omem@localhost/omem" : "postgresql://postgres@localhost/postgres") });
    const parsed = databaseSchema.safeParse({ backend, [key]: { ...database[key], connectionString } });
    if (!parsed.success) throw new Error(`请填写有效的 ${name} 连接串，不带密码；密码在下一项输入`);
    database[key]!.connectionString = connectionString;
    const secret = await password({ message: "数据库密码（留空使用环境变量或已有密钥）" });
    if (secret) {
      if (mysql) saveDatabasePassword(home, key, secret);
      else savePostgresPassword(home, secret);
    }
  }
  config.database = databaseSchema.parse(database);
  const dir = driverDirectory(home, process.env, manifest), status = inspectDriver(dir, manifest);
  out(status.message);
  if (!status.ready) {
    if (options.check && !options.installDriver) return false;
    const dependencies = (JSON.parse(manifest.manifest) as { dependencies: Record<string, string> }).dependencies;
    out(`要安装 ${Object.entries(dependencies).map(([name, version]) => `${name}@${version}`).join("、")}\n目录：${dir}\n源：${installSource(home)}\n不会运行安装脚本；osdk 失败时退回 npm 配置的源。`);
    if (options.installDriver || !noninteractive && await confirm({ message: `安装 ${name} 驱动依赖？`, default: false })) {
      installDriver(dir, { manifest }); out(inspectDriver(dir, manifest).message);
    } else return false;
  }
  if (mysql) {
    const driver = mysqlDriver(home, config);
    try {
      if (options.init) out(`已初始化 MySQL，结构版本 ${await initMysql(driver)}`);
      if (options.migrate) {
        const { from, to } = await migrateMysql(driver);
        out(from === to ? `结构版本 ${from}，不用升级` : `已升级，结构版本 ${from} → ${to}`);
      }
      if (options.check || !noninteractive) {
        const { server, version, empty, missingTables, missingFunctions, problems } = await checkMysql(driver);
        out(`MySQL ${server}，结构版本 ${version ?? "未初始化"}，需要 ${requiredVersion()}`);
        for (const message of problems) out(message);
        if (empty) out("空库请运行 omem setup database --init");
        else {
          if (missingTables.length) out("缺表或视图 " + missingTables.join("、"));
          if (missingFunctions.length) out("缺函数 " + missingFunctions.join("、"));
        }
        if (!noninteractive && empty && await confirm({ message: "现在在这个空库里装 omem 的表？", default: true })) {
          out(`已初始化 MySQL，结构版本 ${await initMysql(driver)}`);
          return true;
        }
        return version === requiredVersion() && !missingTables.length && !missingFunctions.length;
      }
      return true;
    } finally { await driver.close(); }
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
 * `omem setup database --import-sqlite [file]`: copy the SQLite database into the configured external
 * database. Ctrl-C stops after the batch in flight; the same command continues. The configuration changes
 * only with `--switch`, after the check passed; the SQLite file is never touched.
 */
async function importSqliteSection(config: Config, home: string, backend: "mysql" | "postgres", options: { source?: string; restart?: boolean; switch?: boolean }) {
  const { importSqlite, reportFile } = await import("../../kernel/db/sql-driver/import-sqlite.ts");
  const controller = new AbortController();
  const stop = () => { out("\n收到中断：写完手上这一批就停，再运行同样的命令接着搬"); controller.abort(); };
  process.once("SIGINT", stop);
  let report: Awaited<ReturnType<typeof importSqlite>>;
  try { report = await importSqlite({ home, config, backend, source: options.source, restart: options.restart, signal: controller.signal, log: out }); }
  finally { process.removeListener("SIGINT", stop); }
  const rows = report.tables.reduce((sum, t) => sum + t.rows, 0);
  out(`搬完并核对通过：${report.tables.length} 张表、${rows.toLocaleString()} 行，抽查 ${report.tables.reduce((sum, t) => sum + (t.sampled ?? 0), 0)} 行没有差别；报告在 ${join(home, reportFile(backend))}`);
  const changed = Object.entries(Object.fromEntries(report.tables.flatMap(t => Object.entries(t.columns).map(([column, c]) => [`${t.table}.${column}`, c]))));
  for (const [column, c] of changed) {
    const notes = [c.invalidJson && `${c.invalidJson} 个不是合法 JSON，按 JSON 字符串存`, c.nul && `${c.nul} 个含 NUL 字符，已去掉`, c.blobAsText && `${c.blobAsText} 个是二进制，按 UTF-8 转成文字`].filter(Boolean);
    if (notes.length) out(`  ${column}：${notes.join("；")}`);
  }
  if (report.textIndex && !report.textIndex.done) out(`全文索引：${report.textIndex.note ?? "没建完"}`);
  const name = backend === "mysql" ? "MySQL" : "PostgreSQL";
  if (config.database.backend === backend) out(`配置里选的已经是 ${name}：启动服务就用这个库。SQLite 文件留着没动`);
  else if (options.switch) {
    config.database = databaseSchema.parse({ ...config.database, backend });
    out(`已把 config.json 的 database.backend 改成 ${backend}；启动服务就用这个库。SQLite 文件留着没动，要退回去把它改回 sqlite`);
  } else out(`要让服务改用 ${name}：运行 omem setup database --backend ${backend} --check（只改 database.backend）。SQLite 文件留着没动`);
  return true;
}
