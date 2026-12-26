import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isUtf8 } from "node:buffer";
import type { Config } from "../../../core/config.ts";
import { mysqlRows, sqlDriverDb, tx, type Db } from "../../../core/db.ts";
import { mysqlDriver } from "./open.ts";
import { initMysql, mysqlTriggers, mysqlVersion } from "./mysql-schema.ts";
import { mysqlTextTables } from "./mysql-text.ts";
import { requiredVersion, schemaDir } from "./schema.ts";
import type { WireValue } from "./types.ts";
import { cursorOf, ImportError, ImportStopped, INIT_SEED, jsonProblem, keyText, META, q, readBatch,
  type ImportTarget, type Meta, type Plan, type TargetColumn } from "./import-sqlite.ts";

type ForeignKey = { child: string; parent: string; fk: string; col: string; ref: string };
type Catalogue = { name: string; jsonColumns?: string[]; jsonText?: string[] };

// SQLite 的 TEXT 读成字符串时已经替换了非法字节。先按 BLOB 取出，按码点算 varchar 长度。
async function preflight(src: Db, plans: Plan[], signal?: AbortSignal) {
  const problems: string[] = [];
  for (const plan of plans) {
    const text = plan.columns.flatMap(({ target }, i) => target.maxLength === undefined ? [] : [{ target, i }]);
    if (!text.length) continue;
    let cursor: unknown[] | null = null;
    for (;;) {
      if (signal?.aborted) throw new ImportStopped();
      const rows = readBatch(src, plan, cursor, 500, true);
      for (const row of rows) for (const { target, i } of text) {
        const bytes = row[`c${i}`] as Uint8Array | null;
        if (bytes === null) continue;
        const report = (message: string) => problems.push(`${plan.table}.${target.name}（${keyText(plan, row)}）${message}`);
        if (!isUtf8(bytes)) { report("UTF-8 非法"); continue; }
        if (bytes.length <= target.maxLength! && !target.jsonBound) continue;
        const value = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString("utf8");
        if (value.length > target.maxLength! && [...value].length > target.maxLength!) report(`超过 ${target.maxLength} 个字符`);
        if (target.jsonBound && jsonProblem(value, false)) report("JSON 非法");
      }
      if (rows.length < 500) break;
      cursor = cursorOf(plan, rows.at(-1)!);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  if (problems.length) throw new ImportError(`以下值写不进 MySQL，尚未搬入数据：\n- ${problems.join("\n- ")}`);
}

export function mysqlTarget(home: string, database: Config["database"]): ImportTarget {
  const driver = mysqlDriver(home, { database }), db = sqlDriverDb(driver);
  const sql = <T = Record<string, unknown>>(query: string, ...args: WireValue[]) => mysqlRows<T>(db, query, args);
  const transaction = (fn: () => Promise<void>) => tx(db, fn, { mode: "deferred" });
  const keys = new Map<string, ForeignKey[]>();
  let copied: string[];
  const version = requiredVersion();
  return {
    name: "MySQL", db, preflight,
    async open() {
      const { version: current } = await mysqlVersion(driver, true);
      const [here] = await sql<{ name: string; id: number }>("select database() name,connection_id() id");
      // information_schema.processlist 会读到别的连接写了一半的文字，偶尔报 3854。
      if ((await sql<{ Id: number; db: string | null }>("show processlist")).some(p => p.db === here.name && p.Id !== here.id)) throw new ImportError("还有别的连接在用这个 MySQL 库，请先停掉连着它的服务或程序");
      if (current !== undefined && current !== version) throw new ImportError(`MySQL 结构版本 ${current}，需要 ${version}`);
      const [progress] = await sql("select 1 from information_schema.tables where table_schema=database() and table_name='omem_import_progress'");
      if (progress) {
        const [saved] = await sql("select detail from omem_import_progress where item=?", META);
        if (saved) return JSON.parse(String(saved.detail)) as Meta;
      }
      if (current === undefined) await initMysql(driver, schemaDir("mysql"), true);
    },
    async shape() {
      const catalogue: Catalogue[] = JSON.parse(readFileSync(join(schemaDir("mysql"), "columns.json"), "utf8"));
      const json = new Map(catalogue.map(t => [t.name, new Set([...(t.jsonColumns ?? []), ...(t.jsonText ?? [])])]));
      const columns = new Map<string, TargetColumn[]>(), primary = new Map<string, string[]>();
      const rows = await sql(`select c.table_name t,c.column_name col,c.data_type typ,c.character_maximum_length len,
        c.is_nullable nullable,c.column_default dflt,c.extra extra_info,c.column_key idx
        from information_schema.columns c join information_schema.tables t using(table_schema,table_name)
        where c.table_schema=database() and t.table_type='BASE TABLE' order by c.table_name,c.ordinal_position`);
      for (const r of rows) {
        const table = String(r.t), name = String(r.col);
        if (!columns.has(table)) columns.set(table, []);
        const udt = r.typ === "bigint" ? "int8" : r.typ === "double" ? "float8" : r.typ === "longblob" ? "bytea" : String(r.typ);
        columns.get(table)!.push({ name, udt, udtSchema: "", nullable: r.nullable === "YES", hasDefault: r.dflt !== null,
          identity: r.extra_info === "auto_increment" ? "auto" : "", generated: /VIRTUAL GENERATED|STORED GENERATED/.test(String(r.extra_info)),
          jsonBound: !!json.get(table)?.has(name), maxLength: udt === "varchar" || udt === "longtext" ? Number(r.len) : undefined });
        if (r.idx === "PRI") primary.set(table, [...primary.get(table) ?? [], name]);
      }
      const fks = await sql<ForeignKey>(`select table_name child,referenced_table_name parent,constraint_name fk,column_name col,
        referenced_column_name ref from information_schema.key_column_usage
        where table_schema=database() and referenced_table_name is not null order by constraint_name,ordinal_position`);
      for (const fk of fks) keys.set(fk.fk, [...keys.get(fk.fk) ?? [], fk]);
      return { columns, keys: primary, fks };
    },
    async prepare(structure, source, saved, restart) {
      copied = structure.order;
      const derived = [...Object.values(mysqlTextTables), "text_df", "omem_mock_revision_keys"];
      if (!saved) for (const table of [...copied, ...derived]) {
        const seed = INIT_SEED[table];
        const where = seed ? `where ${q(seed.column)} <> ?` : "";
        if ((await sql(`select 1 from ${q(table)} ${where} limit 1`, ...(seed?.values ?? []))).length)
          throw new ImportError(`MySQL 库的表 ${table} 里已经有数据，只往空库里搬`);
      }
      await mysqlRows(db, "set session foreign_key_checks=0, sql_mode=concat(@@sql_mode,',NO_AUTO_VALUE_ON_ZERO')");
      // 先撤下版本。已单独执行过 --init 的库、上次停在建触发器中途的库，先移除已装的触发器。
      if (!saved) await transaction(async () => {
        await sql("delete from omem_schema_version");
        await sql("delete from omem_schema_progress where version=0");
        await sql("insert into omem_import_progress(item,state,detail) values (?,'meta',?)", META,
          JSON.stringify({ source, version: { version }, replication: "triggers-deferred", startedAt: new Date().toISOString() }));
        for (const [table, seed] of Object.entries(INIT_SEED)) await sql(`delete from ${q(table)} where ${q(seed.column)}=?`, ...seed.values);
        for (const item of [...copied, ...Object.keys(mysqlTextTables).map(k => "@text:" + k)])
          await sql(`insert into omem_import_progress(item,state,"cursor") values (?,'pending',?)`, item, item.startsWith("@") ? "" : null);
      });
      const installed = new Set((await sql("select trigger_name name from information_schema.triggers where trigger_schema=database()")).map(r => r.name));
      for (const ddl of mysqlTriggers()) {
        const name = ddl.split(/\s+/)[2];
        if (installed.has(name)) await mysqlRows(db, `drop trigger ${q(name)}`);
      }
      if (saved && restart) await transaction(async () => {
        for (const table of [...copied, ...derived]) await sql(`delete from ${q(table)}`);
        await sql(`update omem_import_progress set state='pending',"cursor"=if(item like '@text:%','',null),copied=0,detail='{}' where item<>?`, META);
        await sql("update omem_import_progress set detail=? where item=?", JSON.stringify({ ...saved, source }), META);
      });
      return "triggers-deferred";
    },
    progress: () => sql(`select item,state,"cursor",copied,detail from omem_import_progress where item not like '@%'`),
    async insert(plan, arrays, cursor, detail, rows) {
      const names = plan.columns.map(c => q(c.target.name)).join(",");
      const tuple = "(" + arrays.map(() => "?").join(",") + ")";
      // 一条预编译语句至多 65535 个参数。拆开的写入与游标仍是同一笔事务。
      const step = Math.floor(65535 / arrays.length);
      await transaction(async () => {
        for (let i = 0; i < rows.length; i += step) {
          const batch = rows.slice(i, i + step);
          const values = batch.flatMap((_, j) => arrays.map(a => a[i + j] as WireValue));
          await mysqlRows(db, `insert into ${q(plan.table)}(${names}) values ${batch.map(() => tuple).join(",")}`, values);
        }
        await sql(`update omem_import_progress set state='copying',"cursor"=?,copied=copied+?,detail=? where item=?`, cursor, rows.length, detail, plan.table);
      });
    },
    async done(table, detail) { await sql("update omem_import_progress set state='done',detail=? where item=?", detail, table); },
    async advance(table, _column, floor) {
      // 显式写入的 id 已推动 InnoDB 的计数，SQLite 还记得删掉的最大 id。
      if (floor) await mysqlRows(db, `alter table ${q(table)} auto_increment=${floor + 1}`);
    },
    async analyze() {
      await sql("insert into omem_mock_revision_keys select distinct set_id,revision from mock_set_revisions on duplicate key update revision=omem_mock_revision_keys.revision");
      await mysqlRows(db, "set session foreign_key_checks=1");
      await mysqlRows(db, `analyze table ${copied.map(q).join(",")}`);
    },
    async count(table) { return Number((await sql(`select count(*) n from ${q(table)}`))[0].n); },
    async sample(plan, sent) {
      const cols = plan.columns.map(({ target: c }) => c.udt === "int8" ? `cast(${q(c.name)} as char) as ${q(c.name)}` : q(c.name));
      const key = plan.targetKey.map(i => q(plan.columns[i].target.name)).join(",");
      const tuple = "(" + plan.targetKey.map(() => "?").join(",") + ")";
      return mysqlRows(db, `select ${cols.join(",")} from ${q(plan.table)} where (${key}) in (${sent.map(() => tuple).join(",")})`,
        sent.flatMap(values => plan.targetKey.map(i => values[i] as WireValue)));
    },
    async checkReferences() {
      const problems: string[] = [];
      for (const group of keys.values()) {
        const { child, parent, fk } = group[0];
        const present = group.map(k => `c.${q(k.col)} is not null`).join(" and ");
        const join = group.map(k => `p.${q(k.ref)}=c.${q(k.col)}`).join(" and ");
        const [row] = await sql(`select count(*) n from ${q(child)} c where ${present} and not exists (select 1 from ${q(parent)} p where ${join})`);
        if (row.n) problems.push(`${child}.${fk} 有 ${row.n} 行找不到 ${parent} 中的父行`);
      }
      return problems;
    },
    async finish() {
      for (const ddl of mysqlTriggers()) await mysqlRows(db, ddl);
      return "fulltext-bm25";
    },
    async publish() {
      await transaction(async () => {
        await sql("insert into omem_schema_version values(1,?)", version);
        await sql("delete from omem_import_progress");
      });
    },
    close: () => driver.close(),
  };
}
