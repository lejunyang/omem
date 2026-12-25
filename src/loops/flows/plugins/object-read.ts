import { seqFind, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { requireItem } from "../../../context/items/access.ts";
import { addItemEvent, type Item } from "../../../context/items/store.ts";
import { gradeRead } from "../../../context/items/tracking/classify.ts";
import { noteRequirements } from "../../../context/items/tracking/groups/find.ts";
import { LINK_LEVELS } from "../../../context/items/tracking/linked.ts";
import { loginProblem, pluginOf, reportLogin, teamTicketOf, withTeamLogin, type TeamTarget } from "../../../context/items/tracking/login.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx, dbAfter } from "../../../core/db.ts";
import { canWrite } from "../../../core/users.ts";
import { HttpError, json } from "../../../core/util.ts";
import { pluginLogins } from "../../../kernel/agent/credentials/credential-hooks.ts";
import { pluginConnection } from "../../../kernel/identity/connections/connections.ts";
import { pluginContext } from "../../../kernel/modules/plugins/catalog/blocks.ts";
import { parseFacts, parseWorkflow } from "../../../kernel/modules/plugins/catalog/object-facts.ts";
import { fullKind, objectId, pluginObjectKind, type RegisteredObject } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { itemProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { PluginContext, PluginObjectFacts, PluginObjectRead, PluginObjectState, PluginWorkflow } from "../../../kernel/modules/plugins/types.ts";
import { diffObject, recordObjectChange, type Seen } from "./object-changes.ts";
import { followLinks } from "./object-links.ts";

/** 读一个平台对象、存下来、比出变化。什么时候读、读完推进什么在 objects.ts。 */
export type ObjectRow = {
  id: string; kind: string; key: string; title: string; status: string; link: string; fields: string; checked_at: string | null; changed_at: string;
  error: string | null; updated_at: string; revision: string | null; revised_at: string | null;
  /** 插件原样给的流程和事实；最后读到的时间；从什么时候起读不到（连续两次失败，或者登录断了）。 */
  workflow: string; facts: string; read_at: string | null; unreadable_at: string | null;
  /** 插件给的提醒（object-assess.ts）。 */
  signals: string;
};
export { objectId };
export const objectRow = (app: App, id: string) => one<ObjectRow>(app.db, "select * from flow_objects where id=?", id);
export async function linkedItems(app: App, id: string) { return (await all<{ item_id: string }>(app.db, "select item_id from item_materials where kind='object' and ref=?", id)).map((x) => x.item_id); }
export const workflowOf = (r: ObjectRow) => { const w = json<Partial<PluginWorkflow>>(r.workflow, {}); return w.id ? w as PluginWorkflow : null; };
const seen = (r: ObjectRow): Seen => ({ status: r.status, facts: json(r.facts, {}), workflow: workflowOf(r) });

const READ_MS = 15_000, BATCH_MS = 60_000;
export async function timed<T>(fn: () => T | Promise<T>, ms = READ_MS, what = "读取对象"): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([Promise.resolve().then(() => dbAfter(() => fn())), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}超过 ${ms / 1000} 秒`)), ms); })]); }
  finally { clearTimeout(timer); }
}

const retryKey = (id: string) => `flow-object-retry:${id}`;
export async function retry(app: App, id: string) { return json<{ failures: number; next: number }>((await one<{ value: string }>(app.db, "select value from kv where key=?", retryKey(id)))?.value, { failures: 0, next: 0 }); }

// ------------------------------------------------------------------ 用谁的身份读

/**
 * `item`：为哪件事项读。`team`：这张单子是团队订阅带来的，登录用来源上写明的那个人的；没有时用事项主人的。
 * `made`：替 `userId` 建的那一张（requests/tickets.ts），用他自己的登录读，事项归别人也一样。
 */
export type Reader = { item: Item; userId: string; spaceId: string; team: TeamTarget | null; made?: true };
/** 一件事项上的一张单子跟着谁来的，往上找到有人挂上的那张；`linked` 是它自己不是那张。 */
type Top = { item: Item; id: string; kind: string; key: string; linked: boolean };
async function topOf(app: App, item: Item, kind: string, key: string): Promise<Top> {
  let top: Top = { item, id: objectId(kind, key), kind, key, linked: false };
  for (let n = 0; n < LINK_LEVELS; n++) {
    const up = await one<{ id: string; kind: string; key: string }>(app.db, "select o.id,o.kind,o.key from item_materials m join flow_objects o on o.id=m.via where m.item_id=? and m.kind='object' and m.ref=?", item.id, top.id);
    if (!up) break;
    top = { item, ...up, linked: true };
  }
  return top;
}
/**
 * 借来的登录只用来读订阅范围里的单子：事项导入来的那一张，和它自己在外部系统里关联的（`facts.links`）。
 * 成员手动挂上的别的单子照旧用事项主人的登录，免得借别人的登录看到自己看不到的。
 */
async function onTeamTicket(app: App, top: Top, team: { provider: string; external_key: string }) {
  const kind = `${pluginOf(team.provider)}:${itemProviders.get(team.provider)?.def.object}`;
  if (top.kind === kind && top.key === team.external_key) return true;
  const own = await objectRow(app, objectId(kind, team.external_key));
  return !!own && !!json<PluginObjectFacts>(own.facts, {}).links?.some((l) => l.key === top.key && fullKind(kind, l.kind) === top.kind);
}
/**
 * 几件事项里有这样的，就只用团队的登录（几个来源时用还通着的那个）；来源都暂停了就不读。自动跟上的和它跟着的那张用同一个人的
 * 登录，关了团队跟踪就不读。
 */
export async function readerOf(app: App, def: RegisteredObject, key: string, items: Item[]): Promise<Reader | null> {
  const tracking = moduleEnabled("tracking"), tops = (await seqMap(items, (item) => topOf(app, item, def.kind, key))).filter((t) => tracking || !t.linked);
  const teams = await seqFlatMap(tops, async (top) => {
    const team = await teamTicketOf(app, top.item.id, pluginOf(top.kind));
    return team && await onTeamTicket(app, top, team) ? [{ item: top.item, userId: team.user_id, spaceId: team.space_id, team }] : [];
  });
  if (teams.length) {
    const on = tracking ? teams.filter((t) => t.team.enabled) : [];
    return await seqFind(on, async (t) => !await loginProblem(app, t.team)) ?? on[0] ?? null;
  }
  for (const { item, id } of tops) {
    const made = await one<{ user_id: string }>(app.db, "select user_id from item_tickets where object_id=? and item_id=? and state='made'", id, item.id);
    if (made && await canWrite(app, made.user_id, item.spaceId)) return { item, userId: made.user_id, spaceId: item.spaceId, team: null, made: true };
  }
  const item = (await seqFind(tops, (t) => canWrite(app, t.item.userId, t.item.spaceId)))?.item;
  return item ? { item, userId: item.userId, spaceId: item.spaceId, team: null } : null;
}

class LoginLost extends Error {}
/** 团队的登录断了就到此为止：记在来源上、告诉设置它的人，不改用别人的。 */
async function requireLogin(app: App, reader: Reader) {
  const problem = reader.team && await loginProblem(app, reader.team);
  if (!problem) return;
  await reportLogin(app, reader.team!, problem);
  throw new LoginLost(problem);
}
export async function contextFor(app: App, def: RegisteredObject, reader: Reader): Promise<PluginContext> {
  await requireLogin(app, reader);
  const { getPlugin } = await import("../../../kernel/modules/plugins/registry.ts");
  const ctx = await pluginContext(app, getPlugin(def.plugin).env, { userId: reader.userId, spaceId: reader.spaceId, runId: null, actor: "user" });
  const team = reader.team;
  if (team) return withTeamLogin(app, team, def.plugin, ctx, async (provider) => pluginConnection(app, team.read_by, provider));
  return { ...ctx, credential: await pluginLogins(app, reader.userId, def.plugin) };
}

// ------------------------------------------------------------------ 读和存

/**
 * `updated`: the status stayed and the revision moved (`from`/`to` are then the same status). `first`: it was never read
 * before, so nothing changed: only rules that ask for a new object hear of it.
 */
export type Change = { from: string; to: string; at: string; updated?: boolean; first?: boolean; note?: string };
export type ReadResult = { id: string; changedItems: string[]; change: Change | null };

const workflowFor = (def: RegisteredObject, ctx: PluginContext, key: string) => (def.workflow ? timed(() => def.workflow!(ctx, key)) : undefined);

async function store(app: App, def: RegisteredObject, key: string, reader: Reader, old: ObjectRow | undefined, value: PluginObjectState, process: PluginWorkflow | undefined, at: Date): Promise<ReadResult> {
  const id = objectId(def.kind, key);
  if (!value || typeof value.status !== "string" || !Object.hasOwn(def.statuses, value.status)) throw new Error(`对象返回了不认识的状态：${value?.status}`);
  if (typeof value.title !== "string" || typeof value.link !== "string" || value.fields && (!Array.isArray(value.fields) || value.fields.some((f) => !f || typeof f.label !== "string" || typeof f.value !== "string"))) throw new Error("对象的标题、链接或字段格式不对");
  if (value.revision != null && (typeof value.revision !== "string" || value.revision.length > 500)) throw new Error("对象的 revision 要是 500 字以内的字符串");
  if (value.note != null && typeof value.note !== "string") throw new Error("对象的 note 要是字符串");
  const facts = parseFacts(value.facts), workflow = process === undefined ? null : parseWorkflow(process);
  // 没给 `links`：这次没查到有哪些关联，照上次的，不当成都不关联了；真没有的给空数组。
  if (value.facts?.links === undefined) { const had = json<PluginObjectFacts>(old?.facts, {}).links; if (had?.length) facts.links = had; }
  if (pluginObjectKind(def.kind) !== def) throw new Error("来源已停用");
  if (!reader.team && !reader.made) await requireItem(app, reader.item.id, reader.userId, "write");
  // 同步进来的事项先占一行，状态空着：第一次读到的样子只是起点，不算变化。
  const first = !old?.status;
  const stamp = at.toISOString(), changed = !first && old!.status !== value.status;
  const revision = value.revision ?? null, note = value.note ? value.note.slice(0, 300) : "";
  // A revision that moved while the status stayed: “有更新”. The first read (or the first with a revision) only sets it.
  const updated = !first && !changed && revision !== null && old!.revision !== null && old!.revision !== revision;
  const revisedAt = first || old!.revision !== revision ? stamp : old!.revised_at;
  const diff = first ? null : diffObject(app, def, seen(old!), { status: value.status, facts, workflow });
  const chats = json<PluginObjectFacts>(old?.facts, {}).chats ?? [], newChat = !!facts.chats?.some((c) => !chats.some((x) => x.id === c.id));
  const linked = first || diff || updated || newChat ? await linkedItems(app, id) : [];
  const ids = first || changed || updated ? linked : [];
  const noted = `${def.label}《${value.title}》：${diff?.text}${note ? `（${note}）` : ""}`;
  await tx(app.db, async () => {
    await run(app.db, `insert into flow_objects(id,kind,key,title,status,link,fields,checked_at,changed_at,error,updated_at,revision,revised_at,workflow,facts,read_at,unreadable_at) values(?,?,?,?,?,?,?,?,?,null,?,?,?,?,?,?,null)
      on conflict(kind,key) do update set title=excluded.title,status=excluded.status,link=excluded.link,fields=excluded.fields,checked_at=excluded.checked_at,changed_at=excluded.changed_at,error=null,updated_at=excluded.updated_at,revision=excluded.revision,revised_at=excluded.revised_at,
        workflow=excluded.workflow,facts=excluded.facts,read_at=excluded.read_at,unreadable_at=null`,
    id, def.kind, key, value.title, value.status, value.link, JSON.stringify(value.fields ?? []), stamp, first || changed ? stamp : old!.changed_at, stamp, revision, revisedAt, JSON.stringify(workflow ?? {}), JSON.stringify(facts), stamp);
    await run(app.db, "delete from kv where key=?", retryKey(id));
    if (changed) await run(app.db, "insert into flow_signals(at,type,keys,item_id,stage_id,outcome) values(?,?,?,?,'',?)", stamp, `object.${def.kind}.${value.status}`, JSON.stringify({ object: id, items: ids }), ids[0] ?? "", `${old!.status} → ${value.status}`);
    else if (updated) await run(app.db, "insert into flow_signals(at,type,keys,item_id,stage_id,outcome) values(?,?,?,?,'',?)", stamp, `object.${def.kind}.updated`, JSON.stringify({ object: id, items: ids, revision }), ids[0] ?? "", note || `修订 ${old!.revision} → ${revision}`);
    // 状态、阶段、负责人、截止变了算进展：带上依据、不记成宿主写的，近况和到期都按它算；只是有更新的不算。
    if (diff) for (const itemId of linked) await addItemEvent(app, itemId, "updated", `${noted} ${value.link}`, "external", [`object:${id}`]);
    else if (updated) for (const itemId of linked) await addItemEvent(app, itemId, "updated", `${def.label}《${value.title}》有更新${note ? `：${note}` : ""} ${value.link}`, "host");
  });
  if (diff) await recordObjectChange(app, id, linked, stamp, noted, diff.type);
  for (const itemId of await linkedItems(app, id)) await followLinks(app, itemId);
  await gradeRead(app, def.kind, key);
  if (diff || newChat) noteRequirements(app, linked);
  return { id, changedItems: ids, change: first ? { from: "", to: value.status, at: stamp, first: true } : changed ? { from: old!.status, to: value.status, at: stamp, ...(note ? { note } : {}) } : updated ? { from: value.status, to: value.status, at: stamp, updated: true, ...(note ? { note } : {}) } : null };
}

/** 读失败：状态不动，记原因。第二次失败起标读不到；登录断了马上标，也不退避，登录一恢复就接着读。 */
async function failed(app: App, id: string, e: unknown, at: Date) {
  const error = (e as Error).message, stamp = at.toISOString(), lost = e instanceof LoginLost;
  const failures = (await retry(app, id)).failures + 1;
  await run(app.db, "update flow_objects set checked_at=?,error=?,updated_at=?,unreadable_at=case when ?=1 then coalesce(unreadable_at,?) else unreadable_at end where id=?", stamp, error, stamp, lost || failures > 1 ? 1 : 0, stamp, id);
  if (!lost) await run(app.db, "insert or replace into kv(key,value) values(?,?)", retryKey(id), JSON.stringify({ failures, next: at.getTime() + [5, 15, 60][Math.min(2, failures - 1)] * 60000 }));
  return new HttpError(400, `读取对象失败：${error}`);
}

export async function readObject(app: App, def: RegisteredObject, key: string, reader: Reader, at: Date): Promise<ReadResult> {
  const id = objectId(def.kind, key), old = await objectRow(app, id);
  try {
    const ctx = await contextFor(app, def, reader);
    const value = await timed(() => def.read(ctx, key));
    return await store(app, def, key, reader, old, value, await workflowFor(def, ctx, key), at);
  } catch (e) { throw await failed(app, id, e, at); }
}

/** 一次读一批（同一种对象、同一个身份）。每个各自成败；读的这会儿别处刚读过的，用那次的。 */
export async function readBatch(app: App, def: RegisteredObject, rows: ObjectRow[], reader: Reader, at: Date, serial: <T>(r: ObjectRow, fn: () => Promise<T>) => Promise<T>): Promise<ReadResult[]> {
  let ctx: PluginContext, got: Map<string, PluginObjectRead>;
  try {
    ctx = await contextFor(app, def, reader);
    got = new Map((await timed(() => def.readMany!(ctx, rows.map((r) => r.key)), BATCH_MS)).map((r) => [r.key, r]));
  } catch (e) {
    for (const r of rows) await failed(app, r.id, e, at);
    return [];
  }
  const results: ReadResult[] = [];
  for (const r of rows) {
    await serial(r, async () => {
      const fresh = await objectRow(app, r.id);
      if (fresh?.checked_at !== r.checked_at) return;
      try {
        const one = got.get(r.key);
        if (!one?.state) throw new Error(one?.error ?? "插件没有给出这一个的状态");
        results.push(await store(app, def, r.key, reader, fresh, one.state, await workflowFor(def, ctx, r.key), at));
      } catch (e) { await failed(app, r.id, e, at); }
    });
  }
  return results;
}
