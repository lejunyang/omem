import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  all, BASELINE_VERSION, dbTurn, exec, iterate, one, openDb, openSqliteFile, run,
  SCHEMA_VERSION, sqliteExec, sqliteOne, sqliteUpgradeMessage, stmt, tx, type Db, type SqlRow,
} from "../../core/db.ts";
import type { PullSelection } from "./pull-transfer.ts";
import type { RecordWriter } from "./secure/records.ts";

import { providerDeviceTables } from "../../context/items/provider-schema.ts";

// Older SSH hosts use the original mapping table. Exclude both names.
const snapshotProviderTables = providerDeviceTables.flatMap(t => t === "external_item_links" ? [t, "item_provider_links"] : [t]);

// Device-local state is excluded by both the SSH export and the encrypted peer stream.
const privateTables = [
  "incidents", "holiday_days", "holiday_fetches", "cloud_tool_usage", "model_sends",
  "injection_renders", "injection_uses", "script_checks", "api_tokens", "cli_logins",
  "kv", "lark_cursors", "pull_aliases", "pulled_repositories", "lark_meetings",
  "lark_meeting_lines", "shares", "session_cleanup", "remote_recordings", "lark_doc_subscriptions",
  "platform_watches", "flow_signals", "item_follow_cursors", "git_commit_cursors", "plugin_deliveries",
  "plugin_events", "plugin_subscriptions", "credential_kinds", "credential_holds", "credential_onboarding",
  "credential_access", "credential_run_grants", "outlet_deliveries", "source_versions", "command_trouble_reports",
  "learned_command_troubles", "command_trouble_proposals", "operation_facts", "sandbox_grants", "situation_guest_asks",
  "situation_escalations", "situation_marks", "plugin_hook_deliveries", "decision_plan_layers", "erasure_held",
  "erasure_prints",
  "omem_module_versions", "auth_sessions", "auth_states", "invites", "login_links", "preview_keys", "remote_grants",
  "peer_grants", "peer_shares", "peer_subscriptions", "peer_aliases", "fed_outbox", "agent_hosts", "rule_run_as",
  "browser_watches", "preview_records", "board_peer_polls", "agent_work_tasks", "item_change_steps",
  "search_uses", "search_candidates", "page_vectors",
  ...snapshotProviderTables,
];

type Table = { name: string; wr: number };
const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const eligible = (t: Table, opts: PullSelection) => {
  if (t.name.startsWith("sqlite_") && t.name !== "sqlite_sequence") return false;
  if (t.name === "vector_log" || t.name === "conversation_sessions") return false;
  if (opts.own && ["credential_kinds", "decision_plan_layers"].includes(t.name)) return true;
  if (privateTables.includes(t.name)) return false;
  // Virtual tables and their shadow tables are rebuilt by the destination text index.
  return !opts.strip || !["chunks", "symbols", "code_refs"].includes(t.name);
};
async function tables(db: Db, selection: PullSelection) {
  const catalog = await all<Table>(db, "select name, wr from pragma_table_list where schema = 'main' and type = 'table' order by name");
  // Imported AUTOINCREMENT rows populate the local sequence table themselves.
  // Restore the original high-water marks only after the last such row.
  return catalog.filter(t => eligible(t, selection)).sort((a, b) => Number(a.name === "sqlite_sequence") - Number(b.name === "sqlite_sequence"));
}

function encode(value: SqlRow[string]) {
  if (value instanceof Uint8Array) return [Buffer.from(value).toString("base64")];
  if (typeof value === "bigint" || typeof value === "number" && !Number.isFinite(value)) throw new Error("快照里的数值超出范围");
  return value;
}
function decode(value: unknown) {
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") return Buffer.from(value[0], "base64");
  if (typeof value === "string" || typeof value === "number" && Number.isFinite(value) || value === null) return value;
  throw new Error("快照里的字段值不合法");
}

async function writeRows(db: Db, out: RecordWriter, name: string, sql: string, since?: string) {
  let keys: string[] | undefined;
  let batch: unknown[][] = [], bytes = 0;
  for await (const row of iterate(db, sql, ...since ? [since] : [])) {
    if (!keys) {
      // These vector columns are rebuilt on this device even for a full restore.
      keys = Object.keys(row).filter(k => k !== "embedding" || !["chunks", "memories", "ask_vectors", "source_findings"].includes(name));
      await out.record("table", name, keys);
    }
    batch.push(keys.map(k => {
      const v = row[k];
      bytes += typeof v === "string" || v instanceof Uint8Array ? v.length : 8;
      return encode(v);
    }));
    if (batch.length >= 256 || bytes > 128 * 1024) {
      await out.record("rows", batch);
      batch = [];
      bytes = 0;
    }
  }
  if (batch.length) await out.record("rows", batch);
}

/** Runs exclusively in the producer process. Hold a single WAL read view only while
 * writing the database records into the local encryption pipeline, never for the network. */
export async function exportDatabase(home: string, opts: PullSelection, out: RecordWriter) {
  const db = openSqliteFile(join(home, "omem.db"), { readOnly: true, timeout: 5000 });
  try {
    return await tx(db, async () => {
      const takenAt = new Date().toISOString();
      const version = (await sqliteOne<{ user_version: number }>(db, "pragma user_version"))!.user_version;
      await out.record("database", version);
      const since = opts.strip && opts.since ? opts.since : undefined;
      // SSH can read an older schema before that host starts the updated service.
      const fields = since ? await all<{ name: string }>(db, "select name from pragma_table_info(?)", "sources") : [];
      const apart = ["visibility_at", "attention_at"].filter(key => fields.some(f => f.name === key));
      const changed: Record<string, string> = {
        sources: apart.length ? "max(updated_at, " + apart.map(key => "coalesce(" + key + ", '')").join(", ") + ")" : "updated_at",
        run_events: "at",
      };
      for (const t of await tables(db, opts)) {
        const filter = since && Object.hasOwn(changed, t.name) ? changed[t.name] : undefined;
        const sql = `select ${t.wr ? "" : "_rowid_ as __pull_position, "}* from ${quote(t.name)}` + (filter ? " where " + filter + " > ?" : "");
        await writeRows(db, out, t.name, sql, filter ? since : undefined);
      }
      if (since) await writeRows(db, out, "pull_source_keys", "select id, space_id, uri from sources where " + changed.sources + " <= ?", since);
      const repos = opts.parts.includes("repos")
        ? await all<{ id: string; root_path: string }>(db, "select id, root_path from spaces where kind = 'repo' and root_path is not null") : [];
      await out.record("end-database");
      return { takenAt, since, repos };
    }, { mode: "deferred" });
  } finally { db.close(); }
}

/** A named in-memory SQLite database can be attached by the existing merge code.
 * Keep its last handle until cleanup. Never execute DDL supplied by a peer. */
export type ReceivedDatabase = { path: string; db: Db; version: number };
type Items = AsyncIterator<unknown[] | Buffer>;
export async function importDatabase(items: Items, version: number, selection: PullSelection): Promise<ReceivedDatabase> {
  if (!Number.isSafeInteger(version) || version < BASELINE_VERSION) throw new Error(sqliteUpgradeMessage(version));
  if (version > SCHEMA_VERSION && !selection.strip) throw new Error("对方的数据库比本机新，覆盖前请先更新本机 omem");
  const path = "file:omem-" + randomUUID() + "?mode=memory&cache=shared";
  const db = openDb(path);
  try {
    const { allowed, triggers } = await dbTurn(async () => {
      if ((await one<{ file: string }>(db, "select file from pragma_database_list where name = 'main'"))?.file !== "")
        throw new Error("本机 SQLite 不支持内存合并，已停止同步");
      await sqliteExec(db, "pragma foreign_keys = off; pragma temp_store = memory");
      const allowed = new Map((await tables(db, selection)).map(t => [t.name, t]));
      const triggers = await all<{ name: string; sql: string }>(db, "select name, sql from sqlite_schema where type = 'trigger'");
      for (const t of triggers) await exec(db, "drop trigger " + quote(t.name));
      if (selection.strip && selection.since) {
        await exec(db, "create table pull_source_keys(id text primary key, space_id text not null, uri text not null)");
        allowed.set("pull_source_keys", { name: "pull_source_keys", wr: 0 });
      }
      await tx(db, async () => {
        await run(db, "delete from kv");
        for (const name of allowed.keys()) await run(db, "delete from " + quote(name));
      });
      return { allowed, triggers };
    });
    // The database is private until this function returns. Release the write turn
    // between batches while the next part is read, decrypted and decompressed.
    const seen = new Set<string>();
    let insert: ReturnType<typeof stmt> | undefined, indices: number[] = [], width = 0;
    for (;;) {
      const item = await items.next();
      if (item.done || !Array.isArray(item.value)) throw new Error("快照里的数据库不完整");
      const [kind, value, fields] = item.value;
      if (kind === "end-database") break;
      if (kind === "table" && typeof value === "string" && Array.isArray(fields) && fields.length
        && fields.every(f => typeof f === "string") && !seen.has(value) && new Set(fields).size === fields.length) {
        seen.add(value);
        width = fields.length;
        insert = undefined;
        const table = allowed.get(value);
        if (!table) {
          if (version > SCHEMA_VERSION) continue;
          throw new Error("快照包含未授权的表或两端模块不同");
        }
        if (value === "sqlite_sequence") await dbTurn(() => run(db, "delete from " + quote(value)));
        const local = new Set((await all<{ name: string }>(db, "select name from pragma_table_info(?)", value)).map(c => c.name));
        if (!table.wr) local.add("__pull_position");
        indices = fields.map((_, i) => i).filter(i => local.has(fields[i]));
        const columns = indices.map(i => fields[i] === "__pull_position" ? "_rowid_" : quote(fields[i]));
        if (!columns.length || columns.length !== fields.length && version <= SCHEMA_VERSION) throw new Error("快照字段与本机不符");
        insert = stmt(db, `insert into ${quote(value)}(${columns.join(",")}) values(${columns.map(() => "?").join(",")})`);
      } else if (kind === "rows" && Array.isArray(value) && width) {
        const into = insert;
        if (!into) continue;
        if (value.length > 256) throw new Error("单批记录过多");
        await tx(db, async () => {
          for (const row of value) {
            if (!Array.isArray(row) || row.length !== width) throw new Error("快照字段数量不符");
            await into.run(...indices.map(i => decode(row[i])));
          }
        });
      } else throw new Error("快照里的数据库记录不合法");
    }
    await dbTurn(async () => {
      for (const t of triggers) await exec(db, t.sql);
    });
    return { path, db, version };
  } catch (error) {
    db.close();
    throw error;
  }
}
