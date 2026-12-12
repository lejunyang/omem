import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openDb } from "../src/core/db.ts";
import { translate, RULES, type Translation } from "../src/kernel/db/sql-dialect/index.ts";
import { tokenize, isCode, word } from "../src/kernel/db/sql-dialect/lexer.ts";
import { collectInventory, SQLITE_FILE_MODULES, type Inventory, type SqlEntry } from "./sql-inventory.ts";
import { inspectSchema, schemaObjects, type CheckSchema, type SchemaObject } from "./sql-pg-schema.ts";
import { readRecording, recordingCoverage, recordedEntry, type RecordingCoverage } from "./sql-record-check.ts";
import { setTimeout } from 'node:timers/promises';
export const PG_NOT_FOUND = 78;
export interface PgTools { initdb: string; pg_ctl: string; psql: string }
export function findPostgres(env: NodeJS.ProcessEnv = process.env): PgTools | undefined {
  const dirs = [...(env.PATH ?? "").split(delimiter), ...(env.OMEM_PG_BIN ? [env.OMEM_PG_BIN] : [])];
  const suffix = process.platform === "win32" ? ".exe" : "";
  const tools = Object.fromEntries(["initdb", "pg_ctl", "psql"].map(name => [name, dirs.map(dir => join(dir, name + suffix)).find(existsSync)]));
  return tools.initdb && tools.pg_ctl && tools.psql ? tools as unknown as PgTools : undefined;
}
/** How a client reaches the owned cluster: a private Unix socket directory on POSIX, loopback TCP with a random password on Windows. */
export interface PgConnection { host: string; port?: number; user: string; password?: string; database: string }
export interface PgInstance { dir: string; pid: number; connection: PgConnection; useSchema: (name: string) => string; psql: (sql: string, strict?: boolean) => Promise<{ stdout: string; stderr: string }>; prepare: (sql: Array<{ id: number; sql: string }>) => Promise<Map<number, PgError>> }
export interface PgError { code: string; message: string }
export function splitStatements(sql: string): string[] {
  const result: string[] = []; let start = 0;
  const tokens = tokenize(sql).tokens;
  for (const t of tokens) if (t.kind === "punctuation" && t.text === ";") {
    const part = sql.slice(start, t.start); if (tokenize(part).tokens.some(isCode)) result.push(part); start = t.end;
  }
  const tail = sql.slice(start); if (tokenize(tail).tokens.some(isCode)) result.push(tail);
  return result;
}
const CLUSTER_SETTINGS = ["fsync = off", "synchronous_commit = off", "full_page_writes = off", "shared_buffers = '8MB'", "max_connections = 5", "max_locks_per_transaction = 2048", "work_mem = '1MB'", "max_wal_size = '64MB'", "min_wal_size = '32MB'"];
/** The default settings with `overrides` replacing lines of the same name. */
function clusterSettings(overrides: string[] = []): string[] {
  const name = (line: string) => line.split("=")[0].trim();
  const replaced = new Set(overrides.map(name));
  return [...CLUSTER_SETTINGS.filter(line => !replaced.has(name(line))), ...overrides];
}
/** Asks the OS for a currently unused loopback port; the start loop retries if another process takes it first. */
async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(done => server.close(() => done()));
  return port;
}
/**
 * Windows has no catchable SIGTERM: a hard-killed parent would leave postgres.exe running.
 * This detached watcher stops the cluster and removes its directory once the owning process is gone;
 * a normal cleanup kills it first, and it also exits on its own when the directory disappears.
 */
const WATCHDOG = `const {existsSync,rmSync}=require("node:fs"),{execFileSync}=require("node:child_process");
const [parent,pgCtl,data,dir]=process.argv.slice(1);
const alive=()=>{try{process.kill(Number(parent),0);return true;}catch(e){return e.code==="EPERM";}};
const timer=setInterval(()=>{
  if(!existsSync(dir)){clearInterval(timer);return;}
  if(alive())return;
  clearInterval(timer);
  try{if(existsSync(data+"/postmaster.pid"))execFileSync(pgCtl,["-D",data,"-m","immediate","-w","-t","15","stop"],{stdio:"ignore",timeout:20000,windowsHide:true});}catch{}
  try{rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}catch{}
},250);`;
/**
 * Starts the watchdog through a short-lived intermediate process, so it is no longer a descendant once
 * the intermediate exits and `taskkill /T` on the test runner cannot take it down with the rest of the tree.
 * The pid goes through a file: inherited stdio pipes would outlive the intermediate.
 */
const LAUNCHER = `const {spawn}=require("node:child_process"),{writeFileSync}=require("node:fs");
const [code,...args]=process.argv.slice(1);
const child=spawn(process.execPath,["-e",code,...args],{detached:true,stdio:"ignore",windowsHide:true});
child.unref();writeFileSync(args[3]+"/watchdog.pid",String(child.pid));`;
/**
 * initdb takes ~8 s on Windows. Each install of the tools gets one pristine cluster in the temp directory
 * (never started, no password), built atomically by rename; every instance copies it and sets its own password.
 */
function windowsTemplate(tools: PgTools): string {
  const root = join(tmpdir(), `omem-pg-template-${createHash("sha256").update(resolve(tools.initdb)).digest("hex").slice(0, 16)}`);
  if (existsSync(join(root, "data", "PG_VERSION"))) return join(root, "data");
  const build = mkdtempSync(join(tmpdir(), "omem-pg-template-build-"));
  try {
    execFileSync(tools.initdb, ["-D", join(build, "data"), "--no-locale", "--encoding=UTF8", "--auth=trust", "-U", "postgres"], { stdio: "pipe", timeout: 60000, windowsHide: true });
    try { renameSync(build, root); } catch { if (!existsSync(join(root, "data", "PG_VERSION"))) throw new Error("临时实例模板生成失败"); }
  } finally { rmSync(build, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
  return join(root, "data");
}
/** Restarts an owned cluster (keeps its port and settings). On Windows postgres.exe would inherit piped stdio and keep execFileSync waiting. */
export function restartPostgres(tools: PgTools, pg: Pick<PgInstance, "dir">) {
  execFileSync(tools.pg_ctl, ["-D", join(pg.dir, "data"), "-l", join(pg.dir, "server.log"), "-m", "fast", "-w", "restart"], { stdio: process.platform === "win32" ? "ignore" : "pipe", timeout: 30000, windowsHide: true });
}
/** Settings for one owned cluster: lines of postgresql.auto.conf that replace the defaults of the same name. */
export interface PgStartOptions { settings?: string[] }
/** A cluster held across many callers (a whole test run); `stop` is idempotent and also runs on SIGINT/SIGTERM/SIGHUP. */
export type PgCluster = PgInstance & { stop(): void };
/** Owns a new cluster and private endpoint, never connects to an existing server. */
export async function withPostgres<T>(tools: PgTools, callback: (pg: PgInstance) => Promise<T>, options: PgStartOptions = {}): Promise<T> {
  const pg = await startPostgres(tools, options);
  try { return await callback(pg); } finally { pg.stop(); }
}
/**
 * Starts an owned cluster and keeps it until `stop()`. Windows: loopback TCP and a random password, plus a
 * detached watchdog that stops the cluster when this process is gone. POSIX: a private Unix socket directory.
 */
export async function startPostgres(tools: PgTools, options: PgStartOptions = {}): Promise<PgCluster> {
  const windows = process.platform === "win32";
  const dir = mkdtempSync(join(tmpdir(), "omem-pg-")), data = join(dir, "data"), socket = dir;
  // Windows: loopback TCP only, scram with a random password; it is passed to psql in the environment, never argv.
  const password = windows ? randomBytes(24).toString("hex") : undefined;
  let port: number | undefined, watchdog: number | undefined;
  const children = new Set<ChildProcess>(); let cleaned = false;
  const pgEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PG")));
  const cleanup = () => {
    if (cleaned) return;
    // While this process lives and the directory exists the watchdog is still running, so its pid is still its own.
    if (watchdog) try { process.kill(watchdog); } catch { /* already gone */ }
    if (existsSync(join(data, "postmaster.pid"))) execFileSync(tools.pg_ctl, ["-D", data, "-m", "immediate", "-w", "-t", "15", "stop"], { stdio: "pipe", timeout: 20000, windowsHide: true });
    // Windows releases the data files a moment after the server exits.
    rmSync(dir, { recursive: true, force: true, maxRetries: windows ? 20 : 0, retryDelay: 100 }); cleaned = true;
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const handlers = signals.map((signal, n) => {
    const handler = () => { for (const child of children) child.kill("SIGTERM"); try { cleanup(); } finally { process.exit([130, 143, 129][n]); } };
    process.on(signal, handler); return handler;
  });
  try {
    if (windows) {
      spawnSync(process.execPath, ["-e", LAUNCHER, WATCHDOG, String(process.pid), tools.pg_ctl, data, dir], { stdio: "ignore", windowsHide: true, env: pgEnv, timeout: 15000 });
      watchdog = Number(readFileSync(join(dir, "watchdog.pid"), "utf8"));
      cpSync(windowsTemplate(tools), data, { recursive: true });
      // The template has no password; set this cluster's own one in single-user mode (stdin, never argv) before it listens.
      const single = spawnSync(join(dirname(tools.initdb), "postgres.exe"), ["--single", "-D", data, "-c", "fsync=off", "postgres"], { input: `alter user postgres password '${password}';\n`, encoding: "utf8", timeout: 30000, windowsHide: true });
      if (single.status !== 0) throw new Error(`设置临时实例密码失败：${single.error ?? single.stderr}`);
      writeFileSync(join(data, "pg_hba.conf"), "host all all 127.0.0.1/32 scram-sha-256\nhost all all ::1/128 scram-sha-256\n");
      const log = join(dir, "server.log");
      for (let attempt = 1; ; attempt++) {
        port = await freeLoopbackPort();
        writeFileSync(join(data, "postgresql.auto.conf"), ["listen_addresses = '127.0.0.1'", `port = ${port}`, "unix_socket_directories = ''", ...clusterSettings(options.settings)].join("\n") + "\n");
        const before = existsSync(log) ? readFileSync(log, "utf8").length : 0;
        try {
          // stdio ignore: postgres.exe would otherwise inherit the pipes and keep execFileSync waiting.
          execFileSync(tools.pg_ctl, ["-D", data, "-l", log, "-w", "-t", "30", "start"], { stdio: "ignore", timeout: 40000, windowsHide: true });
          break;
        } catch (error) {
          const text = existsSync(log) ? readFileSync(log, "utf8").slice(before) : "";
          if (attempt >= 5 || !/could not bind|could not create any TCP\/IP sockets|address already in use/i.test(text)) throw new Error(`pg_ctl start 失败：${String(error)}\n${text}`);
        }
      }
    } else {
      execFileSync(tools.initdb, ["-D", data, "--no-locale", "--encoding=UTF8", "--auth=trust", "-U", "postgres"], { stdio: "pipe", timeout: 30000 });
      writeFileSync(join(data, "postgresql.auto.conf"), ["listen_addresses = ''", `unix_socket_directories = '${socket.replaceAll("'", "''")}'`, "unix_socket_permissions = 0700", ...clusterSettings(options.settings)].join("\n") + "\n");
      execFileSync(tools.pg_ctl, ["-D", data, "-l", join(dir, "server.log"), "-w", "-t", "15", "start"], { stdio: "pipe", timeout: 20000 });
    }
    const pid = Number(readFileSync(join(data, "postmaster.pid"), "utf8").split("\n")[0]);
    const connection: PgConnection = windows ? { host: "127.0.0.1", port, user: "postgres", password, database: "postgres" } : { host: socket, user: "postgres", database: "postgres" };
    const endpoint = windows ? { PGHOST: "127.0.0.1", PGPORT: String(port), PGPASSWORD: password! } : {};
    let batch = 0, namespace = "public";
    const useSchema = (name: string) => { if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("检查 schema 名字无效"); const previous = namespace; namespace = name; return previous; };
    // psql writes text-mode output on Windows (\n becomes \r\n); undoing that on the whole output is exact.
    const unixLines = (text: string) => windows ? text.replaceAll("\r\n", "\n") : text;
    const psql = (sql: string, strict = false): Promise<{ stdout: string; stderr: string }> => new Promise((resolveResult, reject) => {
      const file = join(dir, `batch-${batch++}.sql`); writeFileSync(file, sql);
      const child = spawn(tools.psql, ["-X", "--no-password", ...(windows ? [] : ["-h", socket]), "-U", "postgres", "-d", "postgres", "-q", "-A", "-t", "-v", `ON_ERROR_STOP=${strict ? 1 : 0}`, "-f", file], { env: { ...pgEnv, ...endpoint, PGCLIENTENCODING: "UTF8", PSQL_PAGER: "", PGOPTIONS: `-c search_path=${namespace}` }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      children.add(child); let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
      child.on("error", reject);
      child.on("close", code => { children.delete(child); stdout = unixLines(stdout); stderr = unixLines(stderr); if (code) reject(new Error(`psql 退出 ${code}：${stderr}`)); else resolveResult({ stdout, stderr }); });
    });
    const prepare: PgInstance["prepare"] = async statements => {
      let script = "\\set VERBOSITY verbose\n", line = 2;
      const ends = new Map<number, number>();
      for (const entry of statements) {
        for (const [sub, sql] of splitStatements(entry.sql).entries()) {
          const command = `PREPARE omem_${entry.id}_${sub} AS ${sql}\n;\n`;
          const lines = command.split("\n").length - 1;
          ends.set(line + lines - 1, entry.id); script += command; line += lines;
        }
      }
      script += "\\echo OMEM_BATCH_COMPLETE\n";
      const output = await psql(script), errors = new Map<number, PgError>();
      if (!output.stdout.includes("OMEM_BATCH_COMPLETE")) throw new Error("psql 没有完成整批 PREPARE");
      const records = [...output.stderr.matchAll(/^psql:.*?:(\d+): ERROR:\s+([0-9A-Z]{5}): ([\s\S]*?)(?=^psql:|$(?![\s\S]))/gm)];
      for (const record of records) {
        const id = ends.get(Number(record[1]));
        if (id === undefined) throw new Error(`PREPARE 错误行无法对回清单：${record[1]}`);
        if (!errors.has(id)) errors.set(id, { code: record[2], message: record[3].trim() });
      }
      if ((output.stderr.match(/ERROR:/g) ?? []).length !== records.length) throw new Error(`未识别的 PostgreSQL 报错：${output.stderr}`);
      return errors;
    };
    let stopped = false;
    const stop = () => {
      if (stopped) return; stopped = true;
      for (const child of children) child.kill("SIGTERM");
      try { cleanup(); } finally { signals.forEach((signal, n) => process.off(signal, handlers[n])); }
    };
    return { dir, pid, connection, psql, prepare, useSchema, stop };
  } catch (error) {
    for (const child of children) child.kill("SIGTERM");
    try { cleanup(); } finally { signals.forEach((signal, n) => process.off(signal, handlers[n])); }
    throw error;
  }
}
export type Category = "placeholders" | "translated" | "semantic" | "script" | "historical" | "unsupported" | "pg-error" | "out-of-scope" | "sqlite-only";
export interface Result { id: number; entry: SqlEntry; category: Category; reason: string; translation?: Translation; error?: PgError; candidate: boolean }
export const ACTIONS: Record<string, string> = {
  "历史迁移": "新库安装最终基线，不重放 SQLite 历史迁移；数据种子另按应用初始化契约提供",
  "运行脚本实执行": "在隔离 schema 执行并清理；接入时走脚本执行入口",
  "静态片段待录制": "在录制的完整语句中检查，未覆盖片段列入待补清单",
  "integer-predicate": "整数标志在条件边界显式比较非零；先补该生成语句的 SQLite 等价回归",
  "sqlite-typeof": "附件引用展开用 JSON 类型或列类型判断，保留字符串/数值差别；交应用一致性适配",
  "type-mismatch": "先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换",
  "missing-function": "有固定契约的加兼容函数/翻译规则；动态类型和多态参数先明确类型",
  syntax: "补词法规则处理固定语法；历史 DDL、SQL 片段及 UPDATE/DELETE 扩展需改源写法或正式迁移",
  "missing-table": "核对最终结构与历史迁移顺序；缺失视图先修视图，临时表按运行阶段提供",
  "missing-column": "SELECT 别名在 WHERE/HAVING 中不可见的改源语句，用子查询或复用表达式；历史列先核对结构版本",
  ambiguity: "明确命名、查询作用域和绑定参数的类型；JSON 写入的多态参数需调用者类型契约",
  grouping: "改源语句：补 GROUP BY 或把取任意行改成明确的排序/聚合",
  "duplicate-object": "历史迁移/初始化重复建对象；第 3 步从基线导出，不重复重放",
  "recursive-cte": "改源语句：把多个递归 UNION 分支收成一个递归项，保持去重和终止条件；之后核对 SQLite 的 + 去亲和性写法",
  "join-without-condition": "加翻译规则：SQLite 省略 ON 的 JOIN 按 CROSS JOIN 输出；需按查询层级定位",
  "quoted-alias": "改源语句：字符串形式的列别名改用双引号标识符；词法层不改字符串字面量",
  "update-conflict-mode": "改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义",
  "distinct-order": "改源语句：先按排序取代表行，再去重；PostgreSQL 要求 DISTINCT 的排序列在输出中",
  "incomplete-sql": "清单转发点只是 SET/WHERE 等静态片段；在动态生成完整语句后检查，不应修改这段有效的源片段",
  "reserved-identifier": "加带引号的标识符规则，或在源语句把别名改为普通名称",
  "conflict-target": "核对唯一键和条件索引；正式结构需提供相应约束或改源冲突目标",
  "unsupported-preparation": "PREPARE 只支持 DML；DDL/事务由独立脚本转换入口检查，不能按 DML 预编译",
  "invalid-cast": "默认值/常量无法转目标类型；先决定正式列类型再改源值",
  "unsupported-feature": "数据库功能不同；在能力边界提供适配或改源语句",
};
export function errorKind(error: PgError): string {
  if (/argument of .*must be type boolean, not type integer/.test(error.message)) return "integer-predicate";
  if (error.code === "42883" && /function typeof\(/.test(error.message)) return "sqlite-typeof";
  if (/could not determine.*type|polymorphic type/.test(error.message)) return "ambiguity";
  if (["42804", "42846"].includes(error.code) || error.code === "42883" && /operator does not exist|cannot be matched|boolean/.test(error.message)) return "type-mismatch";
  if (error.code === "42883") return "missing-function";
  if (error.code === "42601") return /syntax error at or near "(?:create|alter|drop|begin|commit|rollback)"/i.test(error.message) ? "unsupported-preparation" : "syntax";
  if (error.code === "42P01") return "missing-table";
  if (error.code === "42703") return "missing-column";
  if (["42702", "42P08", "42P18", "42725"].includes(error.code)) return "ambiguity";
  if (error.code === "42P19") return "recursive-cte";
  if (error.code === "42803") return "grouping";
  if (["42P07", "42710", "42701"].includes(error.code)) return "duplicate-object";
  if (error.code === "42P10") return /SELECT DISTINCT/.test(error.message) ? "distinct-order" : "conflict-target";
  if (error.code === "0A000") return "unsupported-feature";
  if (error.code.startsWith("22")) return "invalid-cast";
  return `sqlstate-${error.code}`;
}
export function scopeReason(entry: SqlEntry, schema: CheckSchema, inventory?: Inventory): string | undefined {
  if (SQLITE_FILE_MODULES.some(m => m.file === entry.file)) return "SQLite 文件专用模块";
  if (inventory?.entryCalls.some(c => c.file === entry.file && c.line === entry.line && c.name.startsWith("sqlite"))) return "sqlite 专用入口";
  if (entry.origin === "migration" || entry.file === "src/context/items/provider-schema.ts" && entry.function === "migrateItemProviders" || entry.file === "src/core/db.ts" && entry.function === "openDb") return "历史迁移";
  if (!entry.static) return "动态拼接";
  if (entry.sqlite.includes("create trigger") || tokenize(entry.sql).tokens.filter(isCode).some((t, n, code) => word(t) === "trigger" && ["create", "drop", "alter"].includes(word(code[n - 1])))) return "触发器";
  const identifiers = tokenize(entry.sql).tokens.filter(isCode).map(t => word(t) || (t.kind === "quoted" ? t.text.slice(1, -1).toLowerCase() : ""));
  if (entry.sqlite.some(f => ["fts5", "match", "bm25", "snippet", "highlight"].includes(f)) || schema.tables.filter(t => t.virtual).some(t => identifiers.includes(t.name.toLowerCase()))) return "全文检索";
  return undefined;
}
export async function checkEntries(pg: PgInstance, entries: SqlEntry[], schema: CheckSchema, inventory?: Inventory): Promise<Result[]> {
  const results: Result[] = entries.map((entry, id) => {
    const candidate = entry.static && !entry.sqlite.length && ["select", "insert", "update", "delete"].includes(entry.kind);
    const scope = scopeReason(entry, schema, inventory);
    if (scope) return { id, entry, candidate, category: scope === "历史迁移" ? "historical" : scope.startsWith("SQLite") || scope.startsWith("sqlite") ? "sqlite-only" : "out-of-scope", reason: scope };
    if (!["select", "insert", "update", "delete", "ddl"].includes(entry.kind) && !/^(?:with|create|alter|drop|begin|commit|rollback|pragma)\b/i.test(entry.sql.trim())) return { id, entry, candidate, category: "out-of-scope", reason: "静态片段待录制" };
    const translation = translate(entry.sql, "postgres", { tables: schema.tables });
    return { id, entry, candidate, translation, category: "unsupported", reason: translation.unsupported.map(e => e.code).join(",") };
  });
  const scripts = results.filter(r => r.translation && !r.translation.unsupported.length && splitStatements(r.translation.sql).some(s => /^(?:create|alter|drop|begin|commit|rollback)\b/i.test(s.trim())));
  for (const r of scripts) {
    // Each runtime script owns an isolated namespace and is really executed. Roll back any DML.
    const ns = `omem_script_${r.id}`;
    await pg.psql(`create schema ${ns};`, true); const previous = pg.useSchema(ns);
    try {
      const installed = await installSchema(pg, schema.objects);
      if (installed.some(s => s.error || s.unsupported)) throw new Error("脚本检查前基线安装失败");
      const output = await pg.psql("\\set VERBOSITY verbose\nbegin;\n" + r.translation!.sql + "\n;\nrollback;\n");
      const errors = [...output.stderr.matchAll(/ERROR:\s+([0-9A-Z]{5}): ([\s\S]*?)(?=^psql:|$(?![\s\S]))/gm)];
      if (errors.length) { r.category = "pg-error"; r.error = { code: errors[0][1], message: errors[0][2].trim() }; r.reason = errorKind(r.error); }
      else { r.category = "script"; r.reason = "运行脚本实执行"; }
    } finally { pg.useSchema(previous); await pg.psql(`drop schema ${ns} cascade;`, true); }
  }
  const pending = results.filter(r => r.translation && !r.translation.unsupported.length && !scripts.includes(r));
  const errors = new Map<number, PgError>();
  for (let offset = 0; offset < pending.length; offset += 200) {
    const batch = await pg.prepare(pending.slice(offset, offset + 200).map(r => ({ id: r.id, sql: r.translation!.sql })));
    for (const [id, error] of batch) errors.set(id, error);
    if (offset + 200 < pending.length) await setTimeout(250);
  }
  for (const r of pending) {
    const error = errors.get(r.id);
    if (error) { r.category = "pg-error"; r.error = error; r.reason = errorKind(error);
      if (r.reason === "syntax" && !["select", "insert", "update", "delete", "ddl"].includes(r.entry.kind)) r.reason = "incomplete-sql";
      if (r.reason === "syntax") {
        const code = tokenize(r.entry.sql).tokens.filter(isCode);
        if (/syntax error at or near "right"/.test(error.message) || code.some((t, n) => word(t) === "right" && word(code[n + 1]) !== "join")) r.reason = "reserved-identifier";
        else if (code.some((t, n) => word(t) === "as" && code[n + 1]?.kind === "string")) r.reason = "quoted-alias";
        else if (word(code[0]) === "update" && word(code[1]) === "or") r.reason = "update-conflict-mode";
        else if (/syntax error at or near "where"/.test(error.message) && code.some(t => word(t) === "join")) r.reason = "join-without-condition";
      } }
    else { r.category = r.translation!.warnings.length ? "semantic" : r.translation!.rules.some(n => n !== "parameters") ? "translated" : "placeholders"; r.reason = r.category; }
  }
  return results;
}
export interface SchemaResult { object: SchemaObject; error?: PgError; unsupported?: string[] }
export async function installSchema(pg: PgInstance, objects: SchemaObject[]): Promise<SchemaResult[]> {
  // DDL is executed on this empty disposable cluster, separately from application PREPAREs.
  let sql = "\\set VERBOSITY verbose\n", line = 2; const ends = new Map<number, number>();
  const results: SchemaResult[] = objects.map(object => ({ object, ...(object.unsupported.length ? { unsupported: object.unsupported } : {}) }));
  for (let i = 0; i < objects.length; i++) if (!objects[i].unsupported.length) {
    const command = objects[i].sql + "\n;\n", lines = command.split("\n").length - 1;
    ends.set(line + lines - 1, i); sql += command; line += lines;
  }
  sql += "\\echo OMEM_SCHEMA_COMPLETE\n";
  const out = await pg.psql(sql);
  if (!out.stdout.includes("OMEM_SCHEMA_COMPLETE")) throw new Error("检查结构安装未完成");
  const records = [...out.stderr.matchAll(/^psql:.*?:(\d+): ERROR:\s+([0-9A-Z]{5}): ([\s\S]*?)(?=^psql:|$(?![\s\S]))/gm)];
  for (const m of records) { const index = ends.get(Number(m[1])); if (index === undefined) throw new Error("表结构错误无法对回对象"); results[index].error = { code: m[2], message: m[3].trim() }; }
  if ((out.stderr.match(/ERROR:/g) ?? []).length !== records.length) throw new Error(`表结构安装有未识别报错：${out.stderr}`);
  return results;
}
const label: Record<Category, string> = { placeholders: "通过：只换占位符", translated: "通过：翻译规则", semantic: "通过：语义需复核", script: "运行脚本实执行", historical: "历史迁移（基线替代）", unsupported: "翻译层拒绝", "pg-error": "PostgreSQL 报错", "out-of-scope": "本轮范围外", "sqlite-only": "SQLite 专用（单独计数）" };
const escape = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ").replaceAll("\r", "");
const files = (results: Result[]) => new Set(results.map(r => r.entry.file)).size;
export interface FullReport { version: string; date: string; results: Result[]; schema: CheckSchema; schemaResults: SchemaResult[]; recording?: { coverage: RecordingCoverage; results: Result[] }; jsonb?: { columns: number; before: number; after: number; gained: number; lost: number; schemaErrors: number; results: Result[]; schemaResults: SchemaResult[] }; durationMs: number }
export function renderReport(report: FullReport): string {
  const { results, schema } = report;
  const categories = Object.keys(label) as Category[], passes = results.filter(r => ["placeholders", "translated", "semantic"].includes(r.category));
  const candidates = results.filter(r => r.candidate), eligible = candidates.filter(r => !["out-of-scope", "sqlite-only", "historical"].includes(r.category));
  const cp = eligible.filter(r => passes.includes(r));
  const lines = ["# PostgreSQL SQL 预编译实测", "", `检查日期：${report.date}（UTC）；${report.version}。用时 ${(report.durationMs / 1000).toFixed(1)} 秒。普通 DML 在新建临时实例中 PREPARE；运行脚本在隔离 schema 真正执行并清理。服务仍只跑 SQLite。`, "",
    `本轮共 ${results.length} 个清单执行点。通过 ${passes.length} 个，其中 ${passes.filter(r => r.category === "semantic").length} 个需要语义复核。“通过”只表示 PostgreSQL 能分析类型和名字。`, "", "## 总表", "", "| 类别 | 执行点 | 文件数 |", "| --- | ---: | ---: |"];
  for (const category of categories) { const group = results.filter(r => r.category === category); lines.push(`| ${label[category]} | ${group.length} | ${files(group)} |`); }
  const firstRound: Record<string, number> = { "type-mismatch": 73, ambiguity: 48, "unsupported-preparation": 198, "incomplete-sql": 26, "missing-column": 4, "missing-table": 6, grouping: 2, "distinct-order": 1, "quoted-alias": 1, "recursive-cte": 1, "reserved-identifier": 2, "update-conflict-mode": 1, "join-without-condition": 2 };
  lines.push("", "## 第一轮与第二轮对照", "",
    "第一轮是 2026-12-05 UTC 的 5,442 个执行点。本分支改前清单已是 5,536 个，原检查器实测 PG 报错 375（DDL/事务 206、歧义 50，类型仍为 73）。清单新增来自合并后的源码；本轮改动没有增加执行点。", "",
    "| 分类 | 第一轮 | 当前静态清单 | 当前去处 |", "| --- | ---: | ---: | --- |");
  for (const [reason, count] of Object.entries(firstRound)) {
    const current = results.filter(r => r.category === "pg-error" && r.reason === reason).length;
    const destination = reason === "unsupported-preparation" ? "历史迁移由基线替代，运行脚本另实执行" : reason === "incomplete-sql" ? "26 个片段进入录制检查" : current ? ACTIONS[reason] : "规则或 SQLite 等价源 SQL 已处理";
    lines.push(`| ${reason} | ${count} | ${current} | ${destination} |`);
  }
  lines.push(`| missing-function（新暴露） | 0 | ${results.filter(r => r.category === "pg-error" && r.reason === "missing-function").length} | JavaScript 注册的查询形状函数，须在应用/驱动函数边界适配 |`,
    `| 翻译拒绝 | 25 | ${results.filter(r => r.category === "unsupported").length} | JSON 路径 8、时间 2、REPLACE 1 已补；SQLite DDL 11 与管理 3 单列历史/专用操作 |`,
    `| 编译通过 | 4265 | ${passes.length} | 含语义待复核：899 → ${passes.filter(r => r.category === "semantic").length} |`,
    `| 历史迁移 | 未单列 | ${results.filter(r => r.category === "historical").length} | 含动态历史初始化，FTS 与触发器定义仍交后续步骤 |`,
    `| 运行脚本实执行 | 未单列 | ${results.filter(r => r.category === "script").length} | 不计为 DML 编译通过 |`);
  if (report.recording) {
    const { coverage, results: recorded } = report.recording;
    const covered = coverage.points.filter(p => p.ids.length), exact = covered.filter(p => p.method !== "skeleton");
    const checked = recorded.filter(r => !["out-of-scope", "sqlite-only", "historical"].includes(r.category));
    const ok = checked.filter(r => ["placeholders", "translated", "semantic", "script"].includes(r.category));
    lines.push("", "## 动态语句录制覆盖", "",
      `非 SQLite 专用动态执行点 ${coverage.points.length}（含历史初始化 ${coverage.historical}）；出现过完整 SQL 的 ${covered.length}，覆盖率 ${(100 * covered.length / coverage.points.length).toFixed(1)}%。调用位置或入口确认 ${exact.length}，同文件骨架估计 ${covered.length - exact.length}。SQLite 专用动态点 ${coverage.sqliteOnly} 单列。`, "",
      `静态片段 ${coverage.fragments.length} 个，已对应完整录制 SQL ${coverage.fragments.filter(p => p.ids.length).length} 个。未覆盖点全部列在 [待补清单](sql-pg-uncovered.md)。`, "",
      `录制比静态清单新增 ${recorded.length} 条不同 SQL；范围内 ${checked.length}，通过 ${ok.length}（${checked.length ? (100 * ok.length / checked.length).toFixed(1) : "0.0"}%）。仅从测试夹具调用、没有应用调用位置的 ${coverage.fixtures} 条不混入应用 SQL 检查。`, "",
      "| 录制新增 SQL 分类 | 条数 |", "| --- | ---: |");
    for (const category of categories) lines.push(`| ${label[category]} | ${recorded.filter(r => r.category === category).length} |`);
    lines.push("", "定位先用直接 SQL 调用的文件和行，再用同文件的 SQL 骨架。入口只确认 db.ts 自己的对应包装函数。骨架估计会合并同文件的相同生成器；完全未知模板只按直接位置确认；转发/对象定义只在祖先调用栈里且没有可匹配骨架时，计为未覆盖。记录的是入口收到的 SQL，不含绑定值，也不代表所有参数组合都执行成功。", "",
      "| 新增 SQL 仍失败的执行位置 | 原因 | 去处 |", "| --- | --- | --- |");
    for (const r of recorded.filter(r => ["pg-error", "unsupported"].includes(r.category))) lines.push(`| ${r.entry.file}:${r.entry.line}（录制 #${r.id}） | ${r.reason} | ${ACTIONS[r.reason] ?? unsupportedAction(r.reason)} |`);
  }
  lines.push("", `“只换占位符”语法候选当前 ${candidates.length} 条（旧清单 3,312 条）；排除 SQLite 专用与历史迁移后 ${eligible.length} 条，实际编译通过 ${cp.length} 条（${(100 * cp.length / eligible.length).toFixed(1)}%），其中 ${cp.filter(r => r.category === "semantic").length} 条带语义提醒。`, "",
    `原“77.4% 可自动翻译”估计为 4,171 / 5,387。本次全部编译通过为 ${passes.length} / ${results.length}（${(100 * passes.length / results.length).toFixed(1)}%）；限定本轮可检查静态 DML 后为 ${passes.length} / ${results.filter(r => ["placeholders", "translated", "semantic", "unsupported", "pg-error"].includes(r.category)).length}。历史迁移、运行脚本和静态片段单列，编译率仍不等同于语义兼容率。`);
  const excluded = new Set(["rowid", "json_each", "json_tree", "fts5", "match", "bm25", "snippet", "highlight", "other-sqlite", "pragma", "attach", "vacuum", "create view", "create trigger"]);
  const fixed = results.filter(r => r.entry.static && ["select", "insert", "update", "delete"].includes(r.entry.kind) && r.entry.sqlite.every(f => !excluded.has(f)));
  const fixedEligible = fixed.filter(r => !["out-of-scope", "sqlite-only", "historical"].includes(r.category));
  const fixedPassed = fixedEligible.filter(r => passes.includes(r));
  lines.push("", `同原固定映射筛选口径（静态 DML，排除 rowid、JSON 展开、FTS 和其他可疑方言）：当前候选 ${fixed.length}，本轮范围内 ${fixedEligible.length}，编译通过 ${fixedPassed.length}，失败 ${fixedEligible.length - fixedPassed.length}。不带现有语义提醒的全部通过语句共 ${passes.filter(r => r.category !== "semantic").length}；提醒按规则保守标记，接入前仍需差分回归。`);
  const candidateFailures = eligible.filter(r => !passes.includes(r));
  lines.push("", "## 只换占位符候选的失败", "", "| 原因 | 条数 | 文件数 | 处理办法 |", "| --- | ---: | ---: | --- |");
  for (const reason of [...new Set(candidateFailures.map(r => r.reason))].sort()) {
    const members = candidateFailures.filter(r => r.reason === reason);
    lines.push(`| ${reason} | ${members.length} | ${files(members)} | ${ACTIONS[reason] ?? unsupportedAction(reason)} |`);
  }
  const dynamic = results.filter(r => !r.entry.static);
  lines.push("", `动态执行点总数 ${dynamic.length}；其中 SQLite 专用 ${dynamic.filter(r => r.category === "sqlite-only").length}，其余 ${dynamic.filter(r => r.category !== "sqlite-only").length}。静态 SQL 片段与动态完整语句可以同属一条执行链，清单不把它们去重。`, "",
    "SQL 片段例子：src/kernel/agent/session/session-cleanup.ts 的 update 把传入的 SET 片段拼入完整 UPDATE；清单同时列出静态片段和动态执行入口。第一轮把这些片段归为 incomplete-sql；第二轮转到录制的完整语句检查，覆盖与未覆盖数见上表。", "");
  for (const category of categories) {
    const group = results.filter(r => r.category === category); if (!group.length) continue;
    lines.push("", `## ${label[category]}`, "", "| 原因 / 规则 | 条数 | 文件数 | 处理办法 |", "| --- | ---: | ---: | --- |");
    const keys = [...new Set(group.flatMap(r => category === "translated" || category === "semantic" ? category === "semantic" ? r.translation!.warnings.map(w => w.rule) : r.translation!.rules.filter(n => n !== "parameters") : category === "unsupported" ? r.translation!.unsupported.map(e => e.code) : [r.reason]))].sort();
    const examples: string[] = [];
    for (const key of keys) {
      const members = group.filter(r => category === "translated" || category === "semantic" ? r.translation!.rules.includes(key) : category === "unsupported" ? r.translation!.unsupported.some(e => e.code === key) : r.reason === key);
      const action = ACTIONS[key] ?? RULES.find(r => r.name === key)?.semantic ?? (category === "unsupported" ? unsupportedAction(key) : category === "out-of-scope" ? "后续按运行阶段/能力适配检查" : "保留此范围和参数映射");
      lines.push(`| ${key} | ${members.length} | ${files(members)} | ${escape(action)} |`);
      examples.push(...members.slice(0, 2).map(r => `\n- ${key}：\`${r.entry.file}:${r.entry.line}\`（#${r.id}）：\`${escape(r.entry.sql.slice(0, 200)).replaceAll('`', '\\`')}\`。${r.error ? `PostgreSQL：\`${escape(r.error.message.split("\n")[0]).replaceAll('`', '\\`')}\`（${r.error.code}）` : category === "unsupported" ? r.translation!.unsupported.find(e => e.code === key)!.message : ""}`));
    }
    lines.push("", ...examples);
    if (category === "semantic" || category === "translated" || category === "unsupported") lines.push("", "同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。");
  }
  lines.push("", "## 检查结构与第 3 步取舍", "", ...schema.notes.map(n => `- ${n}`), "",
    `读取 ${schema.tables.length} 个表的元数据，其中 FTS ${schema.tables.filter(t => t.virtual).length} 个不建表，最终触发器 ${schema.triggers.length} 个由 triggers.sql 另装。正式基线结构对象 ${report.schemaResults.length} 个，安装成功 ${report.schemaResults.filter(r => !r.error && !r.unsupported).length} 个。`, "", "| 安装问题 | 对象 | 处理办法 |", "| --- | --- | --- |");
  for (const r of report.schemaResults.filter(r => r.error || r.unsupported)) lines.push(`| ${escape(r.error?.message ?? r.unsupported!.join(","))} | ${r.object.kind}：${r.object.name} | ${r.error ? ACTIONS[errorKind(r.error)] ?? "正式结构需逐项决定" : "补翻译规则后重新导出"} |`);
  if (report.jsonb) lines.push("", `JSON 列对照：正式结构把 ${report.jsonb.columns} 个 JSON 列定为 jsonb（清单见 scripts/sql-pg-schema.ts 的 isJsonColumn），通过 ${report.jsonb.before}；同一批列改回 text、翻译器不变时通过 ${report.jsonb.after}；改回后新增通过 ${report.jsonb.gained}，减少通过 ${report.jsonb.lost}，结构安装错误 ${report.jsonb.schemaErrors}。翻译器按 columns.json 的列类型处理 jsonb 列，改回 text 的对照只说明类型边界。`);
  if (report.jsonb) {
    const success = (r: Result) => ["placeholders", "translated", "semantic"].includes(r.category);
    const lost = report.jsonb.results.filter((r, n) => !success(r) && success(results[n]));
    lines.push("", "| 改回 text 后减少通过的原因 | 条数 | 处理办法 |", "| --- | ---: | --- |");
    for (const reason of [...new Set(lost.map(r => r.reason))].sort()) lines.push(`| ${reason} | ${lost.filter(r => r.reason === reason).length} | ${ACTIONS[reason] ?? unsupportedAction(reason)} |`);
    lines.push("", "| 改回 text 的结构安装问题 | 对象 |", "| --- | --- |");
    for (const r of report.jsonb.schemaResults.filter(r => r.error || r.unsupported)) lines.push(`| ${escape(r.error?.message.split("\n")[0] ?? r.unsupported!.join(","))} | ${r.object.kind}：${r.object.name} |`);
  }
  lines.push("", "## 规则与兼容函数的选择", "", "| 规则 | 匹配 | 做法 | 语义注意 |", "| --- | --- | --- | --- |");
  for (const r of RULES) lines.push(`| ${r.name} | ${escape(r.match)} | ${escape(r.rewrite)} | ${escape(r.semantic ?? "固定语法映射")} |`);
  lines.push("", "兼容函数见 src/kernel/db/sql-dialect/compat.sql。instr 和 glob 用函数统一匹配算法；json_path/json_scalar/json_kind 支撑 JSON 读边界，json_extract/json_each/json_type/json_valid/json_array_length 用函数处理运行时 JSON 类型和对象/数组形状。json_patch 递归实现 RFC 7396；json_mutate/json_write 处理写路径、中间对象和数组尾部。JSON 写入参数有单独编码槽位，构造/聚合和时间仍用原生表达式。函数没有试图向 PostgreSQL 引入全局动态类型。", "",
    "## 后续接入", "", "PostgreSQL 普通表基线和 80 个 AFTER 触发器已交付。触发器时间、随机键及附件文本提取使用 omem_compat.now_ms、sync_key、json_text。13 组双库契约及扩大后的派生表差分见 sql-triggers-fts-plan.md、sql-pg-diff-report.md。生成 id 对应、JSON 输出类型、TextIndex、正式初始化、启动版本校验和升级脚本继续作为接入前置项；完成后再接 stmt/exec 和驱动。", "",
    "MySQL 方言工作仍预计一到两周；本次 PostgreSQL 编译率不能套用到 MySQL。时间预算先覆盖表结构决定和差分回归，再估接驱动的时间。", "",
    "MySQL 另需占位符、NULL 安全比较、JSON_TABLE、写入冲突和 RETURNING 适配；条件/表达式索引先定生成列方案。同步驱动并不会解决本次暴露的类型与语义差异。动态语句应记录真实生成骨架及参数类型，按输入组合跑，而非把插值当作固定 SQL。", "");
  return lines.join("\n");
}
function unsupportedAction(code: string): string {
  if (code.startsWith("json")) return "补路径/参数类型契约和兼容函数；动态标量按用途决定，需差分回归";
  if (code.startsWith("time")) return "加格式/修饰符规则及 UTC、精度回归";
  if (code.startsWith("replace") || code.startsWith("conflict") || code.startsWith("insert")) return "先决定主键/唯一键和删除重插语义，再改翻译或源冲突写法";
  if (code.startsWith("sqlite")) return "历史 DDL/文件管理保持单列，第 3 步导出正式基线";
  if (code.startsWith("rowid")) return "加按查询作用域的别名解析，核对游标迁入";
  return "按明确的词法/表达式错误补解析规则或改源语句";
}
export async function fullCheck(tools: PgTools, root: string, jsonbExperiment = false, recordingFile?: string): Promise<FullReport> {
  const start = performance.now(), inventory = collectInventory(root);
  return withPostgres(tools, async pg => {
    const db = openDb(join(pg.dir, "fresh.sqlite")); let schema: CheckSchema;
    try { schema = inspectSchema(db); } finally { db.close(); }
    await pg.psql(readFileSync(join(root, "src/kernel/db/sql-dialect/compat.sql"), "utf8"), true);
    const schemaResults = await installSchema(pg, schema.objects);
    // Missing base tables would invalidate the type experiment; don't hide that failure.
    const baseErrors = schemaResults.filter(r => r.object.kind === "table" && (r.error || r.unsupported));
    if (baseErrors.length) throw new Error(`检查表安装失败：${JSON.stringify(baseErrors)}`);
    await pg.psql(readFileSync(join(root, 'schema/postgres/triggers.sql'), 'utf8'), true);
    const results = await checkEntries(pg, inventory.statements, schema, inventory);
    const version = (await pg.psql("select 'PostgreSQL ' || current_setting('server_version');", true)).stdout.trim();
    const report: FullReport = { version, date: new Date().toISOString().slice(0, 10), results, schema, schemaResults, durationMs: 0 };
    if (recordingFile) {
      const queries = readRecording(recordingFile), coverage = recordingCoverage(inventory, queries);
      const checked = await checkEntries(pg, coverage.additional.map(recordedEntry), schema);
      report.recording = { coverage, results: checked };
    }
    if (jsonbExperiment) {
      await pg.psql("create schema omem_jsonb_check;", true);
      pg.useSchema("omem_jsonb_check");
      // The formal structure has the JSON columns as jsonb; the comparison installs them as text.
      const objects = [...schemaObjects(schema, false), ...schema.objects.filter(o => o.kind === "view")];
      const installed = await installSchema(pg, objects), alt = await checkEntries(pg, inventory.statements, schema, inventory);
      const success = (r: Result) => ["placeholders", "translated", "semantic"].includes(r.category);
      report.jsonb = { columns: schema.jsonColumns.length, before: results.filter(success).length, after: alt.filter(success).length,
        gained: alt.filter((r, n) => success(r) && !success(results[n])).length, lost: alt.filter((r, n) => !success(r) && success(results[n])).length,
        schemaErrors: installed.filter(r => r.error || r.unsupported).length, results: alt, schemaResults: installed };
    }
    report.durationMs = performance.now() - start; return report;
  });
}
async function main(args: string[]) {
  const tools = findPostgres();
  if (!tools) { console.error("没找到 PostgreSQL：需要 PATH 上的 initdb / pg_ctl / psql，或设置 OMEM_PG_BIN"); process.exitCode = PG_NOT_FOUND; return; }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const recordAt = args.indexOf("--record");
  if (recordAt >= 0 && !args[recordAt + 1]) throw new Error("--record 需要录制文件路径");
  const report = await fullCheck(tools, root, args.includes("--jsonb"), recordAt >= 0 ? args[recordAt + 1] : undefined);
  writeFileSync(join(root, "docs/v2/kernel/db/sql-pg-report.md"), renderReport(report));
  if (report.recording) {
    const points = [...report.recording.coverage.points, ...report.recording.coverage.fragments].filter(p => !p.ids.length);
    const lines = ["# PostgreSQL 动态 SQL 待补录制", "", "由 node scripts/sql-pg-check.ts --record <文件> 生成。静态片段与动态调用可能属于同一执行链，分开计数。历史初始化由正式基线替代，其他点供补测试或手工核对。", "", "| 文件:行 | 函数 | 类型 | 骨架 |", "| --- | --- | --- | --- |"];
    for (const p of points) lines.push(`| ${p.entry.file}:${p.entry.line} | ${p.entry.function ?? ""} | ${p.entry.static ? "静态片段" : p.entry.origin === "migration" || p.entry.function === "openDb" ? "历史初始化" : "动态"} | ${escape(p.entry.sql).slice(0, 180)} |`);
    writeFileSync(join(root, "docs/v2/kernel/db/sql-pg-uncovered.md"), lines.join("\n") + "\n");
  }
  const jsonAt = args.indexOf("--json"); if (jsonAt >= 0) { if (!args[jsonAt + 1]) throw new Error("--json 需要路径"); writeFileSync(args[jsonAt + 1], JSON.stringify(report, null, 2)); }
  console.log(JSON.stringify({ version: report.version, date: report.date, durationMs: report.durationMs, total: report.results.length, categories: Object.fromEntries(Object.keys(label).map(c => [c, report.results.filter(r => r.category === c).length])), recording: report.recording ? { dynamic: report.recording.coverage.points.length, covered: report.recording.coverage.points.filter(p => p.ids.length).length, additional: report.recording.results.length, categories: Object.fromEntries(Object.keys(label).map(c => [c, report.recording!.results.filter(r => r.category === c).length])) } : undefined, jsonb: report.jsonb ? { columns: report.jsonb.columns, before: report.jsonb.before, after: report.jsonb.after, gained: report.jsonb.gained, lost: report.jsonb.lost, schemaErrors: report.jsonb.schemaErrors } : undefined }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
