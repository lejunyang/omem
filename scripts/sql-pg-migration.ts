/**
 * PostgreSQL upgrade script for one SQLite migration: `node scripts/sql-pg-migration.ts <version>` writes
 * schema/postgres/migrations/<version>.sql. A new PostgreSQL database installs the regenerated baseline;
 * an existing one runs these scripts in order (`omem setup database --migrate`, also from upgrade).
 *
 * Structure comes from comparing the generated PostgreSQL objects of two fresh SQLite files, one migrated
 * through version-1 and one through version (the same generator as baseline.sql), so the result matches the
 * next baseline. Data statements of the migration go through the translation layer. What cannot be derived
 * (a table whose existing columns changed, a dropped foreign key, a changed trigger, an untranslatable
 * statement) is written as a TODO, with a statement that fails until someone writes it by hand.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { migrations, openDb } from "../src/core/db.ts";
import { translate } from "../src/core/sql-dialect/index.ts";
import { tokenize, isCode, word } from "../src/core/sql-dialect/lexer.ts";
import { migrationName, POSTGRES_FIRST_VERSION } from "../src/core/sql-driver/schema.ts";
import { inspectSchema, type CheckSchema, type SchemaObject } from "./sql-pg-schema.ts";
import { splitStatements } from "./sql-pg-check.ts";

function schemaThrough(version: number): CheckSchema {
  const dir = mkdtempSync(join(tmpdir(), "omem-pg-migration-"));
  try {
    const db = openDb(join(dir, "fresh.sqlite"), { through: version });
    try { return inspectSchema(db); } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** Top-level comma-separated parts of `create table "t" (...)`. */
function tableParts(sql: string): string[] {
  const open = sql.indexOf("("), parts: string[] = [];
  let depth = 0, start = open + 1, quote = "";
  for (let i = open + 1; i < sql.length; i++) {
    const c = sql[i];
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") { if (depth-- === 0) { parts.push(sql.slice(start, i)); break; } }
    else if (c === "," && depth === 0) { parts.push(sql.slice(start, i)); start = i + 1; }
  }
  return parts.map(p => p.trim());
}
const DATA = new Set(["insert", "update", "delete", "replace", "with"]);

export function generateMigration(version: number): { sql: string; manual: string[] } {
  if (version < 1 || version > migrations.length) throw new Error(`没有第 ${version} 版 SQLite 迁移（现在共 ${migrations.length} 版）`);
  const before = schemaThrough(version - 1), after = schemaThrough(version);
  const key = (o: SchemaObject) => `${o.kind}:${o.kind === "foreign-key" ? o.sql : o.name}`;
  const old = new Map(before.objects.map(o => [key(o), o])), now = new Map(after.objects.map(o => [key(o), o]));
  const manual: string[] = [], dropViews: string[] = [], create: string[] = [], alter: string[] = [], indexes: string[] = [], views: string[] = [], keys: string[] = [], dropTables: string[] = [];
  for (const [k, o] of old) {
    const next = now.get(k);
    if (next && next.sql === o.sql) continue;
    if (o.kind === "view") dropViews.push(`drop view if exists "${o.name}"`);
    else if (o.kind === "index") indexes.push(`drop index if exists "${o.name}"`);
    else if (o.kind === "foreign-key" && !next) manual.push(`去掉的外键：${o.sql}（约束名要在库里查）`);
    else if (o.kind === "table" && !next) dropTables.push(`drop table if exists "${o.name}"`);
    else if (o.kind === "table" && next) {
      const was = tableParts(o.sql), is = tableParts(next.sql);
      const added = is.filter(p => !was.includes(p));
      if (was.every(p => is.includes(p)) && added.every(p => p.startsWith('"'))) for (const p of added) alter.push(`alter table "${o.name}" add column ${p}`);
      else manual.push(`表 ${o.name} 的已有列或约束变了：\n--   旧：${o.sql}\n--   新：${next.sql}`);
    }
  }
  for (const [k, o] of now) {
    const was = old.get(k);
    if (was && was.sql === o.sql) continue;
    if (o.unsupported.length) { manual.push(`${o.kind} ${o.name} 翻译不了（${o.unsupported.join("、")}）`); continue; }
    if (o.kind === "table") { if (!was) create.push(o.sql); }
    else if (o.kind === "index") indexes.push(o.sql);
    else if (o.kind === "view") views.push(o.sql);
    else keys.push(o.sql);
  }
  const triggers = (s: CheckSchema) => new Map(s.deferred.filter(d => s.triggers.includes(d.name)).map(d => [d.name, d.sql]));
  const oldTriggers = triggers(before), newTriggers = triggers(after);
  for (const name of new Set([...oldTriggers.keys(), ...newTriggers.keys()]))
    if (oldTriggers.get(name) !== newTriggers.get(name)) manual.push(`SQLite 触发器 ${name} ${!newTriggers.has(name) ? "删掉了" : !oldTriggers.has(name) ? "是新加的" : "变了"}：PostgreSQL 版在 scripts/sql-pg-triggers.ts 的手写源里改，这里写对应的 create/drop`);
  const data: string[] = [];
  for (const statement of splitStatements(migrations[version - 1])) {
    const first = word(tokenize(statement).tokens.filter(isCode)[0]);
    if (!DATA.has(first)) continue;
    const result = translate(statement, "postgres", { tables: after.tables });
    if (result.unsupported.length) manual.push(`数据语句翻译不了（${result.unsupported.map(u => u.code).join("、")}）：${statement.trim().replace(/\s+/g, " ").slice(0, 300)}`);
    else data.push(result.sql.trim());
  }
  const section = (title: string, list: string[]) => list.length ? `\n-- ${title}\n${list.map(s => `${s};\n`).join("")}` : "";
  const header = `-- 由 node scripts/sql-pg-migration.ts ${version} 生成：SQLite 迁移第 ${version} 版的 PostgreSQL 升级脚本。\n-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 ${version}。\n`;
  const todo = manual.length ? `\n-- TODO（手写，写完删掉下面这条会失败的语句）：\n${manual.map(m => `--   ${m}`).join("\n")}\ndo $$ begin raise exception '第 ${version} 版升级脚本还有没手写完的部分'; end $$;\n` : "";
  return { sql: header + todo + section("删掉的视图", dropViews) + section("新表", create) + section("新列", alter) + section("数据", data)
    + section("索引", indexes) + section("外键", keys) + section("视图", views) + section("删掉的表", dropTables), manual };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const versions = process.argv.slice(2).map(Number);
  if (!versions.length || versions.some(v => !Number.isInteger(v) || v <= POSTGRES_FIRST_VERSION)) {
    console.error(`用法：node scripts/sql-pg-migration.ts <版本>…（大于 ${POSTGRES_FIRST_VERSION} 的 SQLite 迁移序号；现在共 ${migrations.length} 版）`);
    process.exit(2);
  }
  let incomplete = false;
  for (const version of versions) {
    const { sql, manual } = generateMigration(version);
    const file = join(root, "schema/postgres/migrations", migrationName(version));
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, sql);
    console.log(`${manual.length ? "需要手写" : "已生成"} ${file}${manual.length ? `：${manual.length} 处 TODO` : ""}`);
    incomplete ||= manual.length > 0;
  }
  console.log("另外重新生成基线：node scripts/sql-pg-schema.ts");
  if (incomplete) process.exitCode = 1;
}
