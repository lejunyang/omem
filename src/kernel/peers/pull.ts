import { seqFlatMap, seqMap } from "../../core/seq.ts";
import { recordIncident } from "../base/diagnostics/incidents.ts";
import { providerDeviceTables } from "../../context/items/provider-schema.ts";
import { readPluginManifests } from "../modules/plugins/registry.ts";
import { pluginSettings, resolveSettings } from "../modules/plugins/settings.ts";
import { readSettingsRecord } from "../modules/plugins/store.ts";
import { changedTelemetryDestination } from "../modules/plugins/telemetry/telemetry-destinations.ts";
import { OWNER } from "../../core/users.ts";
import { destination, fileHash, gitStream, gitValue, GIT_LIMITS, installFile, installTree, writeFinal } from "./assets/io.ts";
import { installArtifacts, installAttachments, installEvaluations, restoreLibrary } from "./assets/install.ts";
import { rewriteStaged } from "./assets/markdown.ts";
import { importLibraryCommit } from "./assets/receive-git.ts";
import type { StagedFiles } from "./assets/store.ts";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dropBlockedMessages } from "../base/message-origins.ts";
import { materialBlock } from "../identity/capture/blocks.ts";
import { registeredExtensions } from "../modules/extension-points.ts";
import { reindexMemory } from "../../context/memory/store.ts";
import { reindexReqs } from "../../context/items/work/requirements.ts";
import { rowKind } from "../../context/search/rows/kinds.ts";
import { reconcileRows } from "../../context/search/rows/store.ts";
import { moveFindings } from "../../context/sources/finding-rows.ts";
import { reindexSource } from "../../context/sources/store.ts";
import { refTables } from "../../context/sources/links/duplicates.ts";
import { catalogChanged } from "../../context/sources/catalog.ts";
import { remapPageLines, syncWiki } from "../../context/wiki/store.ts";
import { App } from "../../core/app.ts";
import { all, iterate, one, openDb, run, SCHEMA_VERSION, sqliteExec, tx, requireSqlite, type Db } from "../../core/db.ts";
import { sqliteFileVersion } from "../db/sqlite-file.ts";
import { commitLibrary, git } from "../../core/git.ts";
import { listSpaces } from "../../core/spaces.ts";
import { copyForMerge, restoreDatabase } from "./pull-snapshot.ts";
import { columns, quote, rowBatches, valuesFor } from "./secure/batches.ts";
import { dropSyncTriggers, pauseImportedLongTasks, paged, prepareData, preparedSources, pullTables, rewriteLibrary, SET_APART, type Row } from "./pull-data.ts";
import { historiesApart, learnRewritings, stagedHistory, type Apart } from "./library-history.ts";
import { takeOwnFiles, takeOwnTables } from "./pull-own.ts";
import { installRepositories, readManifest, registerPulledRepositories, relocate } from "./pull-repos.ts";
import { now, sha256 } from "../../core/util.ts";
import { PULL_PARTS, type Fetched, type PullPart, type ReceivedSnapshot } from "./pull-transfer.ts";
export { fetchRemote, fetchPeer, parseParts, PULL_PARTS, PULL_PART_LABELS, type Fetched, type PullPart, type PullSelection } from "./pull-transfer.ts";

/** Pull is a one-way merge of business data, library files, originals, repositories and run artifacts.
 * Device credentials, capture cursors, process sessions and search projections remain local.
 * Portable row identities distinguish integer primary keys allocated independently on two machines. */
export type PullOptions = { overwrite?: boolean; remoteHome?: string; dryRun?: boolean; log?: (s: string) => void };
/** The other side's data on its way in: a private copy, to be changed freely (what is changed is no newer for it). */
export type Incoming = { db: Db; dir: string; libraryDir: string; filesDir: string; assets?: StagedFiles };
/** What was deleted on purpose, between devices (context/erasure/devices.ts). */
export type PeerErasure = {
  /**
   * Before anything is merged: deletions made or taken back there are carried out here, and what comes is cleaned of
   * those made here. `library`: right before the pages are merged, false to leave them out this time; `merged`: after.
   */
  incoming(app: App, from: Incoming): { library(): boolean | Promise<boolean>; merged(): unknown } | Promise<{ library(): boolean | Promise<boolean>; merged(): unknown }>;
  /** All of this device's data was replaced: what had been deleted in it (`old`) is deleted in what came. */
  replaced(app: App, old: Db): unknown;
  /** Goes on with what takes time (records, files, wiping what is due). */
  finish(app: App): Promise<void>;
};
/**
 * Library files the database also keeps a record of. Called before a merge, for what this side has; what it returns
 * is called once both the database and the library are merged, and gives back the conflicts still to be looked at.
 */
export type PeerFiles = (app: App) => Promise<(came: { conflicts: string[]; preferRemote: boolean; log: (s: string) => void }) => Promise<string[]>>;
declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { peerErasure: PeerErasure; peerFiles: PeerFiles; peerRebuildText: (app: App) => Promise<void> }
}
const erasures = () => registeredExtensions("peerErasure").map((r) => r.handler);
/** After a merge, by whoever waits for it: a backup's directory has no service of its own to go on with the deletions. */
export const finishErasures = async (app: App) => { for (const e of erasures()) await e.finish(app); };
export type MergeReport = Record<string, { added: number; updated: number; kept: number }> & { wiki?: { merged: boolean; conflicts: string[]; /** Not merged: one side's history was rewritten to take out what was deleted, the other's was not (library-history.ts). */ apart?: Apart } };

/** Incoming Git data supplies objects and history, never commands from its config or hooks. */
export function sanitizeLibrary(dir: string) {
  if (!existsSync(join(dir, ".git"))) return;
  const format = git(dir, ["rev-parse", "--show-object-format"]).stdout.trim();
  if (!["sha1", "sha256"].includes(format) || !lstatSync(join(dir, ".git")).isDirectory()) throw new Error("知识库 Git 格式不支持");
  mkdirSync(join(dir, ".git/omem-empty-hooks"), { recursive: true });
  writeFileSync(join(dir, ".git/config"), `[core]\nrepositoryformatversion = ${format === "sha256" ? 1 : 0}\nbare = false\nhooksPath = .git/omem-empty-hooks\n[user]\nname = omem\nemail = omem@localhost\n${format === "sha256" ? "[extensions]\nobjectFormat = sha256\n" : ""}`);
}

/** Rows copied from another device must not restart its running jobs or agent processes. */
async function localize(db: DatabaseSync, from: "runs" | "asks" | "main", batch: string[] = []) {
  const ids = from === "main" ? "1" : `id in (${batch.map(() => "?").join(",")})`;
  // Retain the origin's revision time: a completion just after the snapshot must win the next pull.
  if (from !== "asks") await run(db, `update main.runs set status = 'cancelled', error = '在另一台机器上排队或运行中，拉取时取消', finished_at = coalesce(finished_at, started_at, created_at), profile_id = null, lane = null, not_before = null where status in ('queued','running') and ${ids}`, ...batch);
  if (from === "main") {
    await run(db, "update conversations set agent_session = null, agent_cwd = null where agent_session is not null");
    // Each person's sessions (agents/person-sessions.ts) belong to the other device's backends too.
    if (await one(db, "select 1 from sqlite_schema where type = 'table' and name = 'conversation_sessions'")) await run(db, "delete from conversation_sessions");
    // An overwrite may restore a live window; keep its last known state but never resume it here.
    await run(db, `update items set status='cancelled', closed_at=updated_at where status not in ('done','cancelled','expired')
      and id in (select item_id from situation_instances where status='active')`);
    await run(db, `update situation_instances set status='ended', summary=current, ended_at=window_until, closing_run=null, closing_deadline=null where status='active'`);
    await run(db, "delete from situation_feedback");
    await run(db, "delete from situation_seen");
    await run(db, "update listen_contexts set status='paused' where kind='situation'");
  }
  if (from === "runs") return;
  for (;;) {
    const pending = await all<{ id: string; sync_updated_at: string }>(db, `select id,sync_updated_at from main.asks where status = 'pending' and kind != 'suggestion' and ${ids} and (run_id is null or not exists(select 1 from main.runs where id = main.asks.run_id and status in ('queued','running'))) limit 256`, ...batch);
    if (!pending.length) break;
    for (const a of pending) {
      await run(db, "update asks set status = 'cancelled', sync_updated_at = '' where id = ?", a.id);
      await run(db, "update asks set sync_updated_at = ? where id = ?", a.sync_updated_at, a.id);
    }
    if (pending.length < 256) break;
  }
}

/** For one file or symbolic link: the link is copied as written. `recursive` only so that cpSync takes a link to a directory, which it otherwise refuses as a directory. */
const LINK_AS_WRITTEN = { recursive: true, verbatimSymlinks: true };

function copyDirContents(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dest = join(to, name);
    if (lstatSync(src).isDirectory()) copyDirContents(src, dest);
    else if (!existsSync(dest)) cpSync(src, dest, LINK_AS_WRITTEN);
  }
}

/** Copy artifacts from the winning version of each run; keep conflicting local files beside them. */
async function copyArtifacts(db: DatabaseSync, incoming: Db, from: string, to: string) {
  if (!existsSync(from)) return;
  const copy = async (src: string, dest: string): Promise<void> => {
    mkdirSync(dirname(dest), { recursive: true });
    if (lstatSync(src).isDirectory()) {
      mkdirSync(dest, { recursive: true });
      for (const name of readdirSync(src)) await copy(join(src, name), join(dest, name));
    } else if (!existsSync(dest)) cpSync(src, dest, LINK_AS_WRITTEN);
    else if (lstatSync(src).isFile() && lstatSync(dest).isFile() && await fileHash(src) !== await fileHash(dest)) {
      const backup = `${dest}.local-${(await fileHash(dest)).slice(0, 12)}`;
      if (!existsSync(backup)) cpSync(dest, backup);
      cpSync(src, dest);
    }
  };
  for (const name of readdirSync(from)) {
    const remote = await one(incoming, "select coalesce(finished_at, started_at, created_at) at from runs where id = ?", name) as { at: string } | undefined;
    const local = await one(db, "select status, coalesce(finished_at, started_at, created_at) at from main.runs where id = ?", name) as { at: string; status: string } | undefined;
    if (local && ["queued", "running"].includes(local.status)) continue;
    if (!local || (remote && remote.at >= local.at)) await copy(join(from, name), join(to, name));
  }
}

/** Replace the database and portable data, keeping a complete local backup and device configuration. */
export async function overwriteLocal(home: string, fetched: Fetched | string) {
  const dir = typeof fetched === "string" ? fetched : fetched.dbDir;
  const lib = typeof fetched === "string" ? join(dir, "library") : fetched.libraryDir;
  const files = typeof fetched === "string" ? join(dir, "files") : fetched.filesDir;
  // Validate the snapshot and schema before moving any local data.
  const received = typeof fetched !== "string" ? fetched.database : undefined;
  if (!received) openDb(join(dir, "omem.db"), { snapshot: true }).close();
  readManifest(fetched);
  if (received || existsSync(lib)) {
    if (!received) sanitizeLibrary(lib);
    const history = received ? await stagedHistory(received, join(home, "library")) : lib;
    if (historiesApart(join(home, "library"), history)?.whose === "theirs") throw new Error("没有替换：对方的知识库还是清理历史之前的，换过来会把清掉的内容带回来。先在对方那台上换成新的历史（omem erase-history --from <这台>），或者用合并的方式拉取。");
  }
  // Meetings this device is following (lark-meetings.ts) stay with it; their records travel as sources.
  // Share links point at this device's web address, so they stay too; so do remote recordings,
  // whose files are in this device's data directory (src/remote), and this device's bot's document subscriptions, and platform watches (they sync with this device's tokens).
  const deviceTables = ["incidents", "model_sends", "injection_renders", "injection_uses", "script_checks", "api_tokens", "kv", "lark_cursors", "lark_meetings", "lark_meeting_lines", "shares", "session_cleanup", "remote_recordings", "lark_doc_subscriptions", "platform_watches", "flow_signals", "item_follow_cursors", "git_commit_cursors", "plugin_events", "plugin_deliveries", "plugin_subscriptions", "credential_kinds", "credential_holds", "credential_onboarding", "credential_access", "credential_run_grants", "outlet_deliveries"];
  deviceTables.push("plugin_hook_deliveries", "decision_plan_layers");
  // What omem learned from failed commands (agents/command-learning.ts): about this device's plugins, logins and repositories.
  deviceTables.push("command_trouble_reports", "learned_command_troubles", "command_trouble_proposals", "operation_facts");
  // Sandbox mount grants name paths on this machine's filesystem, so they stay with the device like the learned troubles.
  deviceTables.push("sandbox_grants");
  if (existsSync(join(home, "omem.db"))) openDb(join(home, "omem.db")).close();
  const backup = `${home}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  mkdirSync(backup, { recursive: true });
  // Previous texts are local files. The backup needs them beside the database that names them.
  const replaced = ["omem.db", "omem.db-wal", "omem.db-shm", "library", "files", "runs", "repos", "source-versions"];
  const moved: string[] = [], reworded: string[] = [];
  let replacing = false;
  try {
    for (const name of replaced)
      if (existsSync(join(home, name))) { renameSync(join(home, name), join(backup, name)); moved.push(name); }
    replacing = true;
    if (received) await restoreDatabase(received, join(home, "omem.db"));
    else cpSync(join(dir, "omem.db"), join(home, "omem.db"));
    if (!received && existsSync(lib)) cpSync(lib, join(home, "library"), { recursive: true });
    mkdirSync(join(home, "files"), { recursive: true });
    if (received) await installAttachments(received.assets, join(home, "files"));
    else if (existsSync(files)) copyDirContents(files, join(home, "files"));
    // Attachments not transferred because this machine had them: from the backup.
    if (typeof fetched !== "string") for (const name of fetched.reused ?? []) {
      const dest = join(home, "files", name);
      if (existsSync(dest)) continue;
      const original = join(backup, "files", name);
      if (!existsSync(original)) throw new Error("本机要复用的附件已不存在，请重新拉取");
      cpSync(original, dest);
    }
    if (received) await installTree(received.assets, "runs", join(home, "runs"));
    else if (existsSync(join(dir, "runs"))) cpSync(join(dir, "runs"), join(home, "runs"), { recursive: true });
    const db = openDb(join(home, "omem.db"));
    let previous: Db | undefined;
    try {
      if (existsSync(join(backup, "omem.db"))) previous = openDb(join(backup, "omem.db"));
      const deviceRows = (table: string) => previous ? iterate<Row>(previous, `select * from ${table}`) : [];
      await tx(db, async () => {
        // Older snapshots can carry quota counters or previous-version metadata without its text.
        await run(db, "delete from cloud_tool_usage");
        await run(db, "delete from source_versions");
        for (const table of deviceTables) {
          await run(db, `delete from ${table}`);
          const cols = await columns(db, table);
          for await (const row of deviceRows(table)) await run(db, `insert into ${table}(${cols.join(",")}) values(${cols.map(() => "?").join(",")})`, ...cols.map((c) => row[c]));
        }
        // Credentials and pending external actions belong to this device. A full overwrite may
        // remove local users, spaces or items; restore links only where the item's owner still matches.
        for (const table of providerDeviceTables) await run(db, `delete from ${table}`);
        for (const table of [...providerDeviceTables].reverse()) {
          for await (const row of deviceRows(table)) {
            if (table === "item_provider_targets" && !await one(db, "select 1 from users, spaces where users.id=? and spaces.id=? and (? is null or exists(select 1 from users r where r.id=?))", row.user_id, row.space_id, row.read_by, row.read_by)) continue;
            if (table === "external_item_links" && !await one(db, `select 1 from items i join item_provider_targets t on (t.scope='space' or i.user_id=t.user_id) and i.space_id=t.space_id
                where i.id=? and t.id=?`, row.item_id, row.target_id)) {
              await run(db, "update item_provider_targets set cursor=null where id=?", row.target_id);
              continue;
            }
            if (table === "item_provider_writes" && !await one(db, "select 1 from external_item_links where item_id=?", row.item_id)) continue;
            const cols = Object.keys(row);
            await run(db, `insert into ${table}(${cols.join(",")}) values(${cols.map(() => "?").join(",")})`, ...cols.map(c => row[c]));
          }
        }
        await run(db, "update chunks set embedding = null where embedding is not null");
        await run(db, "delete from search_rows");
        await run(db, "delete from search_uses");
        await run(db, "delete from search_candidates");
        for (const s of await all<{ id: string; root_path: string }>(db, "select id, root_path from spaces where root_path is not null"))
          await run(db, "update spaces set settings = json_set(settings, '$.remoteRootPath', root_path), root_path = null where id = ?", s.id);
        // The old checkouts moved to the backup. Only checkouts restored here confer access.
        await run(db, "delete from pulled_repositories");
        const { paths, copies } = await installRepositories(home, db, fetched, () => {}, backup);
        await registerPulledRepositories(db, copies);
        if (received) {
          await rewriteStaged(received.assets, { ids: new Map<string, string>() }, paths);
          await restoreLibrary(received, home, backup);
        } else await rewriteLibrary(join(home, "library"), { ids: new Map<string, string>() }, paths);
        sanitizeLibrary(join(home, "library"));
        learnRewritings(join(home, "library"), join(backup, "library"));
        commitLibrary(join(home, "library"), "pull: relocate imported paths");
        for (const s of await all<{ id: string; settings: string }>(db, "select id,settings from spaces where kind = 'worktree'"))
          await run(db, "update spaces set settings = ? where id = ?", relocate(s.settings, paths), s.id);
        for (const t of ["runs", "reviews", "item_materials", "sources"])
          for await (const row of paged(db, t, t === "sources" ? "meta" : "*", 128)) {
            const changes = Object.entries(row).filter(([c, v]) => c !== "_rowid" && (t !== "sources" || c === "meta") && typeof v === "string" && relocate(v, paths) !== v);
            if (changes.length) await run(db, `update ${t} set ${changes.map(([c]) => `${c} = ?`).join(",")} where rowid = ?`, ...changes.map(([, v]) => relocate(v as string, paths)), row._rowid);
          }
        // A work file's text, like the pages and definition files above.
        if (paths.size) for await (const row of paged(db, "sources", "id,case when kind = 'work' then text else '' end as text", 128)) {
          const text = relocate(row.text as string, paths);
          if (text === row.text) continue;
          await run(db, "update sources set text = ?, hash = ? where id = ?", text, sha256(text), row.id);
          reworded.push(String(row.id));
        }
        await localize(db, "main");
        await pauseImportedLongTasks(db);
        await run(db, "update rules set enabled = 0");
        await run(db, "update schedules set enabled = 0");
        await run(db, "update digest_jobs set status = 'paused' where status = 'active'");
      });
    } finally { previous?.close(); db.close(); }
    if (received) {
      const indexes = registeredExtensions("peerRebuildText");
      if (!indexes.length) throw new Error("本机未加载全文索引，不能覆盖");
      const restored = await App.open(home);
      try { for (const index of indexes) await index.handler(restored); }
      finally { restored.db.close(); }
    }
  } catch (e) {
    if (replacing) for (const name of replaced) rmSync(join(home, name), { recursive: true, force: true });
    for (const name of moved) renameSync(join(backup, name), join(home, name));
    rmSync(backup, { recursive: true, force: true });
    throw e;
  }
  // Only a completed replacement changes destinations. Keep revocation outside the rollback path:
  // its configuration and notification must describe the database that remains in use.
  const app = await App.open(home);
  const old = existsSync(join(backup, "omem.db")) ? openDb(join(backup, "omem.db")) : null;
  try {
    for (const manifest of readPluginManifests(app)) {
      const declared = manifest.permissions.telemetry;
      if (!declared?.sendsTo.some(entry => entry.startsWith("setting:"))) continue;
      const fields = manifest.settings.filter(field => declared.sendsTo.includes(`setting:${field.key}`));
      const before = resolveSettings(fields, old ? await readSettingsRecord({ db: old }, manifest.id, OWNER) : {});
      const after = resolveSettings(fields, await readSettingsRecord(app, manifest.id, OWNER));
      await changedTelemetryDestination(app, manifest.id, manifest.name, declared, OWNER, before, after);
    }
    for (const id of reworded) await tx(app.db, () => reindexSource(app, id));
    for (const { handler } of registeredExtensions("peerFiles")) await (await handler(app))({ conflicts: [], preferRemote: true, log: () => {} });
    // What was deleted here on purpose stays deleted, whatever the copy it is replaced by. Last: a file goes with its record.
    if (old) for (const e of erasures()) await e.replaced(app, old);
  } finally { old?.close(); app.db.close(); }
  return backup;
}

/**
 * Drop what the pull did not ask for from an unpacked snapshot (an older device sends everything):
 * the library, attachments, run artifacts, and the repositories in the manifest that are not wanted.
 */
function narrow(fetched: Fetched) {
  if (fetched.database) return; // the encrypted decoder enforced the selection
  const want = new Set<PullPart>(fetched.parts ?? PULL_PARTS);
  if (PULL_PARTS.every((p) => want.has(p))) return;
  if (!want.has("library")) rmSync(fetched.libraryDir, { recursive: true, force: true });
  if (!want.has("files")) {
    rmSync(fetched.filesDir, { recursive: true, force: true });
    mkdirSync(fetched.filesDir, { recursive: true });
    fetched.fetchedFiles = [];
  }
  if (!want.has("runs")) rmSync(join(fetched.dbDir, "runs"), { recursive: true, force: true });
  const manifest = readManifest(fetched);
  if (!manifest) return;
  const kept = new Set<string>();
  manifest.repositories = manifest.repositories.filter((r) => {
    const ok = r.parent ? kept.has(r.parent) : r.target ? want.has("runs") : want.has("repos");
    if (ok) kept.add(r.key);
    return ok;
  });
  writeFileSync(join(fetched.dbDir, "pull-manifest.json"), JSON.stringify(manifest));
}

/**
 * For a merge's `insert … select … from x`: a row this side already has under another key
 * (the same `sync_key`) is not taken a second time. The index on `sync_key` leaves out the empty
 * ones (`where sync_key != ''`), so the lookup says so too: without it the index is not used and the
 * whole table is read for every row taken (hundreds of thousands of chat messages took a day).
 */
export const knownBySyncKey = (table: string) => ` and (x.sync_key = '' or not exists(select 1 from main.${table} k where k.sync_key = x.sync_key and k.sync_key != ''))`;

/** Release all losing live pairs before inserting a winner, including when a
 * revocation arrives in a later batch. The outer transaction covers both passes. */
async function mergeEntryRevocations(db: Db, remote: Db) {
  let updates = 0;
  for await (const rows of rowBatches(remote, "select * from source_entries where revoked_at is not null")) {
    const { fields, values, params } = valuesFor(rows, Object.keys(rows[0]));
    updates += Number((await run(db, `with x${fields} as (${values})
      update main.source_entries as l set space_id=x.space_id,source_id=x.source_id,proposal_id=x.proposal_id,
      created_by=x.created_by,created_at=x.created_at,revoked_at=x.revoked_at,revoked_by=x.revoked_by,revoke_reason=x.revoke_reason
      from x where l.id=x.id and x.revoked_at>coalesce(l.revoked_at,l.created_at) and x.source_id in (select id from main.sources)`, ...params)).changes);
  }
  return updates;
}

/** A bound row set lives for one SQL statement. No attachment, cleartext copy or
 * independently committed batch on the application connection. */
async function mergeTable(db: Db, remote: Db, t: (typeof pullTables)[number]) {
  let total = 0, added = 0;
  let updated = t.name === "source_entries" ? await mergeEntryRevocations(db, remote) : 0;
  const available = await columns(remote, t.name);
  const common = (await columns(db, t.name)).filter(c => available.includes(c));
  const cols = common.filter(c => !t.local?.includes(c));
  const match = t.key.map(k => `l.${quote(k)} is x.${quote(k)}`).join(" and ");
  // A partial snapshot can omit the parent. Its secondary index cannot stand on its own.
  const sourceCheck = t.name === "ask_other_recipients" ? " and x.ask_id in (select id from main.asks)"
    : cols.includes("source_id") ? " and (x.source_id is null or x.source_id in (select id from main.sources))" : "";
  const select = cols.map(c => (t.name === "digest_jobs" || t.name === "listen_contexts") && c === "status"
    ? `case when x.status = 'active'${t.name === "listen_contexts" ? " and x.kind = 'situation'" : ""} then 'paused' else x.status end` : `x.${quote(c)}`);
  const known = cols.includes("sync_key") ? knownBySyncKey(t.name) : "";
  const insert = `insert into main.${t.name}(${cols.map(quote).join(",")}) select ${select.join(",")} from x where not exists(select 1 from main.${t.name} l where ${match})${sourceCheck}${known}`;
  const stamp = (a: string) => t.newer!.replace(/\b(finished_at|started_at|ended_at|created_at|updated_at|due_at|handled_at|sync_updated_at|checked_at|removed_at|revoked_at|resolved_at|decided_at|settled_at|labelled_at|revised_at|swept_at|at)\b/g, `${a}.$1`);
  const update = cols.filter(c => !t.key.includes(c)).map(c => `${quote(c)} = ${t.name === "digest_jobs" && c === "status" ? "case when x.status = 'active' then 'paused' else x.status end" : `x.${quote(c)}`}`);
  const revise = t.newer && `update main.${t.name} as l set ${update.join(",")} from x where ${match} and ${stamp("x")} > ${stamp("l")}${sourceCheck}${t.name === "runs" ? " and l.status not in ('queued','running')" : ""}`;
  for await (const rows of rowBatches(remote, `select ${common.map(quote).join(",")} from ${t.name}`)) {
    const { fields, values, params } = valuesFor(rows, common);
    const prefix = `with x${fields} as (${values}) `;
    // 一份地址摘要覆盖整段 Git 历史，不能按新旧顺序覆盖，也不能只改最新一版的链接。
    const check = t.name === "source_addresses"
      ? `select x.address_key id from x join main.source_addresses l on l.address_key=x.address_key
        where x.space_id<>l.space_id or x.source_ref<>l.source_ref limit 1`
      : t.name === "runs" ? "select id from main.runs where status in ('queued','running') and id in (select id from x)" : "";
    const active = check ? await all<{ id: string }>(db, prefix + check, ...params) : [];
    if (t.name === "source_addresses" && active.length)
      throw new Error("两台设备把同一引用地址绑定到了不同材料或共享入口，本次合并已回滚");
    added += Number((await run(db, prefix + insert, ...params)).changes);
    if (revise) updated += Number((await run(db, prefix + revise, ...params)).changes);
    if (t.local?.includes("visibility_at")) await run(db, prefix + `update main.${t.name} as l set visibility = x.visibility, visibility_by = x.visibility_by, visibility_at = x.visibility_at
      from x where ${match} and x.visibility_at > coalesce(l.visibility_at, '')`, ...params);
    if (t.name === "runs" || t.name === "asks") {
      const protectedIds = new Set(active.map(r => r.id));
      const ids = rows.map(r => String(r.id)).filter(id => !protectedIds.has(id));
      if (ids.length) await localize(db, t.name, ids);
    }
    total += rows.length;
  }
  return { added, updated, kept: total - added - updated };
}

/** Pulling exports a consistent read view and merges it with SQLite; a PostgreSQL deployment uses the database's own backups and replicas. */
export const PULL_SQLITE_ONLY = "设备间拉取（按 SQLite 读事务导出、合并）";
/** 对方的库比这台的程序新：合并只取两边都有的表和列，少了什么要说出来。 */
export const newerThanHere = (version: number) => version > SCHEMA_VERSION
  ? `对方的库是第 ${version} 版，这台的 omem 只到第 ${SCHEMA_VERSION} 版：新加的表和列这次没带上，先更新这台再拉` : "";
type MergeOptions = { dryRun?: boolean; log?: (s: string) => void; preferRemote?: boolean; /** Take what stays with a device otherwise, whole (pull-own.ts): for the copy a backup keeps. */ own?: boolean };
export async function mergeLibrary(app: App, fetched: Fetched | string, opts: MergeOptions = {}): Promise<MergeReport> {
  requireSqlite(app.db, PULL_SQLITE_ONLY);
  const log = opts.log ?? (() => {});
  const dir = typeof fetched === "string" ? fetched : fetched.dbDir;
  const received = typeof fetched !== "string" ? fetched.database : undefined;
  const newer = newerThanHere(received?.version ?? sqliteFileVersion(join(dir, "omem.db")));
  if (newer) log(newer);
  const remote = received?.db ?? await copyForMerge(dir);
  let preview: Db | undefined;
  try {
    if (opts.dryRun) preview = await copyForMerge(dir, app.db);
    return await mergeDatabase(app, fetched, remote, preview ?? app.db, dir, opts, log);
  } finally {
    preview?.close();
    if (!received) remote.close();
  }
}

async function mergeDatabase(app: App, fetched: Fetched | string, remote: Db, db: Db, dir: string, opts: MergeOptions, log: (s: string) => void) {
  if (typeof fetched !== "string") narrow(fetched);
  const received = typeof fetched === "string" ? undefined : fetched.database;
  const assets = received?.assets;
  const files = typeof fetched === "string" ? join(dir, "files") : fetched.filesDir;
  const lib = typeof fetched === "string" ? join(dir, "library") : fetched.libraryDir;
  const report = {} as MergeReport;
  const tally = (name: string) => (report[name] ??= { added: 0, updated: 0, kept: 0 });
  const own = !!opts.own && !!readManifest(fetched)?.own;
  if (opts.own && !own) log("对方的 omem 还不会给凭据类型、判断方案和评测题：备份里先没有这几样，先更新对方");
  const deletions = [] as Awaited<ReturnType<PeerErasure["incoming"]>>[];
  if (!opts.dryRun) {
    await dropSyncTriggers(remote);
    for (const e of erasures()) deletions.push(await e.incoming(app, { db: remote, dir, libraryDir: lib, filesDir: files, assets }));
  }
  const records = opts.dryRun ? [] : await seqMap(registeredExtensions("peerFiles"), (r) => r.handler(app));
  // Attachments first: they are named by their content, so they are right whatever happens next, and
  // a later step that fails does not send tens of thousands of them over the network again.
  if (!opts.dryRun && assets) tally("files").added = await installAttachments(assets, app.filesDir);
  else if (!opts.dryRun && existsSync(files)) {
    tally("files").added = readdirSync(files).filter((name) => !existsSync(join(app.filesDir, name))).length;
    copyDirContents(files, app.filesDir);
  }
  // A dry run never fetches into existing checkouts or restores files.
  const { paths, copies } = opts.dryRun ? { paths: new Map<string, string>(), copies: [] } : await installRepositories(app.home, db, fetched, log);
  const prepared = await prepareData(app.db, remote, paths);
  // Resolve local winners before importing the remote runs, outside the main write transaction.
  if (!opts.dryRun && assets) await installArtifacts(assets, app.runsDir, db, remote);
  else if (!opts.dryRun) await copyArtifacts(db, remote, join(dir, "runs"), app.runsDir);
  const destinations = opts.dryRun ? [] : await seqFlatMap(readPluginManifests(app), async manifest => {
    const declared = manifest.permissions.telemetry;
    return declared?.sendsTo.some(entry => entry.startsWith("setting:"))
      ? [{ manifest, declared, before: await pluginSettings(app, manifest.id, manifest.settings, OWNER) }] : [];
  });
  try {
    await tx(db, async () => {
      for await (const alias of iterate(remote, "select * from pull_pairs")) await run(db, "insert into pull_aliases(table_name,remote_key,local_key) values(?,?,?) on conflict(table_name,remote_key) do update set local_key = excluded.local_key", alias.table_name, alias.remote_key, alias.local_key);
      // A space or judgment plan can refer to a parent in a later batch. Keep
      // foreign keys enforced at commit, without gathering a whole table to sort it.
      await sqliteExec(db, "pragma defer_foreign_keys = on");
      const spaceColumns = await columns(remote, "spaces");
      const cols = (await columns(db, "spaces")).filter(c => spaceColumns.includes(c));
      for await (const space of iterate(remote, "select * from spaces")) {
        if (await one(db, "select 1 from spaces where id=?", space.id)) continue;
        const root = space.root_path as string | null;
        space.settings = relocate(String(space.settings), paths);
        await run(db, `insert into main.spaces(${cols.join(",")}) values(${cols.map(() => "?").join(",")})`, ...cols.map(c => space[c]));
        if (root) await run(db, "update spaces set settings = json_set(settings, '$.remoteRootPath', root_path), root_path = ? where id = ?", paths.get(root) ?? null, space.id);
        tally("spaces").added++;
      }
      await registerPulledRepositories(db, copies);
      // Sources the other side has since put in another space. Moving one leaves its text and its time
      // alone, so the sources below do not carry it. This side's own later move stands; before the move
      // history below is merged, `main.source_moves` holds what this side did and what earlier pulls
      // brought. First of all: the place one left may be where a new source of theirs goes.
      let moved = 0;
      for await (const m of iterate<{ id: string; destination: string }>(remote, "select id, destination from pull_moves")) {
        const cur = await one(db, "select space_id, uri, deleted_at from sources where id = ?", m.id) as { space_id: string; uri: string; deleted_at: string | null } | undefined;
        if (!cur || cur.deleted_at || cur.space_id === m.destination || !await one(db, "select 1 from spaces where id = ?", m.destination)) continue;
        const theirs = (await one(remote, "select max(at) at from source_moves where source_id = ?", m.id) as { at: string | null }).at;
        const mine = (await one(db, "select max(at) at from main.source_moves where source_id = ?", m.id) as { at: string | null }).at;
        if (mine && (!theirs || theirs < mine)) continue;
        if (await one(db, "select 1 from sources where space_id = ? and uri = ? and id != ?", m.destination, cur.uri, m.id)) continue;
        await run(db, "insert or ignore into source_locations(origin_space,uri,source_id) values(?,?,?)", cur.space_id, cur.uri, m.id);
        await run(db, "update sources set space_id = ? where id = ?", m.destination, m.id);
        for (const table of ["chunks", "symbols", "code_refs"]) await run(db, `update ${table} set space_id = ? where source_id = ?`, m.destination, m.id);
        await moveFindings({ db }, m.id, m.destination);
        moved++;
      }
      let blocked = 0;
      const sourceColumns = await columns(db, "sources");
      for await (const s of preparedSources(remote, prepared, paths)) {
        const id = await prepared.ids.get(s.id) ?? s.id;
        // Deleted here on purpose (identity/capture/blocks.ts): their copy does not bring it back.
        if (!s.deleted_at && await materialBlock(app, { spaceId: String(s.space_id) }, { uri: String(s.uri), originKey: s.origin_key as string | null })) { tally("sources").kept++; continue; }
        const chat = (s.kind === "chat" || s.kind === "conversation") && !s.deleted_at;
        const have = await one<{ updated_at: string } & Record<string, string | null>>(db, `select case when ? then text end as text,
          updated_at, deleted_at, visibility_at, attention_at from sources where id = ?`, Number(chat), id);
        if (have && s.visibility_at) await run(db, "update sources set visibility = ?, visibility_by = ?, visibility_at = ? where id = ? and coalesce(visibility_at, '') < ?", s.visibility, s.visibility_by, s.visibility_at, id, s.visibility_at);
        if (have && s.attention_at) await run(db, "update sources set attention = ?, attention_by = ?, attention_at = ?, attention_reason = ?, attention_run = ? where id = ? and coalesce(attention_at, '') < ?", s.attention, s.attention_by, s.attention_at, s.attention_reason, s.attention_run, id, s.attention_at);
        const growing = chat && !have?.deleted_at;
        const wins = !have || (growing ? s.text !== have.text || s.updated_at > have.updated_at : s.updated_at > have.updated_at);
        if (!wins) { tally("sources").kept++; continue; }
        // One source at an address in a space. Another one of this side's is there (it could not follow
        // a move, or was captured here on its own after theirs left): theirs is left out, not the whole pull.
        if (await one(db, "select 1 from sources where space_id = ? and uri = ? and id != ?", s.space_id, s.uri, id)) { blocked++; continue; }
        const later = Object.entries(SET_APART).flatMap(([at, set]) => have?.[at] && !(String(s[at] ?? "") > have[at]) ? set : []);
        const cols = sourceColumns.filter((c) => c !== "id" && !later.includes(c));
        const vals = cols.map((c) => s[c]);
        if (have) await run(db, `update sources set ${cols.map((c) => `${c} = ?`).join(",")} where id = ?`, ...vals, id);
        else await run(db, `insert into sources(id,${cols.join(",")}) values(?,${cols.map(() => "?").join(",")})`, id, ...vals);
        if (!opts.dryRun) await reindexSource(app, id);
        tally("sources")[have ? "updated" : "added"]++;
      }
      if (blocked) log(`${blocked} 份材料没有合并：它的地址上本机已有另一份材料`);
      if (moved) {
        tally("sources").updated += moved;
        tally("sources").kept = Math.max(0, tally("sources").kept - moved);
        log(`${moved} 份材料跟着对方换了空间`);
      }
      // Copies the other side has since merged into another source (sources/duplicates.ts): what hung
      // on the dropped copy hangs on the kept one there, the rows themselves unchanged. The same is
      // done to this side's rows first, or they would come in a second time under the kept copy and
      // stay behind under the dropped one.
      let tables: Awaited<ReturnType<typeof refTables>> | undefined;
      for await (const aliases of rowBatches(remote, "select alias_id,source_id from source_aliases")) {
        const { fields, values, params } = valuesFor(aliases, ["alias_id", "source_id"]);
        const merged = await all<{ alias_id: string; source_id: string }>(db, `with x${fields} as (${values})
          select x.alias_id, x.source_id from x where not exists(select 1 from main.source_aliases l where l.alias_id = x.alias_id and l.source_id = x.source_id)
            and exists(select 1 from main.sources s where s.id = x.alias_id) and exists(select 1 from main.sources s where s.id = x.source_id)`, ...params);
        for (const a of merged) {
          tables ??= await refTables({ db });
          for (const t of tables) {
            await run(db, `update or ignore ${t} set source_id = ? where source_id = ?`, a.source_id, a.alias_id);
            await run(db, `delete from ${t} where source_id = ?`, a.alias_id);
          }
          await run(db, "update or ignore item_materials set ref = ? where kind = 'source' and ref = ?", a.source_id, a.alias_id);
          await run(db, "delete from source_routes where source_id = ?", a.alias_id);
          // Their tombstone usually comes with the sources; one they have since purged does not.
          const at = now();
          if ((await run(db, "update sources set deleted_at = ?, updated_at = ? where id = ? and deleted_at is null", at, at, a.alias_id)).changes && !opts.dryRun) await reindexSource(app, a.alias_id);
        }
      }
      for (const t of pullTables) Object.assign(tally(t.name), await mergeTable(db, remote, t));
      if (own) log(`对方自己的：${await takeOwnTables(db, remote)}`);
      await dropBlockedMessages({ db });
      // Directory entries from chat senders are portable; existing identities remain authoritative.
      const people = await columns(db, "lark_people");
      for await (const p of iterate<Row>(remote, "select * from lark_people")) {
        const found = await one(db, "select 1 from lark_people where (email is not null and email = ?) or (cli_open_id is not null and cli_open_id = ?) or (bot_open_id is not null and bot_open_id = ?) or (user_id is not null and user_id = ?) or (email is null and cli_open_id is null and bot_open_id is null and user_id is null and name = ?)", p.email, p.cli_open_id, p.bot_open_id, p.user_id, p.name);
        if (!found) {
          await run(db, `insert into lark_people(${people.join(",")}) values(${people.map(() => "?").join(",")})`, ...people.map((c) => p[c]));
          tally("lark_people").added++;
        }
      }
      if (!opts.dryRun) {
        for (const table of ["memories", "req_nodes"]) {
          for await (const rows of rowBatches(remote, `select id,updated_at from ${table}`)) {
            const { fields, values, params } = valuesFor(rows, ["id", "updated_at"]);
            const matches = await all<{ id: string }>(db, `with x${fields} as (${values}) select x.id from x join main.${table} l on l.id=x.id and l.updated_at=x.updated_at`, ...params);
            const ids = matches.map(m => m.id);
            if (table === "memories") await reindexMemory(app, ...ids);
            else await reindexReqs(app, ids);
          }
        }
        // Many of these and few that changed, but what the other side blanked is not to be found here any longer either.
        await reconcileRows(app, Infinity, [rowKind("findings")]);
      }
    });
  } catch (e) {
    if (!opts.dryRun) await recordIncident(app, { area: "sync", code: "merge-failed", severity: "error", message: String(e) });
    throw e;
  }
  if (own && !opts.dryRun) { if (assets) await installEvaluations(assets, app.home); else takeOwnFiles(dir, app.home); }
  if (!opts.dryRun) {
    for (const { manifest, declared, before } of destinations)
      await changedTelemetryDestination(app, manifest.id, manifest.name, declared, OWNER, before, await pluginSettings(app, manifest.id, manifest.settings, OWNER));
    const maps = prepared.lines.populated ? { ...prepared, pageLines: (body: string) => remapPageLines(body, prepared.lines.range) } : prepared;
    if (assets) await rewriteStaged(assets, maps, paths);
    else await rewriteLibrary(lib, maps, paths);
    const pages = (await seqMap(deletions, async (d) => await d.library())).every(Boolean);
    if (!pages) log("知识库这次没有合并：对方的页面里有刚删掉的内容，等这次删除擦掉或撤回以后再合并。");
    if (pages && !received) sanitizeLibrary(lib);
    const history = received ? await stagedHistory(received, app.libraryDir) : lib;
    const apart = pages ? historiesApart(app.libraryDir, history) : null;
    report.wiki = apart ? { merged: false, conflicts: [], apart } : pages ? await mergeWikiFiles(app, lib, log, !!opts.preferRemote, received) : { merged: false, conflicts: [] };
    if (report.wiki.merged) learnRewritings(app.libraryDir, history);
    for (const d of deletions) await d.merged();
    commitLibrary(app.libraryDir, "pull: apply deletions");
    for (const settle of records) report.wiki.conflicts = await settle({ conflicts: report.wiki.conflicts, preferRemote: !!opts.preferRemote, log });
    const limit = { bytes: 8 * 1024 * 1024, skipped: 0 };
    for (const s of await listSpaces(app)) await syncWiki(app, s.id, limit);
    if (limit.skipped) log(`${limit.skipped} 个 Wiki 文件超过 8 MiB，文件已保留，本次未更新它们的全文索引`);
    // Sources and knowledge-base nodes came in around upsertSource: the cached trees are built again.
    await catalogChanged(app, undefined, undefined, "拉取");
    if (report.rules?.added || report.schedules?.added) log("新拉来的任务规则和定时任务已停用；在本机启用后才执行。");
  }
  return report;
}

/** Merge the remote library's Git history; on conflicts keep ours and write theirs beside it. */
/**
 * Merge the other side's library (a Git history) into this one. A page changed on both sides keeps
 * this side's text, the other's saved beside it as `.remote.md`; with `preferRemote` (a directory
 * kept as a backup of the other side) it is the other way round, this side's saved as `.local.md`.
 */
async function mergeWikiFiles(app: App, remoteLibrary: string, log: (s: string) => void, preferRemote = false, received?: ReceivedSnapshot) {
  const conflicts: string[] = [];
  const lib = app.libraryDir;
  let remember: (() => Promise<boolean>) | null = null;
  if (received) {
    const files = received.assets;
    if (!await files.get("library-history/info")) {
      for await (const file of files.entries("library")) {
        const name = file.name.slice("library/".length);
        const target = destination(lib, name);
        const here = lstatSync(target, { throwIfNoEntry: false });
        if (!here) await installFile(files, file, target);
        else if (here.isFile() && file.kind === "file" && await fileHash(target) !== file.digest) {
          const alt = target.replace(/(\.md)?$/, ".remote$1");
          if (!existsSync(alt)) await installFile(files, file, alt);
          conflicts.push(name);
        }
      }
      if (await files.get("library")) commitLibrary(lib, "pull: add remote pages");
      return { merged: true, conflicts };
    }
    commitLibrary(lib, "pull: local changes before merge");
    remember = await importLibraryCommit(lib, app.db, received);
    if (!remember) return { merged: true, conflicts };
  } else {
    if (!existsSync(remoteLibrary)) return { merged: true, conflicts };
    const history = existsSync(join(remoteLibrary, ".git"));
    if (history) {
      commitLibrary(lib, "pull: local changes before merge");
      sanitizeLibrary(remoteLibrary);
      commitLibrary(remoteLibrary, "pull: include snapshot files and relocated citations");
    }
    const fetch = history && git(lib, ["fetch", "-q", remoteLibrary, "HEAD:refs/omem/pulled"]);
    if (!fetch || !fetch.ok) {
      if (fetch) log(`知识库 Git 拉取失败（${fetch.stderr.trim().slice(0, 200)}），改为复制缺少的文件`);
      await copyMissing(remoteLibrary, lib, conflicts);
      commitLibrary(lib, "pull: add remote pages");
      return { merged: !history, conflicts };
    }
  }
  const merge = git(lib, [...GIT_LIMITS, "-c", "user.name=omem", "-c", "user.email=omem@localhost", "merge", "-q", "--no-edit", "--allow-unrelated-histories", "-m", "pull: merge remote library", "refs/omem/pulled"]);
  if (!merge.ok) {
    const unmerged = git(lib, ["diff", "--name-only", "--diff-filter=U", "-z"]).stdout.split("\0").filter(Boolean);
    if (!unmerged.length) throw new Error(`知识库合并失败：${merge.stderr.trim().slice(-400)}`);
    for (const path of unmerged) {
      // Keep one side; save the other next to it so nothing is lost.
      const ours = `:2:${path}`, theirs = `:3:${path}`;
      const [kept, aside, suffix] = preferRemote ? [theirs, ours, ".local"] : [ours, theirs, ".remote"];
      const write = async (name: string, object: string) => {
        const to = destination(lib, name);
        const id = gitValue(lib, ["rev-parse", "--verify", object], true);
        if (lstatSync(to, { throwIfNoEntry: false })) rmSync(to);
        if (id) await writeFinal(to, gitStream(lib, ["cat-file", "blob", id]));
      };
      if (gitValue(lib, ["rev-parse", "--verify", aside], true))
        await write(path.replace(/(\.md)?$/, `${suffix}$1`), aside);
      await write(path, kept);
      conflicts.push(path);
    }
    git(lib, ["add", "-A"]);
    const saved = git(lib, ["-c", "user.name=omem", "-c", "user.email=omem@localhost", "commit", "-q", "--no-edit", "-m", `pull: merge remote library (kept ${preferRemote ? "remote" : "local"} on conflicts)`]);
    if (!saved.ok) throw new Error(`知识库冲突已保存，但提交失败：${saved.stderr.trim().slice(-400)}`);
  }
  await remember?.();
  git(lib, ["update-ref", "-d", "refs/omem/pulled"]);
  return { merged: true, conflicts };
}
async function copyMissing(from: string, to: string, conflicts: string[]) {
  const visit = async (dir: string): Promise<void> => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const full = join(dir, e.name);
      const target = join(to, relative(from, full));
      if (e.isDirectory()) {
        mkdirSync(target, { recursive: true });
        await visit(full);
      } else if (!existsSync(target)) cpSync(full, target);
      else if (!e.isSymbolicLink() && await fileHash(full) !== await fileHash(target)) {
        const alt = target.replace(/(\.md)?$/, ".remote$1");
        cpSync(full, alt);
        conflicts.push(relative(from, full));
      }
    }
  };
  await visit(from);
}

export function cleanupFetched(fetched: Fetched | string) {
  if (typeof fetched !== "string" && fetched.database) {
    fetched.database.db.close();
    delete fetched.database;
  }
  if (typeof fetched !== "string" && fetched.release) return fetched.release();
  const dir = typeof fetched === "string" ? fetched : fetched.dbDir;
  if (dir.startsWith(tmpdir()) && existsSync(dir) && statSync(dir).isDirectory()) rmSync(dir, { recursive: true, force: true });
  const files = typeof fetched === "string" ? null : fetched.filesDir;
  if (files && files.startsWith(tmpdir()) && existsSync(files) && statSync(files).isDirectory()) rmSync(files, { recursive: true, force: true });
}
