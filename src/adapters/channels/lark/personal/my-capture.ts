import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { personalSpaceId } from "../../../../core/users.ts";
import { HttpError } from "../../../../core/util.ts";
import {
  CAPTURE_FIELDS, CAPTURE_KINDS, COLLECT_LABELS, SCOPE_LABELS, captureRules, captureSettings, kindScope, saveCaptureRule, saveCaptureSetting, tryCondition,
  type CaptureCondition, type CaptureField, type CaptureKind, type CaptureScope, type CaptureSetting, type Decided, type Origin, type TargetKind,
} from "../../../../kernel/identity/capture/rules.ts";
import { memberHomingOn } from "../../../../context/sources/intake/member-homing.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import type { CapturePolicy } from "../../../../core/config.ts";
import { usableFeatures } from "../../../../kernel/identity/connections/connections.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { findConnection } from "../../../../kernel/identity/vault.ts";
import { asThem, describeDocRule, parseDocRule } from "../docs/lark-doc-filter.ts";
import { findLarkDoc } from "../docs/links.ts";
import { chatTypes, otherKinds } from "../lark-member-capture.ts";
import { larkConfig } from "../module/config.ts";
import { chatCapture, getSubscriptions, kindPoliciesOf, listLarkChats, type LarkChat } from "./chats.ts";

/**
 * Each person's own view of their capture settings and rules, and changing them: for the account page and the assistant
 * (tools/my-capture.ts). What is here already is in kept.ts.
 */

export function myCapture(app: App, userId: string) {
  const settings = captureSettings(app, userId, "lark"), rules = captureRules(app, userId);
  const names = Object.assign(Object.fromEntries(settings.filter((s) => s.name).map((s) => [s.target, s.name])), ...rules.map((r) => namesIn(r.conditions))) as Record<string, string>;
  return {
    settings, rules: rules.map((r) => ({ ...r, says: describeCondition(r.conditions, (id) => names[id] ?? (/^oc_/.test(id) ? "一个会话" : "一篇文档或一个目录")) })),
    /** What the chats and documents named in the rules are called, as far as known. */
    names,
    /** What each kind does while nothing else is said: how chats are collected, and who all of them are for. */
    defaults: kindPoliciesOf(app, userId), scopes: defaultScopes(app, userId),
    reads: reads(app, userId),
    kinds: CAPTURE_KINDS, fields: CAPTURE_FIELDS, collect: COLLECT_LABELS, scope: SCOPE_LABELS,
  };
}

/** Theirs while nothing is said. A member who turned filing into team spaces off, or has no team space to file into, keeps their documents. */
export function defaultScopes(app: App, userId: string): Record<CaptureKind, CaptureScope> {
  const host = userId === hostAccount(app).userId;
  const of = (kind: CaptureKind) => (kind === "doc" && !host && !memberHomingOn(app, userId) ? "mine" : kindScope(host, kind));
  return Object.fromEntries(Object.keys(CAPTURE_KINDS).map((kind) => [kind, of(kind as CaptureKind)])) as Record<CaptureKind, CaptureScope>;
}

const FEATURE = { group: "messages", p2p: "messages-p2p", docs: "docs", calendar: "calendar", minutes: "minutes" } as const;
/**
 * What of their Feishu is read at all now. `host`: the owner's, which 设置 → 采集 decides (`subscribed`: only the chats
 * he subscribed to); a member's are their own switches, over what they granted.
 */
function reads(app: App, userId: string) {
  type Kind = keyof typeof FEATURE;
  const kinds = Object.keys(FEATURE) as Kind[];
  if (userId === hostAccount(app).userId) {
    const c = larkConfig(app).capture, chats = c.mode !== "off";
    const on: Record<Kind, boolean> = { group: chats, p2p: chats, docs: c.recentDocs, calendar: c.calendar, minutes: c.minutes };
    return { host: true, connected: true, expired: false, subscribed: c.mode === "subscribed", granted: kinds, on: kinds.filter((k) => on[k]) };
  }
  const connection = findConnection(app, userId, "lark"), features = connection ? usableFeatures(app, connection) : [];
  const on = [...chatTypes(app, userId, features), ...otherKinds(app, userId, features)];
  return { host: false, connected: connection?.status === "active", expired: !!connection && connection.status !== "active", subscribed: false, granted: kinds.filter((k) => features.includes(FEATURE[k])), on: kinds.filter((k) => on.includes(k)) };
}

/** Their recently active chats as Feishu lists them now; none of what is said in them is asked for. */
function listed(app: App, userId: string): Promise<{ chats: LarkChat[]; on: (c: LarkChat) => boolean }> {
  return asThem(app, userId, async () => {
    if (userId === hostAccount(app).userId) {
      const { mode, exclude } = larkConfig(app).capture, subscribed = new Set(getSubscriptions(app).map((s) => s.chatId));
      return { chats: await listLarkChats(app, 1), on: (c) => !exclude.includes(c.chatId) && (mode === "all" || subscribed.has(c.chatId)) };
    }
    const connection = findConnection(app, userId, "lark"), features = connection ? usableFeatures(app, connection) : [];
    const types = [...(features.includes("messages") ? ["group"] : []), ...(features.includes("messages-p2p") ? ["p2p"] : [])];
    if (!types.length) throw new HttpError(400, "还没有连接飞书，或没有授权读取消息：到账号页连接飞书");
    const on = chatTypes(app, userId, features);
    return { chats: await listLarkChats(app, 1, types.join(",")), on: (c) => on.includes(c.mode === "p2p" ? "p2p" : "group") };
  });
}

/** `on`: whether capture reads chats like this one at all now; then what is done with it, and why. */
export type MyChat = Omit<LarkChat, "mode"> & { on: boolean; collect: Decided<CapturePolicy>; scope: Decided<CaptureScope> };
export async function myChats(app: App, userId: string): Promise<MyChat[]> {
  const { chats, on } = await listed(app, userId);
  const capture = chatCapture(app, userId);
  return chats.filter((c) => c.kind !== "own-bot").map(({ mode, ...c }) => {
    const does = capture(c);
    return { ...c, on: on({ ...c, mode }), collect: does.policy, scope: does.scope };
  });
}

/** Which of the recent chats a rule would match, before it is saved; `maybe`: it takes what is said in them to tell. */
export async function tryRule(app: App, userId: string, conditions: CaptureCondition) {
  const { chats } = await listed(app, userId);
  const capture = chatCapture(app, userId), c = withTokens(conditions);
  const found = chats.filter((x) => x.kind !== "own-bot").map((x) => ({ chatId: x.chatId, name: x.name, match: tryCondition(c, capture(x).facts) }));
  return { looked: found.length, matches: found.filter((x) => x.match === "yes"), maybe: found.filter((x) => x.match === "maybe") };
}

/** A link pasted as a target becomes the id conditions compare with; a folder says that it is one. */
function targetOf(input: string): string {
  const doc = parseDocRule(input);
  return doc ? (doc.kind === "folder" ? `folder:${doc.token}` : doc.token) : input;
}
/** The same for a link pasted into a rule being written, with what it is called as far as their login can read it. */
export async function lookUpTarget(app: App, userId: string, link: string): Promise<{ target: string; name: string }> {
  const doc = parseDocRule(link);
  if (!doc) throw new HttpError(400, "认不出这个链接：贴飞书文档、知识库页面、知识库首页或云空间文件夹的链接");
  return { target: targetOf(link), name: (await describeDocRule(app, userId, doc)).title ?? doc.url };
}
const namesIn = (c: CaptureCondition): Record<string, string> =>
  "all" in c || "any" in c ? Object.assign({}, ...("all" in c ? c.all : c.any).map(namesIn)) : "not" in c ? namesIn(c.not) : c.field === "target" ? c.names ?? {} : {};
function withTokens(c: CaptureCondition): CaptureCondition {
  if ("all" in c) return { all: c.all.map(withTokens) };
  if ("any" in c) return { any: c.any.map(withTokens) };
  if ("not" in c) return { not: withTokens(c.not) };
  return c.field === "target" ? { ...c, value: Array.isArray(c.value) ? c.value.map(targetOf) : targetOf(String(c.value)) } : c;
}
export const saveMyRule = (app: App, userId: string, patch: Parameters<typeof saveCaptureRule>[2], id?: string) =>
  saveCaptureRule(app, userId, { ...patch, ...(patch.conditions ? { conditions: withTokens(patch.conditions) } : {}) }, id);

/**
 * One chat (by id) or document, page, folder or knowledge base (by link). What it says about who it is for holds for
 * what is here already too; `filed`: copies already filed in a team space out of their capture, which stay there.
 */
export async function setMine(app: App, userId: string, target: string, patch: { name?: string; collect?: CapturePolicy | null; scope?: CaptureScope | null }) {
  const doc = parseDocRule(target);
  if (!doc && !/^oc_[\w-]+$/.test(target)) throw new HttpError(400, "填会话的 chat_id（oc_ 开头），或飞书文档、知识库、文件夹的链接");
  const kind: TargetKind = doc?.kind ?? "chat", id = doc?.token ?? target;
  const known = captureSettings(app, userId, "lark").find((s) => s.kind === kind && s.target === id)?.name;
  const name = patch.name ?? known ?? (doc ? (await describeDocRule(app, userId, doc)).title : one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ?", id)?.name);
  const setting = saveCaptureSetting(app, userId, "lark", { kind, target: id, url: doc?.url, ...patch, name });
  const personal = personalSpaceId(userId);
  if (patch.scope !== undefined) {
    const here = doc ? [(await findLarkDoc(app, personal, doc.url).catch(() => undefined))?.id].flatMap((x) => x ?? [])
      : all<{ id: string }>(app.db, "select id from sources where space_id = ? and deleted_at is null and (uri = ? or uri >= ? and uri < ?) order by uri", personal, `lark:${id}`, `lark:${id}@`, `lark:${id}A`).map((s) => s.id);
    for (const s of here) await extensions("captureScopes")[0].chooseScope(app, userId, s, patch.scope);
  }
  const filed = patch.scope && patch.scope !== "shared" ? all<{ id: string; space: string }>(app.db, `select s.id, s.space_id "space" from sources s join source_routes r on r.source_id = s.id
    where s.uri = ? and s.space_id <> ? and r.origin_space = ? and s.deleted_at is null`, doc?.url ?? `lark:${id}`, personal, personal).map((s) => findSpace(app, s.space)?.name ?? s.space) : [];
  return { setting, filed };
}

// ---- in words ----------------------------------------------------------------------

const OPS: Record<string, string> = { equals: "是", in: "是", contains: "包含", startsWith: "开头是", endsWith: "结尾是" };
/** `named`: what a chat or document is called; the assistant gets the ids, which it needs for changing a rule. */
export function describeCondition(c: CaptureCondition, named = (id: string) => id): string {
  const inside = (x: CaptureCondition) => ("all" in x || "any" in x ? `（${describeCondition(x, named)}）` : describeCondition(x, named));
  if ("all" in c) return c.all.map(inside).join("，并且");
  if ("any" in c) return c.any.map(inside).join("，或者");
  if ("not" in c) return `不是（${describeCondition(c.not, named)}）`;
  const label: string = CAPTURE_FIELDS[c.field as CaptureField];
  if (c.op === "is") return c.value ? label : `不是${label}`;
  const values = [c.value].flat().map(String);
  return `${label}${OPS[c.op]} ${values.map((v) => (c.field === "kind" ? CAPTURE_KINDS[v as CaptureKind] : c.field === "target" ? named(v) : v)).join("、")}`;
}
export const because = (o: Origin) => (o.by === "setting" ? "单独设的" : o.by === "rule" ? `规则“${o.name}”` : "默认");
export const describeKnobs = (r: { collect: CapturePolicy | null; scope: CaptureScope | null }) =>
  [r.collect && `收集：${COLLECT_LABELS[r.collect]}`, r.scope && `范围：${SCOPE_LABELS[r.scope]}`].filter(Boolean).join("，") || "没有单独设";
export const describeSetting = (s: CaptureSetting) => `${s.name || s.url || s.target}（${s.target}）：${describeKnobs(s)}`;
