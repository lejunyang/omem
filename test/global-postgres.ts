// OMEM_TEST_DATABASE=postgres: one temporary PostgreSQL cluster for the whole run (test/postgres-test-db.ts).
// Runs before global-setup.ts moves TEMP into the run's root, so the Windows initdb template in the system
// temp directory is reused between runs. Unset: nothing happens.
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPostgres, startPostgres } from "../scripts/sql-pg-check.ts";
import { loadConfig } from "../src/core/config.ts";
import { inspectDriver } from "../src/kernel/db/sql-driver/dependencies.ts";
import { postgresDriver } from "../src/kernel/db/sql-driver/open.ts";
import { initPostgres } from "../src/kernel/db/sql-driver/setup.ts";
import type { PostgresDriver } from "../src/kernel/db/sql-driver/index.ts";
import { pgMode, postgresDatabaseConfig, TEMPLATE_DATABASE, type SharedPostgres } from "./postgres-test-db.ts";

/** Four workers, each holding the databases of apps the tests never close, the search read process's lanes and import workers. */
const SETTINGS = ["max_connections = 300", "max_locks_per_transaction = 256", "shared_buffers = '64MB'", "work_mem = '4MB'", "max_wal_size = '512MB'", "log_line_prefix = '%m [%p] %d '"];
/** Tables `--init` writes and the reset leaves alone. */
const VERSION_TABLES = new Set(["omem_schema_version", "omem_schema_migrations"]);

/**
 * What the structure of a database is, to tell a reused database a test changed (created a trigger,
 * dropped a table, rebuilt the full-text index) from one that only has other rows.
 */
export const FINGERPRINT_SQL = `select md5(string_agg(x, ',' order by x)) as fp from (
  select 'r:' || n.nspname || '.' || c.relname || ':' || c.relkind::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'omem_compat')
  union all select 'a:' || c.relname || '.' || a.attname || ':' || a.atttypid::text || ':' || a.attnotnull::text from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p')
  union all select 't:' || t.tgname || ':' || t.tgrelid::regclass::text || ':' || t.tgenabled::text from pg_trigger t where not t.tgisinternal
  union all select 'p:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' || md5(p.prosrc) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'omem_compat')
) s(x)`;

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * `omem_test.reset()` in the template: puts a reused database back to the state `--init` left (rows of the
 * seeded tables, sequence positions) and answers 'ok', or answers 'changed' without touching anything when
 * the structure differs from the template's. Triggers and foreign keys are off while it runs.
 *
 * Deleting from all ~350 tables takes about half a second, so only the tables the cumulative statistics
 * show rows inserted into are emptied (the claimer waits until the last holder's connections are gone,
 * and a backend flushes its statistics as it exits); the seeded tables always are.
 */
async function resetFunction(driver: PostgresDriver): Promise<string> {
  const tables = (await driver.native(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relispartition order by 1`)).map(r => String(r.relname)).filter(t => !VERSION_TABLES.has(t));
  const seeds: string[] = [], seeded: string[] = [];
  for (const table of tables) {
    const rows = (await driver.native(`select json_agg(t)::text as rows from public.${ident(table)} t`))[0].rows as string | null;
    if (!rows) continue;
    const columns = (await driver.native(`select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' order by a.attnum`, [`public.${ident(table)}`])).map(r => ident(String(r.attname))).join(", ");
    seeded.push(table);
    seeds.push(`delete from public.${ident(table)};`, `insert into public.${ident(table)} (${columns}) overriding system value select ${columns} from json_populate_recordset(null::public.${ident(table)}, ${literal(rows)}::json);`);
  }
  // Each sequence back to where the template has it: (name, last_value or null, start_value).
  const sequences = (await driver.native(`select sequencename, last_value, start_value from pg_sequences where schemaname = 'public' order by 1`))
    .map(s => `(${literal(String(s.sequencename))}, ${s.last_value === null ? "null::bigint" : `${s.last_value}::bigint`}, ${s.start_value}::bigint)`);
  const fingerprint = String((await driver.native(FINGERPRINT_SQL))[0].fp);
  const skip = [...VERSION_TABLES, ...seeded].map(literal).join(", ");
  return `create schema omem_test;
create function omem_test.reset() returns text language plpgsql as $reset$
declare fp_now text; rec record;
begin
  fp_now := (${FINGERPRINT_SQL});
  if fp_now is distinct from ${literal(fingerprint)} then return 'changed'; end if;
  perform set_config('session_replication_role', 'replica', true);
  for rec in select relname from pg_stat_user_tables where schemaname = 'public' and n_tup_ins > 0 and relname not in (${skip}) loop
    execute format('delete from public.%I', rec.relname);
  end loop;
  ${seeds.join("\n  ")}
  ${sequences.length ? `for rec in select s.name, s.last, s.start from (values ${sequences.join(", ")}) s(name, last, start) join pg_sequences p on p.schemaname = 'public' and p.sequencename = s.name where p.last_value is distinct from s.last loop
    perform setval(format('public.%I', rec.name), coalesce(rec.last, rec.start), rec.last is not null);
  end loop;` : ""}
  perform set_config('session_replication_role', 'origin', true);
  return 'ok';
end
$reset$;`;
}

export default async function setup() {
  if (!pgMode) return;
  const tools = findPostgres();
  if (!tools) throw new Error("OMEM_TEST_DATABASE=postgres：PATH 或 OMEM_PG_BIN 里没有 initdb / pg_ctl / psql");
  const driverDir = process.env.OMEM_SQL_DRIVER_DIR;
  if (!driverDir || !inspectDriver(driverDir).ready) throw new Error("OMEM_TEST_DATABASE=postgres：设置 OMEM_SQL_DRIVER_DIR 指向已安装的驱动目录（omem setup database --install-driver）");
  const started = Date.now();
  const pg = await startPostgres(tools, { settings: SETTINGS });
  try {
    const { host, port, user, password } = pg.connection;
    if (password) process.env.OMEM_POSTGRES_PASSWORD = password;
    const shared: SharedPostgres = { host, ...(port ? { port } : {}), user, template: TEMPLATE_DATABASE, psql: tools.psql };
    await pg.psql(`create database ${TEMPLATE_DATABASE}`, true);
    // The same installation as `omem setup database --init`, with testApp()'s settings (no embeddings).
    const home = mkdtempSync(join(tmpdir(), "omem-pg-template-home-"));
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify({ database: postgresDatabaseConfig(TEMPLATE_DATABASE, shared) }));
      await initPostgres(loadConfig(home), home);
      const driver = postgresDriver(home, loadConfig(home));
      try { await driver.nativeScript(await resetFunction(driver)); } finally { await driver.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); }
    // Nobody connects to the template afterwards, so CREATE DATABASE … TEMPLATE never finds it in use.
    await pg.psql(`alter database ${TEMPLATE_DATABASE} with is_template true allow_connections false`, true);
    // Forked workers inherit these.
    process.env.OMEM_TEST_PG = JSON.stringify(shared);
    console.log(`[PostgreSQL] 测试共用临时集群 ${host}${port ? `:${port}` : ""}，模板库 ${TEMPLATE_DATABASE}，准备用了 ${Math.round((Date.now() - started) / 1000)} 秒`);
  } catch (error) { pg.stop(); throw error; }
  return () => {
    // OMEM_TEST_PG_LOG=<file>: keep the server's log (each failed statement with its message) for sorting out failures.
    if (process.env.OMEM_TEST_PG_LOG) try { copyFileSync(join(pg.dir, "server.log"), process.env.OMEM_TEST_PG_LOG); } catch { /* no log */ }
    pg.stop();
  };
}
