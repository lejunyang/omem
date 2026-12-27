import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { json, newId } from "../../core/util.ts";
import { dropText, getText, putText, storedIn, textPath } from "../../kernel/base/text-store.ts";

/**
 * What a material said before it was changed, so that a run can be looked into, and put to the test, with what it read
 * (docs/v2/loops/worlds.md 第 2 节). `sources` keeps the newest text only; the one it takes the place of goes into a file
 * under `<home>/source-versions`, for `materials.versions.days`. Not kept: chats and transcripts, which only grow, and
 * code, which Git has. Deleting a material, or covering part of it, takes its earlier texts with it.
 */
const GROWS = new Set(["chat", "conversation", "activity", "code"]);
const root = (app: App) => join(app.home, "source-versions");
export const versionFile = (hash: string) => join("source-versions", textPath(hash));

type Was = { id: string; space_id: string; kind: string; uri: string; title: string; meta: string; hash: string; updated_at: string };

/** Inside the transaction that writes `at`'s text over it. Never in the way of the write. */
export async function keepVersion(app: App, { id, kind }: Pick<Was, "id" | "kind">, at: string) {
  // The old kind is already known. Do not fetch a chat's whole history on each append.
  if (app.config.materials.versions.days === 0 || GROWS.has(kind)) return;
  const was = await one<Was & { text: string }>(app.db, "select id, space_id, kind, uri, title, meta, hash, updated_at, text from sources where id = ? and deleted_at is null", id);
  if (!was?.text || GROWS.has(was.kind)) return;
  try {
    const { stored } = putText(root(app), was.text, was.hash);
    await run(app.db, "insert into source_versions(id, source_id, space_id, kind, uri, title, meta, hash, chars, stored, valid_from, valid_to) values(?,?,?,?,?,?,?,?,?,?,?,?)",
      newId("sv"), id, was.space_id, was.kind, was.uri, was.title, was.meta, was.hash, was.text.length, stored, was.updated_at, at);
  } catch (e) { console.warn(`[omem] 没留下材料 ${id} 的旧版：${(e as Error).message}`); }
}

/** Its rows go here; the files are taken by `pruneVersions`, since the transaction may still be called off. */
export const forgetVersions = async (app: App, id: string) => (await run(app.db, "delete from source_versions where source_id = ?", id)).changes;

export type SourceVersion = { spaceId: string; kind: string; uri: string; title: string; meta: Record<string, unknown>; hash: string; text: string };
/**
 * The material as it was at a moment: `now` when the newest text already was then, null when that text was not kept.
 * What only grows is `now`: whoever asks cuts it by its lines' own times.
 */
export async function versionAt(app: App, id: string, at: string): Promise<SourceVersion | "now" | null> {
  const s = await one<{ kind: string; updated_at: string; deleted_at: string | null }>(app.db, "select kind, updated_at, deleted_at from sources where id = ?", id);
  if (!s) return null;
  if (!s.deleted_at && (s.updated_at <= at || GROWS.has(s.kind))) return "now";
  const v = await one<Omit<Was, "id" | "updated_at"> & { valid_from: string }>(app.db, "select space_id, kind, uri, title, meta, hash, valid_from from source_versions where source_id = ? and valid_to > ? order by valid_to limit 1", id, at);
  if (!v || v.valid_from > at) return null;
  const text = getText(root(app), v.hash);
  return text === null ? null : { spaceId: v.space_id, kind: v.kind, uri: v.uri, title: v.title, meta: json(v.meta, {}), hash: v.hash, text };
}

export async function versionUsage(app: App) {
  // Count all versions, but each compressed text occupies space only once.
  const r = (await one<{ n: number; bytes: number | null; since: string | null }>(app.db, `select coalesce(sum(copies), 0) n, sum(bytes) bytes, min(since) since
    from (select count(*) copies, max(stored) bytes, min(valid_to) since from source_versions group by hash) files`))!;
  return { count: r.n, bytes: r.bytes ?? 0, since: r.since };
}

/** Kept long enough, a batch at a time (hourly, main.ts); and some of the files no row names any more. */
export async function pruneVersions(app: App, at = Date.now()) {
  const { days } = app.config.materials.versions;
  const gone = days === null ? [] : await withinTx(app.db, async () => {
    const rows = await all<{ id: string; hash: string; valid_to: string }>(app.db, "select id, hash, valid_to from source_versions where valid_to < ? order by valid_to, id limit 5000", new Date(at - days * 86400_000).toISOString());
    // A batch can end in the middle of a set of versions with the same timestamp.
    const last = rows.at(-1);
    if (last) await run(app.db, "delete from source_versions where valid_to <= ? and (valid_to < ? or id <= ?)", last.valid_to, last.valid_to, last.id);
    return rows;
  });
  const drop = async (hash: string) => { if (!await one(app.db, "select 1 from source_versions where hash = ? limit 1", hash)) dropText(root(app), hash); };
  for (const h of new Set(gone.map((r) => r.hash))) await drop(h);
  const hour = Math.floor(at / 3600_000);
  for (let i = 0; i < 16; i++) {
    const part = ((hour * 16 + i) % 256).toString(16).padStart(2, "0");
    const files = storedIn(root(app), part);
    if (!files.length) continue;
    // Two hex digits per directory. Check the hash index once and recheck only likely orphans.
    const rows = await all<{ hash: string }>(app.db, "select distinct hash from source_versions where hash >= ? and hash < ?", part, part + "g");
    const live = new Set(rows.map(r => r.hash));
    for (const h of files) if (!live.has(h)) await drop(h);
  }
  return gone.length;
}
