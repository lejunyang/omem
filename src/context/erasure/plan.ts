import { seqFilter, seqFlatMap, seqReduce } from "../../core/seq.ts";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { isHiddenPrivate, type PrivateKind } from "../../kernel/identity/visibility/private.ts";
import { channelErasures } from "../../kernel/channels/erasure-points.ts";
import { listPeers } from "../../kernel/peers/peers.ts";
import { itemAccess } from "../items/access.ts";
import { findItem } from "../items/store.ts";
import { json } from "../../core/util.ts";
import { ERASED } from "../../kernel/base/message-origins.ts";
import { materialBlock } from "../../kernel/identity/capture/blocks.ts";
import { citedFrom, ITEM_GONE, parts, runsOnlyAbout, type Cited, type CitedKind } from "./cited.ts";
import { ANSWER_GONE } from "./hide.ts";
import { detailOf, itemsOf, type Row } from "./rows.ts";
import { resolveScope, type Resolved, type Scope, type Targets } from "./scope.ts";

/** One thing on the list the person looks through before deleting: they can open it, and leave it out by its `key`. */
export type Listed = { key: string; kind: CitedKind | "source"; id: string; title: string; spaceId: string | null; space: string; link: string | null; /** For a chat taken in part: how many of its lines. */ lines?: number; /** Someone else's: a chat, of which only the lines about the person can be asked for. */ chat?: true };
export type Leftover = { what: "copies" | "sent" | "others" | "devices" | "backups" | "history" | "database" | "rewrite" | "stuck" | "sessions"; n: number; where: string };
export type Impact = {
  /** What is deleted itself. */
  targets: Listed[];
  /** Written from nothing else: deleted along. */
  only: Listed[];
  /** Resting on other things too: written again without this. Pages have the paragraphs citing it covered at once. */
  shared: Listed[];
  /** Records that carry pieces of it: found and cleaned after the person confirms. */
  traces: { kind: "note" | "index" | "quote" | "share" | "decision" | "run"; label: string; n: number }[];
  /** What cannot be cleaned from here, and where it is. */
  beyond: Leftover[];
  /** Someone else brought these in: only a manager of their space can delete them. `shared`: others collect them too, only this person's part is withdrawn. */
  apply: Listed[];
  withdraw: Listed[];
  /** Something in a space they manage that is not their own: they have to say why. */
  needsReason: boolean;
};
export type Plan = { resolved: Resolved; targets: Targets; cited: Cited[]; runs: Set<string> };

const places = (n: number) => Array.from({ length: n }, () => "?").join(",");

/** What a deletion covers now; `except`: the keys the person unticked. */
export async function makePlan(app: App, userId: string, scope: Scope, except: ReadonlySet<string> = new Set()): Promise<Plan> {
  const resolved = await resolveScope(app, userId, scope);
  for (const id of [...resolved.targets.keys()]) if (except.has(`source:${id}`)) { resolved.targets.delete(id); resolved.messages.delete(id); }
  const runs = await runsOnlyAbout(app, resolved.targets);
  const cited = (await citedFrom(app, resolved.targets, runs)).filter((c) => !except.has(`${c.kind}:${c.id}`));
  return { resolved, targets: resolved.targets, cited, runs };
}

/**
 * A deletion carried out already, over what is here now: its materials that are back, and what cites them without being
 * on its list. Null when there is nothing. What was let in again (“别再收” lifted) and collected anew is no longer its.
 */
export async function planAgain(app: App, e: Row): Promise<Plan | null> {
  const items = await itemsOf(app, e.id), kept = new Set(json<string[]>(e.kept, [])), targets: Targets = new Map(), messages: Resolved["messages"] = new Map();
  let back = false;
  for (const t of items) if (t.kind === "source" && t.class === "target") {
    const s = await one<{ space_id: string; uri: string; origin_key: string | null; text: string }>(app.db, "select space_id, uri, origin_key, text from sources where id = ? and deleted_at is null", t.ref), { lines } = detailOf(t);
    if (!lines) {
      if (s && !await materialBlock(app, { spaceId: s.space_id, userId: e.user_id }, { uri: s.uri, originKey: s.origin_key })) continue;
      if (s) back = true;
      targets.set(t.ref, null);
      continue;
    }
    const at = new Set(lines.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i))), text = s?.text.split("\n") ?? [];
    const said = new Map([...at].flatMap((n) => { const id = /\(([\w-]+)\)$/.exec(text[n - 1] ?? "")?.[1]; return id ? [[n, id] as const] : []; }));
    if ([...at].some((n) => text[n - 1] && !text[n - 1].startsWith(ERASED))) back = true;
    targets.set(t.ref, at);
    messages.set(t.ref, said);
  }
  const known = new Set(items.flatMap((i) => (["masked", "rewrite", "left"].includes(i.state) ? [`${i.kind}:${i.ref}`] : []))), runs = await runsOnlyAbout(app, targets);
  const cited = (await touchable(app, e.user_id, await citedFrom(app, targets, runs)))
    .filter((c) => !kept.has(`${c.kind}:${c.id}`) && !known.has(`${c.kind}:${c.id}`) && ![ERASED, ITEM_GONE, ANSWER_GONE].includes(c.title));
  return back || cited.length ? { resolved: { targets, messages, apply: [], shared: [], managed: false }, targets, cited, runs } : null;
}

/** Of what was written, this person's to see, and so to delete along: never what is in someone else's personal space. */
export async function touchable(app: App, userId: string, cited: Cited[]): Promise<Cited[]> {
  const access = await capabilityAccess(app, userId), spaces = new Map<string, boolean>();
  const open = async (id: string) => { if (!spaces.has(id)) spaces.set(id, await can(app, userId, "space.read", id)); return spaces.get(id)!; };
  return seqFilter(cited, (c) => mayTouch(app, userId, c, open, access));
}
async function mayTouch(app: App, userId: string, c: Cited, open: (space: string) => boolean | Promise<boolean>, access: Awaited<ReturnType<typeof capabilityAccess>>): Promise<boolean> {
  if (c.kind === "answer") return !!await one(app.db, "select 1 from messages m join conversations v on v.id = m.conversation_id where m.id = ? and v.user_id = ?", c.id, userId);
  if (c.itemId || c.kind === "item") {
    const item = await findItem(app, c.itemId ?? c.id);
    if (item && !await itemAccess(app, userId, item, "read", access)) return false;
  }
  if (c.spaceId === null) return true;
  const kind: PrivateKind | null = c.kind === "memory" || c.kind === "page" || c.kind === "item" ? c.kind : null;
  return await open(c.spaceId) && !(kind && await isHiddenPrivate(app, userId, kind, c.id));
}

const enc = (id: string) => id.split("/").map(encodeURIComponent).join("/");
function linkOf(c: { kind: string; id: string; itemId?: string | null }): string | null {
  if (c.kind === "source") return `#/sources/${encodeURIComponent(c.id)}`;
  if (c.kind === "page") return `#/wiki/${enc(c.id)}`;
  if (c.kind === "memory") return "#/memory";
  if (c.kind === "item" || c.itemId) return `#/work/${encodeURIComponent(c.itemId ?? c.id)}`;
  return null;
}

export async function describe(app: App, userId: string, plan: Plan): Promise<Impact> {
  const names = new Map((await all<{ id: string; name: string }>(app.db, "select id, name from spaces")).map((s) => [s.id, s.name]));
  const listed = (c: { kind: Listed["kind"]; id: string; title: string; spaceId: string | null; itemId?: string | null }, more: Partial<Listed> = {}): Listed =>
    ({ key: `${c.kind}:${c.id}`, kind: c.kind, id: c.id, title: c.title, spaceId: c.spaceId, space: names.get(c.spaceId ?? "") ?? "", link: linkOf(c), ...more });
  const sources = (ids: string[]) => seqFlatMap([...parts(ids)], (p) => all<{ id: string; title: string; spaceId: string; type: string }>(app.db, `select id, title, space_id spaceId, kind type from sources where id in (${places(p.length)}) order by title`, ...p));
  const own = await touchable(app, userId, plan.cited);
  return {
    targets: (await sources([...plan.targets.keys()])).map((s) => { const at = plan.targets.get(s.id); return listed({ kind: "source", ...s }, at ? { lines: at.size } : {}); }),
    only: own.filter((c) => c.only).map((c) => listed(c)),
    shared: own.filter((c) => !c.only).map((c) => listed(c)),
    traces: await traces(app, plan),
    beyond: await beyond(app, plan, plan.cited.length - own.length),
    apply: (await sources(plan.resolved.apply)).map((s) => listed({ kind: "source", ...s }, s.type === "chat" ? { chat: true } : {})),
    withdraw: (await sources(plan.resolved.shared)).map((s) => listed({ kind: "source", ...s })),
    needsReason: plan.resolved.managed,
  };
}

const count = (app: App, sql: string, ids: readonly string[]) => seqReduce([...parts(ids)], async (n, p) => n + (await one<{ n: number }>(app.db, `${sql} in (${places(p.length)})`, ...p))!.n, 0);

/** Counted through indexes only; how many of the other runs and judgements carry pieces is known once they were gone through. */
async function traces(app: App, plan: Plan): Promise<Impact["traces"]> {
  const ids = [...plan.targets.keys()], answers = plan.cited.flatMap((c) => (c.kind === "answer" ? [c.id] : []));
  const runs = [...await relatedRuns(app, plan)];
  const rows: Impact["traces"] = [
    { kind: "note", label: "材料标注", n: await count(app, "select count(*) n from source_notes where source_id", ids) },
    { kind: "index", label: "检索索引和向量", n: await count(app, "select count(*) n from chunks where source_id", ids) },
    { kind: "quote", label: "引用时留下的原文", n: await count(app, "select count(*) n from cite_anchors where source_id", ids) },
    { kind: "share", label: "分享链接里的快照", n: (await sharesOf(app, answers)).length },
    { kind: "decision", label: "判断记录", n: await count(app, "select count(*) n from decisions where ref", [...runs, ...ids]) },
    { kind: "run", label: "读过它的运行记录", n: runs.length },
  ];
  return rows.filter((r) => r.n);
}

/** The share links whose snapshot was made for one of these answers. */
export const sharesOf = (app: App, answers: string[]) => seqFlatMap([...parts(answers)], async (p) => (await all<{ id: string }>(app.db, `select id from shares where revoked_at is null and message_id in (${places(p.length)})`, ...p)).map((r) => r.id));

/** The runs known to have read it, from who wrote from it and which copy was read by whom: what the sweep starts from. */
export async function relatedRuns(app: App, plan: Pick<Plan, "targets" | "cited" | "runs">): Promise<Set<string>> {
  const out = new Set(plan.runs), ids = [...plan.targets.keys()];
  for (const c of plan.cited) if (c.runId) out.add(c.runId);
  for (const p of parts(ids)) for (const table of ["source_reads", "chat_reads", "decision_sweeps"])
    for (const r of await all<{ run_id: string | null }>(app.db, `select distinct run_id from ${table} where source_id in (${places(p.length)})`, ...p)) if (r.run_id) out.add(r.run_id);
  return out;
}

async function beyond(app: App, plan: Plan, others: number): Promise<Leftover[]> {
  const out: Leftover[] = [];
  const ids = [...plan.targets.keys()];
  const copies = await seqReduce([...parts(ids)], async (n, p) => n + (await one<{ n: number }>(app.db, `select count(*) n from sources o where o.deleted_at is null and o.origin_key in (select origin_key from sources where origin_key is not null and id in (${places(p.length)}))`, ...p))!.n, 0) - (await seqFilter(ids, (id) => one(app.db, "select 1 from sources where id = ? and origin_key is not null", id))).length;
  if (copies > 0) out.push({ what: "copies", n: copies, where: "别人自己采的那份，由他们自己删" });
  const runs = [...new Set(plan.cited.flatMap((c) => (c.runId ? [c.runId] : [])))];
  const sent = await seqReduce(channelErasures(), async (n, c) => n + await c.sentBy(app, runs), 0);
  if (sent) out.push({ what: "sent", n: sent, where: "读过它的那几次运行已经发出去的消息" });
  if (others > 0) out.push({ what: "others", n: others, where: "写在别人名下或你看不到的空间里，由他们自己处理" });
  return [...out, ...elsewhere(app, plan.cited.some((c) => c.kind === "page"))];
}

/** Until `omem erase-history` (history/). */
export const IN_HISTORY: Leftover = { what: "history", n: 1, where: "知识库的历史文件里还有页面原来的内容，网页和接口不再给出，等 omem 的主人统一清理" };

/** Whole copies of the data that a deletion here does not reach. */
export function elsewhere(app: App, pages: boolean): Leftover[] {
  const out: Leftover[] = [];
  if (pages) out.push(IN_HISTORY);
  const home = dirname(app.home), name = `${basename(app.home)}.bak-`;
  const backups = existsSync(home) ? readdirSync(home).filter((f) => f.startsWith(name)).length : 0;
  if (backups) out.push({ what: "backups", n: backups, where: `数据目录旁边的旧副本（${name}…），要手动删` });
  const devices = listPeers(app).length + app.config.backups.length;
  if (devices) out.push({ what: "devices", n: devices, where: "同步过的其他设备和备份目录：它们下一次和这台同步时各自删掉" });
  return out;
}
