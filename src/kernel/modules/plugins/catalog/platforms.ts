import type { App } from "../../../../core/app.ts";
import { all, one, run, dbTurn } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { HttpError, newId, now } from "../../../../core/util.ts";
import { canWrite } from "../../../../core/users.ts";
import { overrideFeatures } from "../../../identity/features.ts";
import { loginProvider } from "../../../identity/connections/providers.ts";
import { isShareable, markShareable } from "../../../identity/connections/shareable-providers.ts";
import { callConnection, noteSharedUse } from "../../../identity/connections/connection-sharing.ts";
import { listConnections } from "../../../identity/vault.ts";
import { secretRevision } from "../../../base/secret-revision.ts";
import type { ToolContext } from "../../../tools/context.ts";
import { pluginConnection } from "../../../identity/connections/connections.ts";
import { deleteSource, findSourceByUri } from "../../../../context/sources/store.ts";
import { materialIntake } from "../../../identity/capture/arriving.ts";
import { LeftOut } from "../../../identity/capture/rules.ts";
import { watchGuard, WatchChanged, PER_PASS } from "./watch-scope.ts";
import type { PlatformDoc, PlatformReader, PlatformWatch, PluginPlatform } from "../types.ts";

/**
 * Platform packs (docs/v2/adapters/connectors.md): plugins that give a connected platform its features (each with
 * its scopes) and readers (one thing on the platform → a source). People keep things in sync with
 * watches: a reader and a target (a Figma project, a GitHub repository's issues), a space, and the
 * reader's position; the `platform-sync` schedule brings each watch up to date as the person who
 * made it, with their connection, into a space they may write.
 */
const packs = new Map<string, PluginPlatform & { plugin: string }>();

export function registerPlatform(plugin: string, def: PluginPlatform) {
  if (packs.has(def.provider)) throw new Error(`平台 ${def.provider} 已经由插件 ${packs.get(def.provider)!.plugin} 提供`);
  const kinds = new Set<string>();
  for (const r of def.readers) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(r.kind) || kinds.has(r.kind)) throw new Error(`读取器类型不合法或重复：${r.kind}`);
    if (!r.read && !r.changes) throw new Error(`读取器 ${r.kind} 既不能读也不能列出变化`);
    kinds.add(r.kind);
  }
  const entry = { ...def, plugin };
  packs.set(def.provider, entry);
  const undoFeatures = def.features?.length ? overrideFeatures(def.provider, def.features) : null;
  const undoShare = def.shareable ? markShareable(def.provider) : null;
  return () => {
    if (packs.get(def.provider) === entry) packs.delete(def.provider);
    undoFeatures?.();
    undoShare?.();
  };
}
export const platformOf = (provider: string) => packs.get(provider) ?? null;
export const platformList = () => [...packs.values()];
export function readerOf(provider: string, kind: string): PlatformReader {
  const p = packs.get(provider);
  const r = p?.readers.find((x) => x.kind === kind);
  if (!r) throw new HttpError(400, p ? `${label(provider)}没有 ${kind} 这种内容；有：${p.readers.map((x) => x.kind).join("、")}` : `${label(provider)}还没有平台包，只能用通用的只读请求`);
  return r;
}
const label = (provider: string) => loginProvider(provider)?.label ?? provider;
/** The platform's own name in uris and origin keys: `figma` for `connect-figma`. */
export const platformName = (provider: string) => provider.replace(/^connect-/, "");
export const sourceUri = (provider: string, kind: string, id: string) => `${platformName(provider)}:${kind}/${id}`;

/** 一次工具调用里问到第二个平台才读连接列表。只排除没连过又不能共享的平台，具体用谁的登录仍逐次核对。 */
export function toolConnections(call: ToolContext, acting: ToolContext) {
  const { app, userId } = acting;
  let first: string | undefined;
  let mine: { revision: number; providers: Promise<Set<string>> } | undefined;
  return async (provider: string) => {
    first ??= provider;
    if (first !== provider && !isShareable(provider)) {
      const revision = secretRevision(app.home);
      if (mine?.revision !== revision) {
        mine = { revision, providers: listConnections(app, userId).then(rows => new Set(rows.map(c => c.provider))) };
      }
      if (!(await mine.providers).has(provider)) return null;
    }
    return callConnection(app, acting, provider, use => noteSharedUse(call, use));
  };
}

/** Keep what a reader gave as a source in a space this person may write. */
export async function savePlatformDoc(app: App, input: { userId: string; spaceId: string; provider: string; kind: string; id: string; doc: PlatformDoc }) {
  if (!await canWrite(app, input.userId, input.spaceId)) throw new HttpError(403, `无权写空间 ${input.spaceId}`);
  if (!input.doc.text.trim()) throw new HttpError(400, `${input.doc.title || input.id} 没有正文`);
  const uri = sourceUri(input.provider, input.kind, input.id);
  const r = await materialIntake().bringIn(app, {
    spaceId: input.spaceId,
    kind: input.doc.kind ?? "doc",
    uri,
    title: input.doc.title.slice(0, 300) || uri,
    text: input.doc.text,
    meta: { originKey: uri, provider: platformName(input.provider), url: input.doc.url, platformUpdatedAt: input.doc.updatedAt, capturedBy: input.userId },
  }, { userId: input.userId });
  return { id: r.id, created: r.status === "created", changed: r.status !== "unchanged", uri };
}

// ---- watches -------------------------------------------------------------------

type Row = { id: string; user_id: string; provider: string; kind: string; target: string; title: string; space_id: string; cursor: string | null; last_run_at: string | null; last_error: string | null; created_at: string };
const toWatch = (r: Row): PlatformWatch => ({ id: r.id, provider: r.provider, kind: r.kind, target: r.target, title: r.title, spaceId: r.space_id, lastRunAt: r.last_run_at, lastError: r.last_error });

export async function addWatch(app: App, userId: string, input: { provider: string; kind: string; target: string; title?: string; spaceId: string }) {
  const r = readerOf(input.provider, input.kind);
  if (!await findSpace(app, input.spaceId)) throw new HttpError(404, `没有空间 ${input.spaceId}`);
  if (!await canWrite(app, userId, input.spaceId)) throw new HttpError(403, `无权写空间 ${input.spaceId}`);
  const target = input.target.trim();
  if (!target || target.length > 500) throw new HttpError(400, `要盯的${r.label}要写它的 id：${r.id}`);
  const id = newId("pw");
  await run(
    app.db,
    `insert into platform_watches(id,user_id,provider,kind,target,title,space_id,created_at) values(?,?,?,?,?,?,?,?)
     on conflict(user_id, provider, kind, target) do update set title = excluded.title,
       cursor = case when platform_watches.space_id = excluded.space_id then platform_watches.cursor end,
       last_run_at = case when platform_watches.space_id = excluded.space_id then platform_watches.last_run_at end,
       last_error = case when platform_watches.space_id = excluded.space_id then platform_watches.last_error end,
       space_id = excluded.space_id`,
    id, userId, input.provider, input.kind, target, (input.title ?? "").slice(0, 200), input.spaceId, now(),
  );
  return toWatch((await one<Row>(app.db, "select * from platform_watches where user_id = ? and provider = ? and kind = ? and target = ?", userId, input.provider, input.kind, target))!);
}
export const listWatches = async (app: App, userId: string | null, provider?: string) =>
  (await all<Row>(app.db, `select * from platform_watches where (? is null or user_id = ?) and (? is null or provider = ?) order by created_at`, userId, userId, provider ?? null, provider ?? null)).map(toWatch);
export const removeWatch = async (app: App, userId: string, id: string) => (await run(app.db, "delete from platform_watches where id = ? and user_id = ?", id, userId)).changes > 0;

const activeWatches = new Set<string>();
type SyncReport = { watches: number; saved: number; failed: number };
let syncing: Promise<SyncReport> | null = null;

/**
 * Bring watches up to date: each one due (its pack's interval since the last run), or the one asked for.
 * A container reads what changed since its cursor; the cursor moves only past what was kept, so a
 * failure is retried next time. One pass at a time.
 */
export function syncWatches(app: App, opts: { id?: string; force?: boolean } = {}): Promise<SyncReport> {
  if (syncing && !opts.id) return syncing;
  const p = dbTurn(async () => {
    const report: SyncReport = { watches: 0, saved: 0, failed: 0 };
    for (const r of await all<Row>(app.db, "select * from platform_watches where (? is null or id = ?) order by last_run_at is not null, last_run_at", opts.id ?? null, opts.id ?? null)) {
      const pack = packs.get(r.provider);
      if (!pack) continue;
      const every = (pack.syncMinutes ?? 60) * 60_000;
      if (!opts.force && !opts.id && r.last_run_at && Date.now() - Date.parse(r.last_run_at) < every) continue;
      // 手动同步和定时同步可能相遇。同一订阅只读一次，跨进程也不能覆盖别人已推进的进度。
      const key = JSON.stringify([app.home, r.id, r.space_id]);
      if (activeWatches.has(key)) continue;
      activeWatches.add(key);
      const guard = watchGuard(app, r);
      report.watches++;
      try {
        const { saved, cursor } = await syncOne(app, r, guard);
        await guard.check();
        report.saved += saved;
        await run(app.db, "update platform_watches set cursor = ?, last_run_at = ?, last_error = null where id = ? and space_id = ? and coalesce(cursor, '') = ?", cursor, now(), r.id, r.space_id, r.cursor ?? "");
      } catch (e) {
        if (e instanceof WatchChanged || await guard.changed()) continue;
        const result = await run(app.db, "update platform_watches set last_run_at = ?, last_error = ? where id = ? and space_id = ? and coalesce(cursor, '') = ?", now(), String((e as Error).message).slice(0, 500), r.id, r.space_id, r.cursor ?? "");
        if (result.changes) report.failed++;
      } finally { activeWatches.delete(key); }
    }
    return report;
  });
  if (!opts.id) {
    syncing = p;
    void p.finally(() => (syncing = null));
  }
  return p;
}

type Changes = Awaited<ReturnType<NonNullable<PlatformReader["changes"]>>>;
type PartialGroup = { from: string | null; at: string; seen: string[] };
const PARTIAL = "omem:watch:partial:";
const itemKey = (it: Changes["items"][number]) => `${it.kind}/${it.id}`;

/** 同一更新时间可能有多项。分批读到一半时只给读取器上一个完整的游标，宿主按种类和 id 跳过已读项。 */
function partialGroup(cursor: string | null): PartialGroup | null {
  if (!cursor?.startsWith(PARTIAL)) return null;
  try {
    const value = JSON.parse(cursor.slice(PARTIAL.length));
    if ((value.from === null || typeof value.from === "string") && typeof value.at === "string" && Array.isArray(value.seen))
      return value;
  } catch { /* 插件自己的游标仍按原样传回 */ }
  return null;
}

function nextBatch(changes: Changes, from: string | null, partial: PartialGroup | null) {
  const seen = new Set(partial?.seen);
  const items = partial ? changes.items.filter(it => it.cursor !== partial.at || !seen.has(itemKey(it))) : changes.items;
  const cut = items.length > PER_PASS ? items.slice(0, PER_PASS).findLastIndex(it => it.cursor) : -1;
  if (cut < 0) return { batch: items, cursor: changes.cursor };
  const batch = items.slice(0, cut + 1), at = items[cut].cursor!;
  if (items[cut + 1].cursor !== at) return { batch, cursor: at };
  const before = batch.findLast(it => it.cursor && it.cursor !== at)?.cursor ?? from;
  if (partial?.at !== at) seen.clear();
  for (const it of batch) if (it.cursor === at) seen.add(itemKey(it));
  return { batch, cursor: PARTIAL + JSON.stringify({ from: before, at, seen: [...seen] } satisfies PartialGroup) };
}

async function syncOne(app: App, w: Row, guard: ReturnType<typeof watchGuard>) {
  // 等平台返回期间，用户可能取消订阅或改了目标空间。旧请求不能再收、删材料或写进度。
  // 全量同步在其他订阅上等待时，手动同步可能已处理了当前这一批。
  const initial = await one<{ cursor: string | null }>(app.db, "select cursor from platform_watches where id = ? and space_id = ?", w.id, w.space_id);
  if (initial?.cursor !== w.cursor) throw new WatchChanged();
  const checkWatch = async () => {
    if (!await one(app.db, "select 1 from platform_watches where id = ? and space_id = ?", w.id, w.space_id))
      throw new WatchChanged();
    await guard.check();
  };
  const checkSpace = async () => {
    if (!await canWrite(app, w.user_id, w.space_id)) throw new HttpError(403, `无权写空间 ${w.space_id}`);
  };
  await checkSpace();
  const c = await pluginConnection(app, w.user_id, w.provider, checkWatch);
  if (!c) throw new Error(`没有可用的${label(w.provider)}连接（没连接或要重新授权）`);
  guard.bind(c);
  const reader = readerOf(w.provider, w.kind);
  const read = async (kind: string, id: string) => {
    const r = readerOf(w.provider, kind);
    if (!r.read) return 0;
    const doc = await r.read(c, id);
    await checkWatch();
    if (!doc?.text.trim()) return 0;
    const saved = await savePlatformDoc(app, { userId: w.user_id, spaceId: w.space_id, provider: w.provider, kind, id: doc.id ?? id, doc }).catch((e) => { if (e instanceof LeftOut) return null; throw e; });
    return saved?.changed ? 1 : 0;
  };
  // What a container no longer holds: its sources here are removed, keeping a tombstone.
  const bury = async (gone: { kind: string; id: string }[] | undefined) => {
    let n = 0;
    for (const g of gone ?? []) {
      const s = await findSourceByUri(app, w.space_id, sourceUri(w.provider, g.kind, g.id));
      if (s && !s.deletedAt) {
        await checkWatch();
        await checkSpace();
        await deleteSource(app, s.id);
        n++;
      }
    }
    return n;
  };
  // An item that is itself a container (a file in a project) is kept by everything it holds now.
  const keep = async (kind: string, id: string) => {
    const r = readerOf(w.provider, kind);
    if (!r.changes) return read(kind, id);
    const inner = await r.changes(c, id, null);
    await checkWatch();
    let n = 0;
    for (const it of inner.items) n += await read(it.kind, it.id);
    return n + await bury(inner.gone);
  };
  if (!reader.changes) return { saved: await read(w.kind, w.target), cursor: w.cursor };
  const partial = partialGroup(w.cursor);
  const from = partial ? partial.from : w.cursor;
  const changes = await reader.changes(c, w.target, from);
  await checkWatch();
  await checkSpace();
  const { batch, cursor } = nextBatch(changes, from, partial);
  let saved = 0;
  for (const it of batch) saved += await keep(it.kind, it.id);
  saved += await bury(changes.gone);
  return { saved, cursor };
}
