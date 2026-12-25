import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { all, iterate, one, openSqliteFile, sqliteExec, sqliteOne, type Db } from "../../../core/db.ts";
import { readConfigDocument } from "../../../core/config.ts";
import { headCommit } from "../../../core/git.ts";
import { newId, now } from "../../../core/util.ts";
import { packageVersion } from "../../../core/version.ts";
import { putText } from "../../../kernel/base/text-store.ts";
import { hasTable, libraryPaths, reachOf, readLibrary, type Reach } from "./scope.ts";
import { keptSettings } from "./settings.ts";
import { blobsDir, dropUnused, libraryFile, rowsFile, worldDir, writeLines, type LibraryFile, type Manifest, type Row, type StoredRow, type WorldScope } from "./store.ts";
import { TABLES, type WorldTable } from "./tables.ts";

/** Past this a file of the library is an attachment of a skill, not something a run reads. */
const MAX_FILE = 1024 * 1024;
const TIMES = ["created_at", "updated_at", "at"];

/** Whose library it is, for a command that was not told. */
export async function defaultUser(home: string): Promise<string> {
  const db = openSqliteFile(join(home, "omem.db"), { readOnly: true });
  try {
    const owner = await one<{ id: string }>(db, "select id from users where role = 'owner' order by created_at limit 1");
    if (!owner) throw new Error("来源里没有本人的账号，用 --user 写明按谁能看到的来");
    return owner.id;
  } finally { db.close(); }
}

/**
 * Freeze some spaces of a library into `evals`: from a running omem's data directory or a backup of one. The source is
 * only read, on a connection of its own and inside one read transaction, so that what is written there meanwhile does not
 * leave two tables telling of different moments. An older version's database is taken by the columns it has.
 */
export async function freezeWorld(from: { home: string }, evals: string, scope: WorldScope): Promise<Manifest> {
  const home = resolve(from.home), file = join(home, "omem.db");
  if (!existsSync(file)) throw new Error(`${home} 里没有 omem.db：冻结只能从 SQLite 的数据目录或它的备份来`);
  if (!scope.spaces.length) throw new Error("要冻结哪些空间？至少给一个");
  const id = newId("w"), dir = worldDir(evals, id), part = `${dir}.part`, hashes = new Set<string>();
  const keep = (text: string) => { const { hash } = putText(blobsDir(evals), text); hashes.add(hash); return { $blob: hash }; };
  const config = readConfigDocument(home);
  const db = openSqliteFile(file, { readOnly: true, timeout: 10_000 });
  try {
    await sqliteExec(db, "begin");
    const createdAt = now(), started = (await one<{ at: string | null }>(db, "select max(created_at) at from runs"))?.at ?? createdAt;
    const library = (config.members as { librarySpace?: string } | undefined)?.librarySpace;
    const reach = await reachOf(db, home, scope, library, started);
    mkdirSync(join(part, "rows"), { recursive: true });
    const tables: Manifest["tables"] = {}, absent: string[] = [];
    // The latest moment anything in it tells of: a run played back there starts from then.
    let at = started;
    for (const t of TABLES) {
      if (!await hasTable(db, t.name)) { absent.push(t.name); continue; }
      const count = { rows: 0, chars: 0 };
      await writeLines(rowsFile(part, t.name), storedRows(db, t, reach, count, keep, (time) => { if (time > at && time <= createdAt) at = time; }));
      tables[t.name] = count;
    }
    const files = { files: 0, chars: 0, skipped: 0 };
    await writeLines(libraryFile(part), libraryLines(home, reach, files, keep));
    const { name, user, ...asked } = scope;
    const manifest: Manifest = {
      id, name, scope: asked, user, at, createdAt, spaces: reach.spaces.map(({ row: _, ...s }) => s),
      schema: Number((await sqliteOne<{ user_version: number }>(db, "pragma user_version"))!.user_version), omem: packageVersion(), commit: ownCommit(),
      tables, library: files, absent, settings: keptSettings(config),
    };
    writeFileSync(join(part, "manifest.json"), JSON.stringify(manifest, null, 1));
    renameSync(part, dir);
    return manifest;
  } catch (e) {
    rmSync(part, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    dropUnused(evals, hashes);
    throw e;
  } finally { db.close(); }
}

async function* storedRows(db: Db, t: WorldTable, r: Reach, count: { rows: number; chars: number }, keep: (text: string) => { $blob: string }, moment: (at: string) => void): AsyncGenerator<StoredRow> {
  const columns = (await all<{ name: string }>(db, "select name from pragma_table_info(?)", t.name)).map((c) => c.name).filter((c) => !t.drop?.includes(c));
  const [where, list] = t.rows?.(r) ?? ["", []];
  // In the order they were written, which is the order equally good search hits come in.
  for await (const row of iterate<Row>(db, `select ${columns.map((c) => `"${c}"`).join(", ")} from ${t.name} ${where && `where ${where}`} order by rowid`, ...(where ? [JSON.stringify([...list])] : []))) {
    if (t.keep && !t.keep(row, r)) continue;
    t.note?.(row, r);
    const out: StoredRow = t.edit ? t.edit(row, r) : { ...row };
    for (const v of Object.values(out)) if (typeof v === "string") count.chars += v.length;
    for (const c of TIMES) if (typeof row[c] === "string" && /^\d{4}-\d\d-\d\dT/.test(row[c])) moment(row[c]);
    for (const c of t.long ?? []) if (typeof out[c] === "string") out[c] = keep(out[c]);
    count.rows++;
    yield out;
  }
}

function* libraryLines(home: string, r: Reach, count: Manifest["library"], keep: (text: string) => { $blob: string }): Generator<LibraryFile> {
  for (const path of libraryPaths(home, r)) {
    const { size, mtime } = statSync(join(home, "library", path));
    if (size > MAX_FILE) { count.skipped++; continue; }
    const body = readLibrary(home, path), text = body.toString("utf8"), plain = Buffer.from(text).equals(body);
    count.files++;
    count.chars += text.length;
    yield { path, mtime: mtime.toISOString(), text: keep(plain ? text : body.toString("base64")), ...(plain ? {} : { base64: true as const }) };
  }
}

/** The commit this code runs from; null for an installed package. */
function ownCommit() {
  for (const up of ["../../../..", "../../../../.."]) {
    const root = fileURLToPath(new URL(up, import.meta.url));
    if (existsSync(join(root, ".git"))) return headCommit(root);
  }
  return null;
}
