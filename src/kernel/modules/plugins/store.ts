import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { HttpError, json, newId, now } from "../../../core/util.ts";

/**
 * Each plugin's own records (docs/v2/plugins.md): JSON documents in named collections, per
 * plugin and user. A keyed record (a learner's skill rating) has one row per key; its id is
 * derived from the key so the same record on two devices meets when pulled. Records without
 * a key (one per answer) get a fresh one.
 */
export type PluginRecord<T = Record<string, unknown>> = { key: string; data: T; spaceId: string; createdAt: string; updatedAt: string };

const COLLECTION = /^[a-z][a-z0-9_-]{0,39}$/;
const recordId = (plugin: string, userId: string, collection: string, key: string) => `${plugin}:${userId}:${collection}:${key}`;
type Row = { key: string; data: string; space_id: string; created_at: string; updated_at: string };
const toRecord = <T>(r: Row): PluginRecord<T> => ({ key: r.key, data: json<T>(r.data, {} as T), spaceId: r.space_id, createdAt: r.created_at, updatedAt: r.updated_at });

export type PluginStore = ReturnType<typeof pluginStore>;

/** The records one plugin keeps for one user; writes land in `spaceId`. */
export function pluginStore(app: App, plugin: string, userId: string, spaceId: string, scope?: "current") {
  // Plugin code owns user-wide state. Agent tools are restricted to the active space,
  // including when the key already exists in another space.
  const limit = scope === "current" ? 1 : 0;
  const check = (collection: string) => {
    if (!COLLECTION.test(collection)) throw new HttpError(400, `集合名不合法：${collection}（小写字母开头，字母、数字、_、-）`);
    return collection;
  };
  return {
    async transaction<T>(fn: () => T | Promise<T>): Promise<T> { return withinTx(app.db, fn); },
    async get<T = Record<string, unknown>>(collection: string, key: string): Promise<T | null> {
      const r = await one<Row>(app.db, "select * from plugin_records where id = ? and (?=0 or space_id=?)", recordId(plugin, userId, check(collection), key), limit, spaceId);
      return r ? toRecord<T>(r).data : null;
    },
    /** Insert or replace; without a key a new record is added. Returns the key. */
    async put(collection: string, key: string | null | undefined, data: unknown): Promise<string> {
      check(collection);
      const k = key || newId("r");
      if (k.length > 200) throw new HttpError(400, "key 太长（最多 200 字）");
      const text = JSON.stringify(data ?? {});
      if (text.length > 200_000) throw new HttpError(400, "单条记录太大（最多 200 KB）");
      const at = now();
      const result = await run(
        app.db,
        `insert into plugin_records(id,plugin,user_id,space_id,collection,key,data,created_at,updated_at) values(?,?,?,?,?,?,?,?,?)
         on conflict(id) do update set data = excluded.data, updated_at = excluded.updated_at where ?=0 or plugin_records.space_id=excluded.space_id`,
        recordId(plugin, userId, collection, k),
        plugin,
        userId,
        spaceId,
        collection,
        k,
        text,
        at,
        at, limit,
      );
      if (!result.changes) throw new HttpError(403, "这条插件记录不在当前空间");
      return k;
    },
    async delete(collection: string, key: string) {
      return (await run(app.db, "delete from plugin_records where id = ? and (?=0 or space_id=?)", recordId(plugin, userId, check(collection), key), limit, spaceId)).changes > 0;
    },
    /** Newest first; `since` (ISO time) keeps those created after it. */
    async list<T = Record<string, unknown>>(collection: string, opts: { limit?: number; since?: string } = {}): Promise<PluginRecord<T>[]> {
      const where = ["plugin = ?", "user_id = ?", "collection = ?", "(?=0 or space_id=?)", ...(opts.since ? ["created_at >= ?"] : [])];
      return (await all<Row>(
        app.db,
        `select key, data, space_id, created_at, updated_at from plugin_records where ${where.join(" and ")} order by created_at desc, key desc limit ?`,
        plugin,
        userId,
        check(collection), limit, spaceId,
        ...(opts.since ? [opts.since] : []),
        Math.min(Math.max(opts.limit ?? 100, 1), 5000),
      )).map((r) => toRecord<T>(r));
    },
    async count(collection: string) {
      return (await one<{ n: number }>(app.db, "select count(*) n from plugin_records where plugin = ? and user_id = ? and collection = ? and (?=0 or space_id=?)", plugin, userId, check(collection), limit, spaceId))!.n;
    },
  };
}

/** The owner's settings for a plugin (src/kernel/modules/plugins/settings.ts): a reserved collection plugin code and agents cannot name. */
const SETTINGS = "_settings";
export async function readSettingsRecord(app: Pick<App, "db">, plugin: string, userId: string): Promise<Record<string, unknown>> {
  const r = await one<{ data: string }>(app.db, "select data from plugin_records where id = ?", recordId(plugin, userId, SETTINGS, "values"));
  return r ? json(r.data, {}) : {};
}
export async function writeSettingsRecord(app: App, plugin: string, userId: string, spaceId: string, values: Record<string, unknown>) {
  const at = now();
  await run(
    app.db,
    `insert into plugin_records(id,plugin,user_id,space_id,collection,key,data,created_at,updated_at) values(?,?,?,?,?,?,?,?,?)
     on conflict(id) do update set data = excluded.data, updated_at = excluded.updated_at`,
    recordId(plugin, userId, SETTINGS, "values"),
    plugin,
    userId,
    spaceId,
    SETTINGS,
    "values",
    JSON.stringify(values),
    at,
    at,
  );
}
