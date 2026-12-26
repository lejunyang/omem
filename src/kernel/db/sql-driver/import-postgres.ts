import type { SqlRow } from "../sync.ts";
import type { SQLOutputValue } from "node:sqlite";
import { sqlDriverDb } from "../../../core/db.ts";
import { postgresOptions } from "./config.ts";
import { driverDirectory, driverRequire } from "./dependencies.ts";
import { postgresDriver } from "./open.ts";
import { IMPORT_PROGRESS_TABLE, readSchemaState, requiredVersion, SCHEMA_TABLE, INIT_COMMAND } from "./schema.ts";
import { convertValue, ImportError, INIT_SEED, keyText, mentions, META, q, type ImportTarget, type Plan, type TargetColumn, type Structure, type Meta, type ImportReport } from "./import-sqlite.ts";
import type { Config } from "../../../core/config.ts";

type PgResult = { rows: Record<string, unknown>[]; rowCount: number | null };
type PgClient = {
  connect(): Promise<void>; end(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<PgResult>;
  on(event: string, listener: (error: unknown) => void): void;
};

/** The driver's own asynchronous client: values come back as text, except bytea as bytes. */
async function connect(home: string, database: Config["database"]): Promise<PgClient> {
  const { connection } = postgresOptions(database, home);
  const pg = driverRequire(driverDirectory(home))("pg") as { Client: new (config: unknown) => PgClient; types: { getTypeParser(oid: number, format?: string): (value: string) => unknown } };
  const bytea = pg.types.getTypeParser(17);
  const types = { getTypeParser: (oid: number) => oid === 17 ? bytea : (value: string) => value };
  const client = new pg.Client({ ...connection, types, connectionTimeoutMillis: connection.connectionTimeoutMillis ?? 5000 });
  // A broken connection fails the next query; the import is resumable from its last committed batch.
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** A batch PostgreSQL refused: find the first row and column it refuses and say which (no values). */
async function explainFailure(client: PgClient, plan: Plan, rows: SqlRow[], error: unknown): Promise<never> {
  const message = (error as Error).message ?? String(error);
  const code = (error as { code?: string }).code;
  // A connection that broke, a timeout or a lock wait is not the data's fault: the next run continues.
  if (!code || /^(08|40|53|55|57)/.test(code)) throw error;
  for (const row of rows) for (const [i, c] of plan.columns.entries()) {
    const value = convertValue(row[`c${i}`] as SQLOutputValue, c.target);
    if (value === null) continue;
    try { await client.query(`select $1::${q(c.target.udtSchema)}.${q(c.target.udt)} as v`, [value]); }
    catch (cast) {
      throw new ImportError(`表 ${plan.table} 的一行（${keyText(plan, row)}）列 ${c.target.name} 的值写不进 PostgreSQL 的 ${c.target.udt}：${(cast as Error).message}`);
    }
  }
  // Every value casts on its own: an index expression, a constraint or a trigger refuses a row. Find which.
  await client.query("begin");
  try {
    for (const row of rows) {
      await client.query("savepoint one_row");
      try { await client.query(insertSql(plan).rows, plan.columns.map((c, i) => [convertValue(row[`c${i}`] as SQLOutputValue, c.target)])); }
      catch (refused) {
        throw new ImportError(`表 ${plan.table} 的一行（${keyText(plan, row)}）写不进 PostgreSQL（${(refused as { code?: string }).code ?? code}）：${(refused as Error).message}；各列的值单独都能转成目标类型，拒绝它的是表达式索引、约束或触发器`);
      }
      await client.query("release savepoint one_row");
    }
  } finally { await client.query("rollback").catch(() => {}); }
  throw new ImportError(`表 ${plan.table} 的一批写不进 PostgreSQL（${code}）：${message}`);
}

async function targetShape(client: PgClient) {
  const columns = new Map<string, TargetColumn[]>();
  const rows = (await client.query(`select c.table_name, c.column_name, c.udt_schema, c.udt_name, c.is_nullable, c.column_default, c.is_identity, c.identity_generation, c.is_generated
    from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = current_schema() and t.table_type = 'BASE TABLE' order by c.table_name, c.ordinal_position`)).rows;
  for (const r of rows) {
    const table = String(r.table_name);
    if (table === IMPORT_PROGRESS_TABLE) continue;
    let list = columns.get(table);
    if (!list) columns.set(table, list = []);
    list.push({ name: String(r.column_name), udt: String(r.udt_name), udtSchema: String(r.udt_schema), nullable: r.is_nullable === "YES", hasDefault: r.column_default !== null,
      identity: r.is_identity === "YES" ? String(r.identity_generation) : "", generated: r.is_generated === "ALWAYS", jsonBound: false });
  }
  // Columns a JSON expression index (or index predicate) reads: PostgreSQL casts them to jsonb on every write.
  for (const r of (await client.query(`select c.relname as table_name, concat_ws(' ', pg_get_expr(i.indexprs, i.indrelid), pg_get_expr(i.indpred, i.indrelid)) as expr
      from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid = i.indrelid
      where c.relnamespace = current_schema()::regnamespace and (i.indexprs is not null or i.indpred is not null)`)).rows) {
    const expr = String(r.expr);
    if (!/json/i.test(expr)) continue;
    for (const column of columns.get(String(r.table_name)) ?? []) if (mentions(expr, column.name)) column.jsonBound = true;
  }
  const keys = new Map<string, string[]>();
  for (const r of (await client.query(`select tc.table_name, kcu.column_name from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu on kcu.constraint_schema = tc.constraint_schema and kcu.constraint_name = tc.constraint_name and kcu.table_name = tc.table_name
      where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = current_schema() order by tc.table_name, kcu.ordinal_position`)).rows) {
    const table = String(r.table_name);
    keys.set(table, [...keys.get(table) ?? [], String(r.column_name)]);
  }
  const fks = (await client.query(`select c.relname as child, p.relname as parent from pg_catalog.pg_constraint k
      join pg_catalog.pg_class c on c.oid = k.conrelid join pg_catalog.pg_class p on p.oid = k.confrelid
      where k.contype = 'f' and k.connamespace = current_schema()::regnamespace`)).rows.map(r => ({ child: String(r.child), parent: String(r.parent) }));
  return { columns, keys, fks };
}

/** Fresh start: refuse anything but an `--init` database, keep the version row aside, empty the seeded tables. */
async function startImport(client: PgClient, structure: Structure, identity: Meta["source"], replication: Meta["replication"]) {
  for (const table of structure.order) {
    const seed = INIT_SEED[table];
    const rows = seed
      ? Number((await client.query(`select count(*) as n from ${q(table)} where ${q(seed.column)} <> all($1::text[])`, [seed.values])).rows[0].n)
      : (await client.query(`select 1 from ${q(table)} limit 1`)).rows.length;
    if (rows) throw new ImportError(`PostgreSQL 库的表 ${table} 里已经有数据；只往刚 ${INIT_COMMAND} 的空库里搬`);
  }
  await client.query("begin");
  try {
    await client.query(`create table ${IMPORT_PROGRESS_TABLE} (item text primary key, state text not null, cursor text, copied bigint not null default 0, detail text not null default '{}', updated_at text not null)`);
    const version = (await client.query(`select * from ${SCHEMA_TABLE} where singleton = 1`)).rows[0];
    const meta: Meta = { source: identity, version, replication, startedAt: new Date().toISOString() };
    await client.query(`insert into ${IMPORT_PROGRESS_TABLE}(item, state, detail, updated_at) values ($1, 'meta', $2, $3)`, [META, JSON.stringify(meta), meta.startedAt]);
    await client.query(`insert into ${IMPORT_PROGRESS_TABLE}(item, state, updated_at) select unnest($1::text[]), 'pending', $2`, [structure.order, meta.startedAt]);
    for (const [table, seed] of Object.entries(INIT_SEED)) if (structure.order.includes(table)) await client.query(`delete from ${q(table)} where ${q(seed.column)} = any($1::text[])`, [seed.values]);
    // Without the version row the service and --migrate refuse the database until the import finishes.
    await client.query(`delete from ${SCHEMA_TABLE}`);
    await client.query("commit");
  } catch (error) { await client.query("rollback").catch(() => {}); throw error; }
}

async function restartImport(client: PgClient, structure: Structure, identity: Meta["source"], saved: Meta) {
  await client.query("begin");
  try {
    await client.query(`truncate ${structure.order.map(q).join(", ")}`);
    await client.query(`delete from ${IMPORT_PROGRESS_TABLE} where item <> $1`, [META]);
    await client.query(`insert into ${IMPORT_PROGRESS_TABLE}(item, state, updated_at) select unnest($1::text[]), 'pending', $2`, [structure.order, new Date().toISOString()]);
    await client.query(`update ${IMPORT_PROGRESS_TABLE} set detail = $1 where item = $2`, [JSON.stringify({ ...saved, source: identity }), META]);
    await client.query("commit");
  } catch (error) { await client.query("rollback").catch(() => {}); throw error; }
}

/**
 * The copy checked out: the version row comes back, the progress table goes, and the full-text index
 * starts over as a fresh build (the copied tables hold no PostgreSQL index rows). Returns its ranking.
 */
async function finishImport(client: PgClient, tables: string[], replication: ImportReport["replication"]): Promise<string | null> {
  const meta = JSON.parse(String((await client.query(`select detail from ${IMPORT_PROGRESS_TABLE} where item = $1`, [META])).rows[0].detail)) as Meta;
  await client.query("begin");
  try {
    if (replication === "triggers-disabled") for (const table of tables) await client.query(`alter table ${q(table)} enable trigger user`);
    const v = meta.version;
    await client.query(`insert into ${SCHEMA_TABLE}(singleton, dialect, version, baseline_version, baseline_sha256, installed_at, updated_at) values (1, $1, $2, $3, $4, $5, $6)`,
      [v.dialect, v.version, v.baseline_version, v.baseline_sha256, v.installed_at, new Date().toISOString()]);
    let ranking: string | null = null;
    if ((await client.query("select to_regclass('text_index_state') is not null as present")).rows[0].present === "t") {
      const row = (await client.query("select coalesce(building, active) as ranking from text_index_state where singleton = 1")).rows[0];
      ranking = row ? (row.ranking as string | null) : null;
      // Queries see no index until the build completes (the service's own rule for a first build).
      if (ranking) await client.query("update text_index_state set active = null, building = $1, kind = 'chunk', cursor = '' where singleton = 1", [ranking]);
    }
    await client.query(`drop table ${IMPORT_PROGRESS_TABLE}`);
    await client.query("commit");
    return ranking;
  } catch (error) { await client.query("rollback").catch(() => {}); throw error; }
}

function insertSql(plan: Plan) {
  const { table: name, columns } = plan;
  const always = columns.some(c => c.target.identity === "ALWAYS");
  const n = columns.length;
  const rows = `insert into ${q(name)} (${columns.map(c => q(c.target.name)).join(", ")})${always ? " overriding system value" : ""}
      select * from unnest(${columns.map((c, i) => `$${i + 1}::${q(c.target.udtSchema)}.${q(c.target.udt)}[]`).join(", ")})`;
  const insert = `with ins as (${rows})
      update ${IMPORT_PROGRESS_TABLE} set state = 'copying', cursor = $${n + 1}, copied = copied + $${n + 2}, detail = $${n + 3}, updated_at = $${n + 4} where item = $${n + 5}`;
  return { insert, rows };
}

export function postgresTarget(home: string, database: Config["database"]): ImportTarget {
  const driver = postgresDriver(home, { database });
  let client: PgClient;
  const inserts = new Map<Plan, string>();
  return {
    name: "PostgreSQL", db: sqlDriverDb(driver),
    async open() {
      client = await connect(home, database);
      const others = Number((await client.query("select count(*) as n from pg_catalog.pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'")).rows[0].n);
      if (others) throw new ImportError(`还有 ${others} 个别的连接在用这个 PostgreSQL 库；停掉连着它的 omem 服务或其他程序再搬`);
      const state = await readSchemaState(driver);
      const required = requiredVersion();
      if (state.kind === "empty") throw new ImportError(`PostgreSQL 库是空的：先运行 ${INIT_COMMAND}`);
      if (state.kind === "foreign") throw new ImportError(`PostgreSQL 库里有 ${state.tables} 张表，但不是 omem 初始化的；换一个库，${INIT_COMMAND} 之后再搬`);
      if (state.kind === "versioned" && state.version !== required) throw new ImportError(`PostgreSQL 库的结构版本是 ${state.version}，这一版 omem 需要 ${required}；先 omem setup database --migrate，或换一个新初始化的库`);
      if (state.kind === "importing") {
        const meta = (await client.query(`select detail from ${IMPORT_PROGRESS_TABLE} where item = $1`, [META])).rows[0];
        if (!meta) throw new ImportError(`${IMPORT_PROGRESS_TABLE} 缺少记录；删掉这个库重新 ${INIT_COMMAND} 再搬`);
        return JSON.parse(String(meta.detail)) as Meta;
      }
    },
    shape: () => targetShape(client),
    async prepare(structure, identity, saved, restart, log) {
      let replication: Meta["replication"] = "replica";
      try { await client.query("set session_replication_role = replica"); }
      catch (error) {
        if ((error as { code?: string }).code !== "42501") throw error;
        replication = "triggers-disabled";
      }
      await client.query("set synchronous_commit = off");
      if (!saved) await startImport(client, structure, identity, replication);
      else {
        if (restart) await restartImport(client, structure, identity, saved);
        replication = saved.replication;
      }
      if (replication === "triggers-disabled") {
        log("这个账号不能设 session_replication_role：改为临时停用各表的触发器（外键仍检查，按外键顺序搬）");
        for (const table of structure.order) await client.query(`alter table ${q(table)} disable trigger user`);
      }
      return replication;
    },
    async progress() {
      return (await client.query(`select item, state, cursor, copied, detail from ${IMPORT_PROGRESS_TABLE} where item <> $1`, [META])).rows;
    },
    async insert(plan, arrays, next, detail, rows) {
      let sql = inserts.get(plan);
      if (!sql) inserts.set(plan, sql = insertSql(plan).insert);
      try { await client.query(sql, [...arrays, next, rows.length, detail, new Date().toISOString(), plan.table]); }
      catch (error) { await explainFailure(client, plan, rows, error); }
    },
    async done(table, detail) {
      await client.query(`update ${IMPORT_PROGRESS_TABLE} set state = 'done', detail = $1, updated_at = $2 where item = $3`, [detail, new Date().toISOString(), table]);
    },
    async advance(table, column, floor) {
      await client.query(`select setval(pg_get_serial_sequence($1, $2), greatest(coalesce(max(${q(column)}), 0), $3::bigint) + 1, false) from ${q(table)}`, [q(table), column, floor]);
    },
    async analyze() { await client.query("analyze"); },
    async count(table) { return Number((await client.query(`select count(*) as n from ${q(table)}`)).rows[0].n); },
    async sample(plan, sent) {
      const keyColumns = plan.targetKey.map(i => plan.columns[i]);
      const join = keyColumns.map((c, n) => `t.${q(c.target.name)} = k.k${n}`).join(" and ");
      const found = await client.query(`select ${plan.columns.map(c => `t.${q(c.target.name)}`).join(", ")} from ${q(plan.table)} t
        join unnest(${keyColumns.map((c, n) => `$${n + 1}::${q(c.target.udtSchema)}.${q(c.target.udt)}[]`).join(", ")}) as k(${keyColumns.map((_, n) => `k${n}`).join(", ")}) on ${join}`,
        plan.targetKey.map(i => sent.map(values => values[i])));
      return found.rows;
    },
    finish: (tables, replication) => finishImport(client, tables, replication),
    async close() { await driver.close(); await client?.end().catch(() => {}); },
  };
}
