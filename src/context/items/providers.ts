import { seqFilter } from "../../core/seq.ts";
import { createAsk, lapseAsk, registerAskHandler } from "../../kernel/asks/asks.ts";
import { findConnection } from "../../kernel/identity/vault.ts";
import { z } from "zod";
import { can, requirePerm } from "../../kernel/identity/permissions.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { HttpError, newId, now } from "../../core/util.ts";
import { itemProviders } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { CallContext, ExternalItem, ItemProvider } from "../../kernel/modules/plugins/types.ts";
import { writeParent } from "./tree.ts";
import { addItemEvent, getItem, onItemStatus, upsertItem } from "./store.ts";
import { itemAccess } from "./access.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { extend, extensions } from "../../kernel/modules/extension-points.ts";
import { personSchema } from "../../kernel/modules/plugins/catalog/object-facts.ts";
import { personalSpaceId } from "../../core/users.ts";
import { loginProblem, pluginOf, reportLogin, withTeamLogin, type TeamTarget } from "./tracking/login.ts";
import { gradePulled } from "./tracking/classify.ts";
import { assignOwners, externalDetail, ownerOf, peopleMatcher, personName, personOf, type Matcher } from "./tracking/people.ts";

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 从外部导入的事项同时是平台上的一个对象：在同一个事务里挂上（loops/flows/ports/imported-objects.ts）。 */
    importedObject: (app: App, input: { itemId: string; kind: string; key: string; title: string; link: string }) => unknown;
  }
}

export const targetInput = z.object({
  provider: z.string().min(1).max(128), target: z.string().trim().min(1).max(500), spaceId: z.string().min(1).max(500),
  importMode: z.enum(["candidate", "direct"]).default("candidate"),
  mode: z.enum(["confirm", "direct"]).default("confirm"), enabled: z.boolean().default(true),
});
/** `scope`：`user:<id>` 是一个人自己的订阅，`space` 是整个空间的（./tracking/，以 `read_by` 的登录读）。 */
type Target = { scope: string; read_by: string | null; import_mode: "candidate" | "direct"; subjects: string; id: string; provider: string; target: string; space_id: string; user_id: string; mode: "confirm" | "direct"; enabled: number; cursor: string | null; error: string | null };
type Link = { direction: "pull" | "push"; revision: string | null; error: string | null; synced_at: string; item_id: string; target_id: string; snapshot: string; dismissed: number };
type Write = { ask_id: string | null; id: string; item_id: string; status: string; revision: string; state: string; error: string | null };
const statusResult = z.object({ status: z.string().min(1).max(128), revision: z.string().min(1).max(500).optional() });
const pageSchema = z.object({
  items: z.array(statusResult.extend({
    key: z.string().min(1).max(500), url: z.httpUrl().max(4096), title: z.string().trim().min(1).max(1000),
    kind: z.enum(["todo", "watch"]).optional(), assignee: z.union([z.string().max(500), personSchema]).optional(), parentKey: z.string().min(1).max(500).optional(),
    updatedAt: z.iso.datetime({ offset: true }).max(64), summary: z.string().max(65536).optional(),
  })).max(500), cursor: z.string().max(8192).optional(), done: z.boolean(),
});

/**
 * The connected accounts as one text, keys sorted: links store and match it as text, and the database may give
 * the JSON back in another key order (PostgreSQL's jsonb sorts keys by length).
 */
const subjectsText = (subjects: Record<string, string>) => JSON.stringify(subjects, Object.keys(subjects).sort());
const withSubjects = <T extends Target | undefined>(t: T): T => (t ? { ...t, subjects: subjectsText(JSON.parse(t.subjects || "{}")) } : t);

async function targetFor(app: App, user: string, id: string) {
  const t = withSubjects(await one<Target>(app.db, "select * from item_provider_targets where id=? and user_id=? and scope<>'space'", id, user));
  if (!t) throw new HttpError(404, "找不到该订阅");
  await requirePerm(app, user, "space.read", t.space_id);
  await requirePerm(app, user, "memory.write", t.space_id);
  await requirePerm(app, user, "connector.use");
  return t;
}
/** 团队订阅归空间，不看设置它的人现在还有没有权限；用谁的登录另有核对（tracking/login.ts）。 */
async function teamTarget(app: App, id: string) {
  const t = withSubjects(await one<Target>(app.db, "select * from item_provider_targets where id=? and scope='space'", id));
  if (!t) throw new HttpError(404, "找不到该来源");
  return t;
}
/** 这个订阅带来的单子归哪个空间：团队的归它的空间，个人的归他的个人空间，不论事项放在哪。 */
const homeOf = (t: Target) => (t.scope === "space" ? t.space_id : personalSpaceId(t.user_id));

function providerFor(name: string, space: string) {
  const entry = itemProviders.get(name);
  if (!entry) throw new HttpError(409, "事项提供者未启用");
  if (entry.spaces.length && !entry.spaces.includes(space)) throw new HttpError(403, "超出提供者的空间范围");
  return entry;
}

export async function configureTarget(app: App, userId: string, input: z.input<typeof targetInput>) {
  const t = targetInput.parse(input);
  if (!await findSpace(app, t.spaceId)) throw new HttpError(404, "找不到订阅空间");
  await requirePerm(app, userId, "space.read", t.spaceId);
  await requirePerm(app, userId, "memory.write", t.spaceId);
  await requirePerm(app, userId, "connector.use");
  if (t.enabled && !providerFor(t.provider, t.spaceId).def.setStatus && t.mode === "direct")
    throw new HttpError(400, "此提供者只支持导入");
  return tx(app.db, async () => {
    const saved = (await one<{ id: string }>(app.db, `insert into item_provider_targets(id,provider,target,user_id,space_id,mode,enabled,import_mode,scope)
      values(?,?,?,?,?,?,?,?,?) on conflict(scope,space_id,provider,target) do update set mode=excluded.mode,enabled=excluded.enabled,import_mode=excluded.import_mode returning id`,
      newId("pt"), t.provider, t.target, userId, t.spaceId, t.mode, Number(t.enabled), t.importMode, `user:${userId}`))!;
    // Revoking direct write must also revoke queued work, even if direct write is later re-enabled.
    const obsolete = await all<Write>(app.db, `select w.* from item_provider_writes w join external_item_links l on l.item_id=w.item_id
      where l.target_id=? and (?=0 or (?='confirm' and w.state='ready'))`, saved.id, Number(t.enabled), t.mode);
    for (const w of obsolete) {
      if (w.ask_id) await lapseAsk(app, w.ask_id, "同步目标已暂停");
      await run(app.db, "delete from item_provider_writes where id=?", w.id);
      await addItemEvent(app, w.item_id, "provider", "订阅授权已变化，取消待执行的回写", "user");
    }
    return saved;
  });
}

/** The person's subscriptions, each with how many items it brought in and when it last read the platform. */
export async function targetsOf(app: App, user: string) {
  return seqFilter(await all<Target & { items: number; synced_at: string | null }>(app.db, `select t.*,
    (select count(*) from external_item_links l where l.target_id=t.id and l.dismissed=0) as items,
    (select max(l.synced_at) from external_item_links l where l.target_id=t.id) as synced_at
    from item_provider_targets t where t.user_id=? and t.scope<>'space' order by t.rowid`, user), t => can(app, user, "space.read", t.space_id));
}

const localStatus = (def: ItemProvider, external: string) => {
  if (!Object.hasOwn(def.statuses, external)) throw new Error(`未声明的外部状态 ${external}`);
  const mapped = def.statuses[external];
  return mapped === "active" ? "open" : mapped;
};
const writeFor = (app: App, item: string) => one<Write>(app.db, "select * from item_provider_writes where item_id=?", item);
/** 还没写出去的回写作废，问着的确认一起收回。 */
async function dropWrite(app: App, item: string, why: string) {
  const write = await writeFor(app, item);
  if (write?.ask_id) await lapseAsk(app, write.ask_id, why);
  await run(app.db, "delete from item_provider_writes where item_id=?", item);
}
const linkFor = (app: App, item: string) => one<Link>(app.db, "select * from external_item_links where item_id=?", item);

async function externalLink(app: App, t: Target, key: string) {
  return one<Link & { space_id: string; item_space: string }>(app.db, `select l.*, t.space_id, i.space_id as item_space from external_item_links l
    join item_provider_targets t on t.id=l.target_id join items i on i.id=l.item_id
    where l.provider=? and l.home_space=? and l.subjects=? and l.external_key=?`, t.provider, homeOf(t), t.subjects, key);
}
/**
 * 同一张单在一个空间里只有一件事项：成员自己先订阅进来的，团队订阅接过去跟；团队已经在跟的，个人订阅不再建一件。
 * 个人订阅之间照旧各有各的。
 */
async function sameInSpace(app: App, t: Target, key: string) {
  return (await one<{ item_id: string }>(app.db, `select l.item_id from external_item_links l join item_provider_targets t on t.id=l.target_id join items i on i.id=l.item_id
    where l.provider=? and l.external_key=? and i.space_id=? and l.dismissed=0 and case when t.scope='space' then 1 else 0 end=? order by l.item_id limit 1`,
    t.provider, key, t.space_id, t.scope === "space" ? 0 : 1))?.item_id;
}

/** 这张单子是替人建的、挂在这个空间的哪件事项上；个人订阅只认他自己的事项。已经跟着别的单子的事项不算。 */
const madeFor = async (app: App, t: Target, kind: string, key: string) => (await one<{ id: string }>(app.db, `select i.id from item_tickets m join flow_objects o on o.id=m.object_id join items i on i.id=m.item_id
  where m.state='made' and o.kind=? and o.key=? and i.space_id=? and (?='space' or i.user_id=?) and not exists(select 1 from external_item_links l where l.item_id=i.id)`, kind, key, t.space_id, t.scope, t.user_id))?.id;

/** `match`：团队订阅按它把外部负责人对应到成员；个人订阅没有，事项都归订阅的人。 */
async function applyExternal(app: App, t: Target, def: ItemProvider, ext: ExternalItem, match: Matcher | null) {
  let link = await externalLink(app, t, ext.key);
  if (link && (link.space_id !== t.space_id || link.item_space !== t.space_id)) return;
  const status = localStatus(def, ext.status);
  const snapshot = JSON.stringify(ext);
  const followed = async (itemId: string) => {
    if (def.object) for (const h of extensions("importedObject")) await h(app, { itemId, kind: `${pluginOf(t.provider)}:${def.object}`, key: ext.key, title: ext.title, link: ext.url });
    return itemId;
  };
  const insertLink = (itemId: string) => run(app.db, `insert into external_item_links(item_id,target_id,provider,home_space,subjects,external_key,snapshot,synced_at,revision)
      values(?,?,?,?,?,?,?,?,?)`, itemId, t.id, t.provider, homeOf(t), t.subjects, ext.key, snapshot, now(), ext.revision ?? null);
  if (!link) {
    const same = await sameInSpace(app, t, ext.key);
    if (same && t.scope !== "space") return;
    if (same) {
      await run(app.db, "update external_item_links set home_space=?,subjects=?,target_id=? where item_id=?", homeOf(t), t.subjects, t.id, same);
      await dropWrite(app, same, "这张单子改由团队订阅跟着，只读不回写");
      if ((await getItem(app, same)).status === "candidate") await upsertItem(app, same, { status, note: `「${def.label}」现在由团队订阅跟着` });
      link = await externalLink(app, t, ext.key);
    }
  }
  // omem 替人建的那张（loops/flows/requests/tickets.ts）已经挂在它的事项上，接着跟那一件，不另建。
  const made = !link && def.object ? await madeFor(app, t, `${pluginOf(t.provider)}:${def.object}`, ext.key) : undefined;
  if (!link && made) {
    await insertLink(made);
    return followed(made);
  }
  if (!link) {
    const owner = match ? await ownerOf(app, match, ext, t.user_id) : { userId: t.user_id, unmatched: false };
    const item = await upsertItem(app, undefined, {
      userId: owner.userId, spaceId: t.space_id, title: ext.title, kind: ext.kind,
      status: t.import_mode === "candidate" ? "candidate" : status, detail: externalDetail(ext, owner.unmatched), providerUrl: ext.url,
      note: `从「${def.label}」导入「${ext.title}」（${ext.key}） ${ext.url}`,
    });
    await insertLink(item.id);
    return followed(item.id);
  }
  const prev: ExternalItem = JSON.parse(link.snapshot);
  if (Date.parse(ext.updatedAt) < Date.parse(prev.updatedAt)) return;
  await run(app.db, "update external_item_links set snapshot=?,synced_at=?,revision=?,direction='pull' where item_id=?", snapshot, now(), ext.revision ?? null, link.item_id);
  // 几个来源都包括这张单子时，记最近读到它的那个：对象用它写明的登录读。
  if (t.scope === "space") await run(app.db, "update external_item_links set target_id=? where item_id=?", t.id, link.item_id);
  if (link.dismissed) return;
  await followed(link.item_id);
  if (link.snapshot === snapshot) return link.item_id;
  const local = await getItem(app, link.item_id);
  if (t.scope !== "space" && local.userId !== t.user_id || local.spaceId !== t.space_id) throw new Error("事项归属已变化");
  const write = await writeFor(app, local.id);
  if (write && write.revision !== ext.revision) {
    await run(app.db, "update external_item_links set error=? where item_id=?", "外部版本已变化，请重新核对", local.id);
    if (write.ask_id) await lapseAsk(app, write.ask_id, "外部版本已变化");
    await run(app.db, "update item_provider_writes set state='conflict',error=? where id=?", "外部版本已变化，请重新核对", write.id);
  }
  await upsertItem(app, local.id, {
    title: local.title === prev.title ? ext.title : undefined,
    detail: local.detail === externalDetail(prev, false) ? externalDetail(ext, false) : local.detail === externalDetail(prev, true) ? externalDetail(ext, true) : undefined,
    status: !write && local.status === localStatus(def, prev.status) ? status : local.status,
    // 挂着对象的，状态变化由对象写进时间线，这里只在事项自己变了时留一条。
    note: def.object ? undefined : `「${def.label}」更新：${ext.title}（${ext.status}） ${ext.url}${write && write.revision !== ext.revision ? "；回写因版本冲突暂停" : ""}`,
  });
  return local.id;
}

// Called with the same semantics as the lifecycle hooks. Candidate decisions are local only.
onItemStatus(async (app, before, after) => {
  const link = await linkFor(app, after.id);
  if (!link) return;
  if (before.status === "candidate") {
    await run(app.db, "update external_item_links set dismissed=? where item_id=?", Number(after.status === "cancelled"), after.id);
    return;
  }
  // 团队订阅只读，不回写。
  if ((await one<{ scope: string }>(app.db, "select scope from item_provider_targets where id=?", link.target_id))!.scope === "space") return;
  await dropWrite(app, after.id, "本地状态已变化");
  const t = await targetFor(app, after.userId, link.target_id);
  if (!t.enabled || t.space_id !== after.spaceId || link.dismissed) return;
  const def = providerFor(t.provider, t.space_id).def;
  if (!def.setStatus) return;
  const ext: ExternalItem = JSON.parse(link.snapshot);
  const matches = Object.keys(def.statuses).filter(s => localStatus(def, s) === after.status);
  if (matches.length !== 1 || matches[0] === ext.status) return;
  if (!ext.revision) {
    await addItemEvent(app, after.id, "provider", "外部条目缺少版本，回写已暂停", "host");
    return;
  }
  const writeId = newId("iw");
  await run(app.db, "insert into item_provider_writes(id,item_id,status,revision,state) values(?,?,?,?,?)",
    writeId, after.id, matches[0], ext.revision, t.mode === "direct" ? "ready" : "pending");
  if (t.mode === "confirm") {
    const ask = await createAsk(app, { runId: null, userId: after.userId, allowText: false,
      question: `要把「${def.label}」的 ${ext.key}「${after.title}」从 ${ext.status} 改为 ${matches[0]} 吗？\n${ext.url}`,
      options: [{ label: "确认回写" }, { label: "只改本地" }], context: { handler: "item-provider-write", item: after.id, writeId } });
    await run(app.db, "update item_provider_writes set ask_id=? where id=?", ask.id, writeId);
  }
  await addItemEvent(app, after.id, "provider", `回写 ${matches[0]}：${t.mode === "direct" ? "等待同步" : "等待确认"}`, "host");
});

export async function providerState(app: App, user: string, itemId: string) {
  const link = await linkFor(app, itemId);
  if (!link) return null;
  const item = await getItem(app, itemId);
  const target = withSubjects(await one<Target>(app.db, "select * from item_provider_targets where id=?", link.target_id))!;
  // 个人订阅只有订阅的人看得到；团队订阅的，看得到事项的人都看得到。
  if (target.scope === "space" ? !await itemAccess(app, user, item, "read") : item.userId !== user) throw new HttpError(404, "找不到事项");
  if (target.scope !== "space" && target.user_id !== user) throw new HttpError(404, "找不到订阅");
  await requirePerm(app, user, "space.read", item.spaceId);
  if (target.space_id !== item.spaceId) throw new HttpError(403, "事项空间已变化");
  return { target, syncedAt: link.synced_at, direction: link.direction, error: link.error, external: JSON.parse(link.snapshot) as ExternalItem, write: await writeFor(app, itemId) ?? null };
}

/** What the item page shows of the platform entry an item came from (GET /api/items/:id, /api/work/:id). */
export function externalView(state: NonNullable<Awaited<ReturnType<typeof providerState>>>) {
  const person = personOf(state.external.assignee);
  return {
    ...state.external, assignee: person ? personName(person) : undefined, provider: state.target.provider, providerLabel: itemProviders.get(state.target.provider)?.def.label ?? null,
    syncedAt: state.syncedAt, direction: state.direction, error: state.error, write: state.write,
  };
}

/** Local status changes on a linked item can schedule an action using the subscriber's connection. */
export async function checkProviderEdit(app: App, user: string, itemId: string) {
  const state = await providerState(app, user, itemId);
  if (state) await requirePerm(app, user, "memory.write", state.target.space_id);
}

// Bind the target to the connected accounts used on its first pull. A replacement login
// must never receive a write approved for the old account, even when its issue keys match.
function boundContext(app: App, t: Target, base: CallContext, writing: boolean) {
  const expected: Record<string, string> = JSON.parse(t.subjects);
  const subjects: Record<string, string> = {};
  const entry = itemProviders.get(t.provider);
  const ctx: CallContext = { ...base, async connection(provider) {
    const current = async () => (await findConnection(app, t.user_id, provider))?.accountId;
    const account = await current();
    const conn = await base.connection(provider);
    if (!conn) return null;
    if (!account || account !== await current() || (Object.hasOwn(expected, provider) ? expected[provider] !== account : writing))
      throw new HttpError(409, "连接账号已变化，请核对订阅");
    subjects[provider] = account;
    return { ...conn, async fetch(path, init) {
      base.signal.throwIfAborted();
      if (!(await targetFor(app, t.user_id, t.id)).enabled || itemProviders.get(t.provider) !== entry)
        throw new HttpError(409, "订阅或提供者已变化");
      if (await current() !== account) throw new HttpError(409, "连接账号已变化");
      return conn.fetch(path, init);
    } };
  } };
  return { ctx, subjects };
}

// Overlapping targets can contain the same external key. Serialize their pulls and writes.
const busy = new Set<string>();
const lockKey = (t: Target) => JSON.stringify([t.scope === "space" ? "" : t.user_id, t.space_id, t.provider]);
async function withTarget<T>(target: Target, fn: () => Promise<T>) {
  const id = lockKey(target);
  if (busy.has(id)) throw new HttpError(409, "订阅正在同步");
  busy.add(id);
  try { return await fn(); } finally { busy.delete(id); }
}

async function bounded<T>(signal: AbortSignal, work: Promise<T>) {
  signal.throwIfAborted();
  let abort!: () => void;
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work, deadline]); }
  finally { signal.removeEventListener("abort", abort); }
}

async function sendWrite(app: App, user: string, item: string, writeId: string, direct: boolean) {
  const state = await providerState(app, user, item);
  if (!state?.write || state.write.id !== writeId) throw new HttpError(409, "回写请求已变化");
  const { target, write, external } = state;
  if (!target.enabled || (direct && (target.mode !== "direct" || write.state !== "ready"))) throw new HttpError(409, "订阅或授权已变化");
  if (write.state === "conflict" || write.revision !== external.revision) throw new HttpError(409, "外部版本已变化");
  const entry = providerFor(target.provider, target.space_id);
  await targetFor(app, user, target.id);
  const setStatus = entry.def.setStatus;
  if (!setStatus || localStatus(entry.def, write.status) !== (await getItem(app, item)).status) throw new HttpError(409, "状态或提供者能力已变化");
  const { ctx } = boundContext(app, target, await entry.context(app, user, target.space_id, AbortSignal.timeout(30_000)), true);
  try {
    const response = await bounded(ctx.signal, setStatus({ ...ctx, idempotencyKey: write.id },
      { key: external.key, status: write.status, expectedRevision: write.revision }));
    const result = statusResult.parse(response);
    if (result.status !== write.status) throw new HttpError(409, "外部返回的状态与请求不一致");
    await tx(app.db, async () => {
      await run(app.db, "update external_item_links set snapshot=?,revision=?,synced_at=?,direction='push',error=null where item_id=?", JSON.stringify({ ...external, ...result, revision: result.revision }), result.revision ?? null, now(), item);
      await run(app.db, "delete from item_provider_writes where id=?", write.id);
      if (write.ask_id) await lapseAsk(app, write.ask_id, "这次回写已完成");
      await addItemEvent(app, item, "provider", `已回写 ${external.url}（${result.status}）`, "host");
    });
  } catch (e) {
    const message = (e as Error).message;
    const code = (e as { status?: number }).status;
    await tx(app.db, async () => {
      await run(app.db, "update external_item_links set direction='push',error=? where item_id=?", message, item);
      await run(app.db, "update item_provider_writes set state=?,error=? where id=?", code === 409 || code === 412 ? "conflict" : "failed", message, write.id);
      await addItemEvent(app, item, "provider", `回写暂停：${message}`, "host");
    });
    throw e;
  }
}

export async function decideProviderWrite(app: App, user: string, item: string, writeId: string, confirm: boolean) {
  const state = await providerState(app, user, item);
  if (!state?.write || state.write.id !== writeId) throw new HttpError(409, "回写请求已变化");
  await targetFor(app, user, state.target.id);
  return withTarget(state.target, async () => {
    if (confirm) await sendWrite(app, user, item, writeId, false);
    else {
      await run(app.db, "delete from item_provider_writes where id=?", writeId);
      if (state.write?.ask_id) await lapseAsk(app, state.write.ask_id, "已放弃这次回写");
      await addItemEvent(app, item, "provider", "已放弃这次回写", "user");
    }
    return { ok: true };
  });
}

/** 一个人自己的订阅，用他自己的连接读。 */
export const syncTarget = (app: App, user: string, id: string) => pullTarget(app, id, () => targetFor(app, user, id));
/** 团队订阅，用写明的那个人的登录读。 */
export const syncTeamTarget = (app: App, id: string) => pullTarget(app, id, () => teamTarget(app, id));

/** `load`：读出订阅现在的样子，核对它还在、还能用。 */
async function pullTarget(app: App, id: string, load: () => Target | Promise<Target>) {
  const t = await load(), team = t.scope === "space" ? t as TeamTarget & Target : null;
  return withTarget(t, async () => {
    if (!t.enabled) throw new HttpError(409, "订阅已暂停");
    const entry = providerFor(t.provider, t.space_id);
    const problem = team && await loginProblem(app, team);
    if (problem) {
      await reportLogin(app, team, problem);
      throw new HttpError(409, problem);
    }
    const signal = AbortSignal.timeout(30_000), base = await entry.context(app, t.user_id, t.space_id, signal);
    const match = team && await peopleMatcher(app, t.space_id, entry.plugin);
    let cursor = t.cursor;
    try {
      for (let page = 0; page < 10; page++) {
        // 团队订阅写明了用谁的登录，他换个账号登录照样读；个人订阅绑定第一次读时的账号。
        const { ctx, subjects } = team ? { ctx: await withTeamLogin(app, team, entry.plugin, base, (await entry.context(app, team.read_by, t.space_id, signal)).connection), subjects: {} } : boundContext(app, t, base, false);
        const result = pageSchema.parse(await bounded(ctx.signal, entry.def.pull(ctx, { target: t.target, cursor: cursor ?? undefined })));
        ctx.signal.throwIfAborted();
        const current = await load();
        if (!current.enabled || current.read_by !== t.read_by || current.import_mode !== t.import_mode || current.cursor !== cursor || itemProviders.get(t.provider) !== entry) throw new HttpError(409, "订阅或提供者已变化");
        if (!result.done && (!result.cursor || cursor === result.cursor)) throw new Error("分页游标没有推进");
        await tx(app.db, async () => {
          const identity = subjectsText(subjects);
          if (identity !== t.subjects && (t.subjects !== "{}" || await one(app.db, "select 1 from external_item_links where target_id=?", id)))
            throw new HttpError(409, "连接账号已变化，请核对订阅");
          t.subjects = identity;
          await run(app.db, "update item_provider_targets set subjects=? where id=?", t.subjects, id);
          const parents = new Map<string, string | undefined>();
          for (const ext of result.items) {
            const item = await applyExternal(app, t, entry.def, ext, match);
            if (item) parents.set(item, ext.parentKey);
          }
          for (const [child, key] of parents) {
            if (!key) continue;
            const parent = await externalLink(app, t, key);
            if (parent?.space_id !== t.space_id || parent.item_space !== t.space_id || parent.dismissed) continue;
            // Reparenting also writes to the old parent's timeline. Keep a manual link to another space private.
            const foreignParent = await one(app.db, `select 1 from items c join items p on p.id=c.parent_id
              where c.id=? and p.space_id<>?`, child, t.space_id);
            // 上下级要是同一个人的；负责人不同的两张单，关系看外部单子。
            if (team && (await getItem(app, child)).userId !== (await getItem(app, parent.item_id)).userId) continue;
            if (!foreignParent) await writeParent(app, child, parent.item_id, "agent");
          }
          cursor = result.cursor ?? cursor;
          await run(app.db, "update item_provider_targets set cursor=?,error=null where id=?", cursor, id);
        });
        if (result.done) break;
      }
      if (team) {
        await tx(app.db, () => assignOwners(app, t.space_id));
        await gradePulled(app, id);
        return { cursor };
      }
      const ready = await all<Write>(app.db, `select w.* from item_provider_writes w join external_item_links l on l.item_id=w.item_id
        where l.target_id=? and w.state='ready'`, id);
      for (const w of ready) await sendWrite(app, t.user_id, w.item_id, w.id, true);
    } catch (e) {
      await run(app.db, "update item_provider_targets set error=? where id=?", (e as Error).message, id);
      throw e;
    }
    return { cursor };
  });
}

/**
 * The schedule item-provider-sync (the items module's): nothing while that module is off. A status change still
 * asks to write back (onItemStatus above) and a confirmed one goes out; a direct one waits for the next sync.
 */
export async function syncItemProviders(app: App) {
  if (!moduleEnabled("items")) return;
  for (const t of await all<Target>(app.db, "select * from item_provider_targets where enabled=1")) {
    if (busy.has(lockKey(t)) || t.scope === "space" && !moduleEnabled("tracking")) continue;
    try { await (t.scope === "space" ? syncTeamTarget(app, t.id) : syncTarget(app, t.user_id, t.id)); }
    catch (e) { await run(app.db, "update item_provider_targets set error=? where id=?", (e as Error).message, t.id); }
  }
}

/**
 * 回调说到一个还没人跟的对象（plugins/hooks/hooks.ts）：把带来这种对象的订阅各同步一次，在订阅范围里的就进来。
 * 范围由插件的 `pull` 按订阅目标判断；同步的错误照常记在订阅上。
 */
extend("items", "unfollowedObject", async (app, kind) => {
  for (const t of await all<Target>(app.db, "select * from item_provider_targets where enabled=1")) {
    const def = itemProviders.get(t.provider)?.def;
    if (!def?.object || `${pluginOf(t.provider)}:${def.object}` !== kind || busy.has(lockKey(t)) || t.scope === "space" && !moduleEnabled("tracking")) continue;
    await (t.scope === "space" ? syncTeamTarget(app, t.id) : syncTarget(app, t.user_id, t.id)).catch(() => {});
  }
});

registerAskHandler("item-provider-write", async (app, ask, ctx) => {
  await decideProviderWrite(app, ask.userId, String(ctx.item), String(ctx.writeId), ask.choice === 0);
}, (_app, ask, _ctx, by) => {
  if (ask.userId !== by) throw new HttpError(403, "只能由订阅人确认回写");
});
