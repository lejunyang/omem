import { seqEach, seqFilter, seqMap } from "../../../core/seq.ts";
import { chatBinding } from "../../../kernel/identity/capture-space.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx, withinTx, dbEvent } from "../../../core/db.ts";
import { findSpace, getSpace, listSpaces } from "../../../core/spaces.ts";
import { OWNER } from "../../../core/users.ts";
import { roleTools } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { memberToolAccess } from "../../../kernel/identity/tools.ts";
import { HttpError, json, newId, now, sha256 } from "../../../core/util.ts";
import { createRun, updateQueuedRun } from "../../../kernel/agent/run/runs.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { personalSpaceOwner, spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { conditionHolds, OPS } from "../../../kernel/base/conditions.ts";
import { getSource, originKeyOf, purgeSource, sourceText, type UpsertInput } from "../store.ts";
import { reindexSourceRows } from "../../search/rows/materials.ts";
import { APPEND_ONLY } from "../links/anchor.ts";
import { indexItems } from "../../search/rows/store.ts";
import { vectorIndex } from "../../search/vectors/vectors.ts";
import { kbHomeFor, pinned } from "./kb-home.ts";
import { judgedForTeam, memberOfSpace } from "./member-homing.ts";
import { channelMaterialsOf } from "../../../kernel/channels/material-points.ts";
import { storedChannelSemantics } from "../../../kernel/channels/stored-semantics.ts";
import { privatelyHeld } from "../../../kernel/identity/visibility/private.ts";

export const ARCHIVE_FIELDS = { kind: "材料类型", title: "标题 / 群名", uri: "网址 / 路径", text: "正文", channel: "采集渠道", "meta.wikiSpaceName": "知识库名称", "meta.wikiParentTitle": "所在目录", "meta.wikiPath": "上级目录路径" } as const;
export const ARCHIVE_FIELD_HELP: Record<keyof typeof ARCHIVE_FIELDS, string> = {
  kind: "材料本身的类型，例如文档、聊天、网页；从中文选项中选择。",
  title: "材料标题；聊天材料使用会话名，历史聊天可能带月份。不会读取正文。",
  uri: "材料的网址或文件路径，可按网站域名、目录名、文件名匹配。",
  text: "已经采集并转成可读文本的完整正文；聊天材料是已保存的聊天记录，不包含尚未采集的内容。",
  channel: "材料来自哪里，例如飞书、网页或本地文件；不需要填写程序名。",
  "meta.wikiSpaceName": "飞书知识库的名称，不是 omem 的目标空间名。",
  "meta.wikiParentTitle": "飞书文档直接所属目录的名称，例如“周会”。",
  "meta.wikiPath": "从顶层到直接父目录的完整中文路径，例如“项目 A / 周会 / Q3”，不含当前文档标题；用“包含 项目 A”可匹配该目录下各层文档。",
};
export const ARCHIVE_CHANNELS = { lark: "飞书", onebot: "QQ / 微信", web: "网页", file: "本地文件", note: "手动笔记" } as const;
export const ARCHIVE_KINDS = { doc: "文档", chat: "聊天", note: "笔记", web: "网页", image: "图片", event: "日程", meeting: "妙记 / 会议" } as const;
type Field = keyof typeof ARCHIVE_FIELDS;
export type ArchiveCondition = { field: Field; op: (typeof OPS)[number]; value: string | boolean | string[] } | { all: ArchiveCondition[] } | { any: ArchiveCondition[] } | { not: ArchiveCondition };
export const archiveCondition: z.ZodType<ArchiveCondition> = z.lazy(() => z.union([
  z.object({ field: z.enum(Object.keys(ARCHIVE_FIELDS) as [Field, ...Field[]]), op: z.enum(["equals", "contains", "startsWith", "endsWith", "in", "is"]), value: z.union([z.string().max(2000), z.boolean(), z.array(z.string().max(2000)).max(100)]).describe(`kind 的取值：${JSON.stringify(ARCHIVE_KINDS)}，采集渠道：${JSON.stringify(ARCHIVE_CHANNELS)}。使用键名匹配。`) }).superRefine((c, ctx) => {
    if (!["kind", "channel"].includes(c.field)) return;
    if (!["equals", "in"].includes(c.op)) { ctx.addIssue({ code: "custom", message: "材料类型和采集渠道请使用“是”或“是其中之一”" }); return; }
    const choices = c.field === "kind" ? ARCHIVE_KINDS : ARCHIVE_CHANNELS;
    const values = Array.isArray(c.value) ? c.value : [c.value];
    if (values.some(v => typeof v !== "string" || !Object.hasOwn(choices, v)))
      ctx.addIssue({ code: "custom", path: ["value"], message: `请使用有效选项 ${Object.keys(choices).join("、")}；文档是 doc。` });
  }),
  z.object({ all: z.array(archiveCondition).min(1).max(30) }), z.object({ any: z.array(archiveCondition).min(1).max(30) }), z.object({ not: archiveCondition }),
]));
export const archiveRuleSchema = z.object({ name: z.string().trim().min(1).max(60), description: z.string().max(2000).default(""), enabled: z.boolean().default(false), target: z.string().min(1), conditions: archiveCondition });
export type ArchiveRule = Omit<z.infer<typeof archiveRuleSchema>, "conditions"> & { id: string; conditions: ArchiveCondition | null; migrationNote?: string };
async function orderedRules(app: App) {
  return all<{ id: string; body: string }>(app.db, "select id, body from archive_rules order by rowid");
}
export async function listArchiveRules(app: App): Promise<ArchiveRule[]> {
  return (await orderedRules(app)).map(r => {
    const body = json<Record<string, unknown>>(r.body, {});
    const parsed = archiveRuleSchema.safeParse(body);
    if (parsed.success) return { ...parsed.data, id: r.id };
    return { ...archiveRuleSchema.omit({ conditions: true }).parse(body), id: r.id, enabled: false, conditions: null, migrationNote: "旧条件包含已移除的字段，已停用。请用名称和目录重新设置条件后保存。" };
  });
}
export async function saveArchiveRule(app: App, input: unknown, id = newId("ar")) {
  const body = archiveRuleSchema.parse(input);
  return withinTx(app.db, async () => {
    if ((await getSpace(app, body.target)).kind === "worktree") throw new HttpError(400, "不能归档到临时工作区");
    // Bound condition depth; archive rules do not execute regular expressions on long originals.
    const validate = (c: ArchiveCondition, depth = 0) => {
      if (depth > 8) throw new HttpError(400, "条件嵌套不能超过 8 层");
      if ("all" in c || "any" in c) ("all" in c ? c.all : c.any).forEach(x => validate(x, depth + 1));
      else if ("not" in c) validate(c.not, depth + 1);
      else if (c.op === "matches") throw new HttpError(400, "归档条件请使用包含、前缀或后缀，避免对长正文执行正则");
    };
    validate(body.conditions);
    await run(app.db, "insert into archive_rules(id,body) values(?,?) on conflict(id) do update set body=excluded.body", id, JSON.stringify(body));
    return { ...body, id };
  });
}
/** Rules match top-down; the order is the table's row order, so reordering rewrites the rows. */
export async function orderArchiveRules(app: App, ids: string[]) {
  await tx(app.db, async () => {
    const rows = await orderedRules(app);
    if (ids.length !== rows.length || rows.some((r) => !ids.includes(r.id))) throw new HttpError(409, "归档规则已变化，请刷新后再排序");
    await run(app.db, "delete from archive_rules");
    for (const id of ids) await run(app.db, "insert into archive_rules(id, body) values(?, ?)", id, rows.find((r) => r.id === id)!.body);
  });
  return listArchiveRules(app);
}
export function archiveChannel(input: Pick<UpsertInput, "uri" | "kind" | "meta">): string | undefined {
  if (input.uri.startsWith("lark:") || input.meta?.via === "lark-cli") return "lark";
  if (input.uri.startsWith("onebot:")) return "onebot";
  try { if (/(^|\.)(feishu\.cn|larkoffice\.com|larksuite\.com)$/.test(new URL(input.uri).hostname)) return "lark"; } catch {}
  if (input.kind === "web") return "web";
  if (input.uri.startsWith("note/")) return "note";
  if (input.meta?.original || input.meta?.directoryRoot || /^(file:|\/|[A-Za-z]:[\\/])/.test(input.uri)) return "file";
  return undefined;
}
export function matchesArchive(c: ArchiveCondition | null, input: UpsertInput): boolean {
  return c !== null && conditionHolds(c, (field: Field) => !Object.hasOwn(ARCHIVE_FIELDS, field) ? undefined
    : field === "channel" ? archiveChannel(input) : field.startsWith("meta.") ? input.meta?.[field.slice(5)] : input[field as "kind" | "title" | "uri" | "text"]) === true;
}
/** Route reason when the owner asks for material to be judged again (the archivist decides, not a sibling). */
export const RECHECK = "本人请求重新判断";
/** Route reason prefix when new evidence sent a source back to the archivist (src/context/sources/intake/homing.ts). */
export const REJUDGE = "有新旁证，重新判断";
/** Ask for a judgement now, whatever was decided before. */
export async function judgeAgain(app: App, id: string, spaceId: string) {
  await run(app.db, "insert into source_routes(source_id,origin_space,mode,reason,pending) values(?,?,'fallback',?,1) on conflict(source_id) do update set pending=1,decision_hash=null,mode='fallback',reason=excluded.reason", id, spaceId, RECHECK);
  await queueArchive(app, id, { soon: true });
}
const askedAgain = (reason: string) => reason === RECHECK || reason.startsWith(REJUDGE);
export type Route = { source_id: string; origin_space: string; mode: "manual" | "binding" | "rule" | "ai" | "fallback"; reason: string; rule_id: string | null; decision_hash: string | null; pending: number; ingest: number; verdict?: string | null; suggested?: string | null };
export async function sourceRoute(app: App, id: string) { return one<Route>(app.db, "select * from source_routes where source_id=?", id); }
export async function routedSource(app: App, origin: string, uri: string) {
  return one<{ id: string; space_id: string }>(app.db, "select s.id,s.space_id from source_locations l join sources s on s.id=l.source_id where l.origin_space=? and l.uri=? and s.deleted_at is null", origin, uri);
}
async function matchedRule(app: App, input: UpsertInput) {
  return (await listArchiveRules(app)).find(r => r.enabled && matchesArchive(r.conditions, input));
}

/** Called before storing captured material. Explicit imports never opt into automatic routing. */
/**
 * A one-to-one chat (with a colleague, a bot, the assistant). It never leaves the space it is in by
 * inference: what two people said in private does not become readable to a business space's members
 * because a model found it on topic. Only the owner moves one (by hand, a chat binding or a rule).
 * Material stored without its kind of chat goes by what capture recorded about the chat.
 */
export async function isPrivateChat(app: App, s: { kind: string; meta?: Record<string, unknown> | null }) {
  if (s.kind !== "chat") return false;
  const { chatKind, chatMode, chatId } = s.meta ?? {};
  if (chatKind || chatMode) return chatKind === "p2p" || chatMode === "p2p";
  return typeof chatId === "string" && await storedChannelSemantics("lark")?.capturedGroup(app, chatId) === false;
}
export const PRIVATE_CHAT_REASON = "私聊留在原处，只由本人手动归档";
const PRIVATE_REASON = "仅私下，不参与归档判断";
/** Who the person this material was captured for said it is for (kernel/identity/capture/rules.ts), when they said so. A file sent in a chat goes as the chat does. */
async function saidScope(app: App, s: { uri: string; spaceId: string; meta?: Record<string, unknown> | null }) {
  const chat = s.meta?.captureScope ? undefined : /^([a-z]+:[^/@]+)\//.exec(s.uri)?.[1];
  const meta = chat ? json<Record<string, unknown>>((await one<{ meta: string }>(app.db, "select meta from sources where space_id = ? and uri = ? and kind = 'chat'", s.spaceId, chat))?.meta, {}) : s.meta;
  return meta?.captureScope as "private" | "mine" | "shared" | undefined;
}
const MINE_REASON = "按你的采集设置留在个人空间";
/** Whether inference has to leave it where it is: a one-to-one, unless its owner said it may be shared. */
export const staysPut = async (app: App, s: { kind: string; meta?: Record<string, unknown> | null }) => await isPrivateChat(app, s) && s.meta?.captureScope !== "shared";

export async function prepareArchive(app: App, input: UpsertInput): Promise<{ input: UpsertInput; mode: Route["mode"]; reason: string; ruleId?: string; origin: string; sourceId?: string; decided?: boolean; keepDecision?: boolean } | null> {
  if (!input.archive || ["code", "conversation", "activity", "work"].includes(input.kind)) return null;
  // A member's chat and its saved attachments have passed captureSpace. Re-applying
  // the installation's chat binding or a previous move could select a different copy.
  const said = await saidScope(app, input);
  if (input.captureUserId && input.captureUserId !== OWNER && !(said === "shared" && await memberOfSpace(app, input.spaceId) === input.captureUserId)) {
    return { input, mode: "binding", reason: "按采集账号确定的空间", origin: input.spaceId };
  }
  const own = () => one<{ id: string; space_id: string }>(app.db, "select id,space_id from sources where space_id=? and uri=?", input.spaceId, input.uri);
  const routed = await routedSource(app, input.spaceId, input.uri);
  // A chat goes on being written: not in a team's copy once its owner said it stays with them, nor ever in someone else's personal space.
  const away = !!routed && input.kind === "chat" && routed.space_id !== input.spaceId && (said === "mine" || said === "private" || !!await personalSpaceOwner(app, routed.space_id));
  const found = (away ? undefined : routed) ?? await own();
  const recorded = found ? await sourceRoute(app, found.id) : undefined;
  // Kept back by a capture setting that has been taken away since, or a one-to-one before it was said to be shareable: not judged yet.
  const prev = recorded && (recorded.reason === MINE_REASON || recorded.reason === PRIVATE_CHAT_REASON && said === "shared") ? { ...recorded, decision_hash: null } : recorded;
  const origin = prev?.origin_space ?? input.spaceId;
  // 仅私下 is not judged and goes nowhere, by a rule or a binding either; set back to 跟着我, its next version is.
  if (found && (await privatelyHeld(app, "source", [found.id])).size)
    return { sourceId: found.id, input: { ...input, spaceId: found.space_id }, mode: prev?.mode ?? "fallback", reason: prev?.reason ?? PRIVATE_REASON, ...(prev?.rule_id ? { ruleId: prev.rule_id } : {}), origin, decided: true };
  // Its owner said it stays with them: no rule, binding or judgement takes it out of their personal space.
  const here = found?.space_id ?? input.spaceId;
  if ((said === "mine" || said === "private") && await personalSpaceOwner(app, here))
    return { sourceId: found?.id, input: { ...input, spaceId: here }, mode: prev?.mode === "manual" ? "manual" : "fallback", reason: prev?.mode === "manual" ? prev.reason : MINE_REASON, origin, decided: true };
  // In a member's own personal space (member-homing.ts): their Feishu documents are judged like the
  // owner's unfiled material while that is on; everything else of theirs stays where they captured it,
  // and the owner's archive rules do not reach in.
  const member = await memberOfSpace(app, here);
  const theirs = !!member && await judgedForTeam(app, member, input);
  // A chat of theirs they said may be shared: judged once, as a whole, by where they may capture into. The
  // installation's bindings and what was decided about someone else's copy of the chat are not about this one.
  if (theirs && input.kind === "chat")
    return { sourceId: found?.id, input: { ...input, spaceId: here }, mode: prev?.mode === "manual" ? "manual" : "fallback",
      reason: prev?.mode === "manual" || (prev?.mode === "fallback" && prev.decision_hash) ? prev.reason : MEMBER_PENDING, origin, decided: prev?.mode === "fallback" && !!prev.decision_hash };
  // A knowledge-base document lives where its knowledge base (or its directory) is filed, whichever
  // way it came in; only a move by the owner's hand keeps it elsewhere (kb-home.ts).
  const home = input.kind === "doc" && !pinned(prev) ? await kbHomeFor(app, input.meta, input.spaceId) : null;
  if (home) {
    // A copy already at home takes the new text; the stray one waits for the nightly pass to merge it.
    const there = found && found.space_id !== home.space ? await one<{ id: string }>(app.db, "select id from sources where space_id=? and uri=? and deleted_at is null", home.space, input.uri) : undefined;
    return { sourceId: there?.id ?? found?.id, input: { ...input, spaceId: home.space }, mode: "binding", reason: home.why, origin };
  }
  if (prev?.mode === "manual") return { sourceId: found?.id, input: { ...input, spaceId: found!.space_id }, mode: prev.mode, reason: prev.reason, origin };
  const chatId = typeof input.meta?.chatId === "string" ? input.meta.chatId : undefined;
  const bound = chatId ? await chatBinding(app, archiveChannel(input) ?? "", chatId) : undefined;
  if (bound) {
    return { sourceId: found?.id, input: { ...input, spaceId: bound }, mode: "binding", reason: "来源会话的空间设置", origin };
  }
  if (prev?.mode === "binding" && !chatId) return { sourceId: found?.id, input: { ...input, spaceId: found!.space_id }, mode: prev.mode, reason: prev.reason, origin };
  // A configured non-personal destination is a binding, not an AI inference.
  if (!prev && input.spaceId !== "personal" && !theirs) return { sourceId: found?.id, input, mode: "binding", reason: "采集入口指定空间", origin };
  const rule = member ? undefined : await matchedRule(app, input);
  if (rule) {
    await getSpace(app, rule.target);
    return { sourceId: found?.id, input: { ...input, spaceId: rule.target }, mode: "rule", reason: `归档规则：${rule.name}`, ruleId: rule.id, origin };
  }
  if (await staysPut(app, input)) return { sourceId: found?.id, input: { ...input, spaceId: found?.space_id ?? input.spaceId }, mode: prev?.mode === "ai" ? "ai" : "fallback", reason: prev?.mode === "ai" ? prev.reason : PRIVATE_CHAT_REASON, origin, decided: true };
  if (prev?.mode === "ai") return { sourceId: found?.id, input: { ...input, spaceId: found!.space_id }, mode: "ai", reason: prev.reason, origin };
  // A conversation is judged as a whole: new messages appended to a chat the archivist already
  // kept in personal, and history pages of a chat already judged, follow that judgement instead of
  // asking the AI again for every page (a history backfill otherwise queues one judgement per write).
  if (chatId) {
    if (prev?.mode === "fallback" && prev.decision_hash) return { sourceId: found?.id, input: { ...input, spaceId: found!.space_id }, mode: "fallback", reason: prev.reason, origin, decided: true };
    // Not when the owner asked for this one to be judged again.
    const sibling = !prev || (prev.mode === "fallback" && !prev.decision_hash && !askedAgain(prev.reason)) ? await chatJudgement(app, chatId, here, found?.id) : undefined;
    if (sibling?.mode === "fallback") return { sourceId: found?.id, input: { ...input, spaceId: sibling.space_id }, mode: "fallback", reason: sibling.reason, origin, decided: true };
    if (sibling) return { sourceId: found?.id, input: { ...input, spaceId: sibling.space_id }, mode: "ai", reason: `同一会话的归属：${sibling.reason}`, origin };
  }
  // The nightly pass revisits drafts and documents waiting for more readers.
  if (member && (prev?.verdict === "draft" || prev?.verdict === "readers")) return { sourceId: found!.id, input: { ...input, spaceId: found!.space_id }, mode: "fallback", reason: prev.reason, origin, decided: true, keepDecision: true };
  if (member) return { sourceId: found?.id, input: { ...input, spaceId: found?.space_id ?? input.spaceId }, mode: "fallback", reason: MEMBER_PENDING, origin, decided: !theirs };
  return { sourceId: found?.id, input: { ...input, spaceId: found?.space_id ?? "personal" }, mode: "fallback", reason: "未命中归档规则，暂存个人空间", origin };
}
/** Route reason while a member's document waits for the archivist (or stays, once the member or the owner turned filing off). */
export const MEMBER_PENDING = "成员的文档：判断是不是团队的资料";
/** The AI's (or the owner's) decision on another source of the same conversation, if any. What someone else has in their personal space says nothing about this one (`here`). */
async function chatJudgement(app: App, chatId: string, here: string, except?: string) {
  return one<{ mode: Route["mode"]; reason: string; space_id: string }>(app.db,
    `select r.mode, r.reason, s.space_id from sources s join source_routes r on r.source_id = s.id join spaces p on p.id = s.space_id
      where json_extract(s.meta, '$.chatId') = ? and s.id != ? and (p.kind <> 'personal' or p.owner_id = (select owner_id from spaces where id = ?)) and s.deleted_at is null and r.pending = 0 and r.copy_of is null
        and (r.mode in ('ai','manual') or (r.mode = 'fallback' and r.decision_hash is not null and r.reason not in (?, ?)))
      order by r.mode = 'fallback', s.updated_at desc limit 1`, chatId, except ?? "", here, MINE_REASON, PRIVATE_CHAT_REASON);
}
export async function finishArchive(app: App, id: string, prepared: NonNullable<Awaited<ReturnType<typeof prepareArchive>>>) {
  const s = await getSource(app, id);
  const old = await sourceRoute(app, id);
  const pending = prepared.mode === "fallback" && !prepared.decided && old?.decision_hash !== s.hash ? 1 : 0;
  // A followed judgement counts as decided for this content.
  const decision = prepared.decided && !prepared.keepDecision ? s.hash : old?.decision_hash ?? null;
  await run(app.db, `insert into source_routes(source_id,origin_space,mode,reason,rule_id,decision_hash,pending) values(?,?,?,?,?,?,?)
    on conflict(source_id) do update set mode=excluded.mode,reason=excluded.reason,rule_id=excluded.rule_id,decision_hash=excluded.decision_hash,pending=excluded.pending`, id, prepared.origin, prepared.mode, prepared.reason, prepared.ruleId ?? null, decision, pending);
  await run(app.db, "insert or ignore into source_locations(origin_space,uri,source_id) values(?,?,?)", prepared.origin, s.uri, id);
  if (pending && await canFile(app)) await awaitJudgement(app, id);
}

/** Somewhere to file material into besides personal spaces: without one nothing is judged. */
export const canFile = async (app: App) => (await listSpaces(app)).some(s => s.id !== "personal" && s.kind !== "personal");

/** Whether 整理 reads this source at all (as scheduleIngest decides): not “only searchable”, “ignore”, a space with automatic 整理 off, a repository. */
export async function ingestReads(app: App, s: { deletedAt?: string | null; spaceId: string; level?: { level: string } | null }) {
  if (s.deletedAt || s.level?.level === "reference" || s.level?.level === "ignore") return false;
  const space = await findSpace(app, s.spaceId);
  return !!space && space.settings.autoIngest !== false && (space.kind !== "repo" || space.settings.autoIngest === true);
}

/**
 * Whether the 整理 of this space can judge where its material belongs (sources/ingest-homing.ts): the
 * ingest role in use has classify_source (an owner's own copy of the role written before it did has
 * not) and the person it reads for may use it.
 */
export async function ingestJudges(app: App, spaceId: string, userIdGiven?: Awaited<ReturnType<typeof spaceJobUser>>) {
  const userId = userIdGiven === undefined ? await spaceJobUser(app, spaceId) : userIdGiven;
  if (!userId || !roleTools(app, "ingest").tools.includes("classify_source")) return false;
  const access = await memberToolAccess(app, userId, { spaces: [spaceId], writable: [spaceId] });
  return !("deniedCapability" in await access("classify_source"));
}

/**
 * A source waiting to be judged. The 整理 that reads it judges it in the same reading (agents/jobs.ts
 * scheduleIngest, sources/ingest-homing.ts); what no 整理 will read goes to the 归属判断 run now.
 * One that no capture path hands to 整理 is picked up a while later (adoptPending).
 */
async function awaitJudgement(app: App, id: string) {
  const s = await getSource(app, id);
  if (await ingestReads(app, s) && await ingestJudges(app, s.spaceId)) armPendingCheck(app);
  else await queueArchive(app, id);
}

/** How long a waiting source may go without a 整理 or 归属判断 run holding it before the 归属判断 run takes it. */
export const PENDING_GRACE_MS = 15 * 60_000;
const pendingChecks = new WeakMap<App, ReturnType<typeof setTimeout>>();
function armPendingCheck(app: App) {
  if (pendingChecks.has(app)) return;
  pendingChecks.set(app, setTimeout(() => dbEvent(async () => {
    pendingChecks.delete(app);
    try { await adoptPending(app); } catch (e) { console.warn(`[omem] 检查待判断归属的材料失败：${(e as Error).message}`); }
  }), PENDING_GRACE_MS + 60_000).unref());
}
/**
 * Sources waiting to be judged that no queued or running 整理 or 归属判断 holds, unchanged for
 * `olderThanMs`: a capture path that stored them without asking for 整理, a group copy whose lines
 * another copy reads. They go to the 归属判断 run. At startup, after the nightly check and a while
 * after material came in. Returns how many.
 */
export async function adoptPending(app: App, olderThanMs = PENDING_GRACE_MS) {
  if (!await canFile(app)) return 0;
  const before = new Date(Date.now() - olderThanMs).toISOString();
  // From the few that wait, never from every source: SQLite keeps the order of a cross join. Starting at
  // `sources` it read each row past its text (visibility comes after it), a minute on a cold library.
  const ids = (await all<{ id: string }>(app.db,
    `select r.source_id id from source_routes r cross join sources s cross join spaces p
      where r.pending = 1 and s.id = r.source_id and p.id = s.space_id and s.deleted_at is null and s.visibility <> 'private' and s.updated_at <= ?
        and not exists (select 1 from runs x, json_each(x.input, '$.sourceIds') j
          where x.kind in ('ingest', 'archive') and x.status in ('queued', 'running') and j.value = r.source_id
            and (x.kind='ingest' or (x.space_id=s.space_id and x.user_id=p.owner_id)))
      order by s.updated_at limit 500`, before)).map((r) => r.id);
  // Already a batch, and overdue: it does not wait for more.
  for (const id of ids) await queueArchive(app, id, { soon: true });
  return ids.length;
}

const ARCHIVE_BATCH = 40;
type ArchiveInput = { sourceIds: string[]; starts?: Record<string, number> };
/** Waiting archive runs of a space, oldest first. Running inputs are immutable. */
async function queuedArchives(app: App, spaceId: string, userIdGiven?: Awaited<ReturnType<typeof spaceJobUser>>) {
  const userId = userIdGiven === undefined ? await spaceJobUser(app, spaceId) : userIdGiven;
  return (await seqFilter(await all<{ id: string; input: string; user_id: string | null; scope: string | null }>(app.db,
    "select id,input,user_id,scope from runs where kind='archive' and status='queued' and space_id=? order by created_at,rowid", spaceId), async r => {
      const scope = r.scope === null ? null : json<unknown>(r.scope, []);
      return (r.user_id ?? await runUser(app, r.id)) === userId && (!scope || (Array.isArray(scope) && scope.includes(spaceId)));
    }))
    .map(r => {
      const input = json<ArchiveInput>(r.input, { sourceIds: [] });
      return { id: r.id, ids: input.sourceIds, starts: input.starts ?? {} };
    });
}
/**
 * How long a new 归属判断 run waits for more material to join it. What reaches it now is mostly what
 * no 整理 reads (“only searchable”, “ignore”, a space with automatic 整理 off): nothing waits on the
 * judgement, and a run per document as each arrives was most of a day's runs. A full run, one the
 * owner asked for, one a 整理 waits on (it handed the lines back, or reads them once judged) and what
 * is queued as a batch already (the nightly check, a member's earlier documents, adoptPending) start now.
 */
export const ARCHIVE_WAIT_MS = 10 * 60_000;
/**
 * Queue a source for the 归属判断 run. `start`: a chat line a 整理 handed it back from without reading
 * it (sources/ingest-homing.ts); once judged, 整理 reads it from there (the run's `starts`). `soon`:
 * someone asked for this judgement, so the run does not wait for a batch.
 */
export async function queueArchive(app: App, id: string, opts: { start?: number; soon?: boolean } = {}) {
  const s = await getSource(app, id);
  const userId = await spaceJobUser(app, s.spaceId);
  if (!userId || !await can(app, userId, "source.write", s.spaceId)) return;
  const queued = await queuedArchives(app, s.spaceId, userId);
  const withStart = (input: { ids: string[]; starts: Record<string, number> }): ArchiveInput => {
    const starts = opts.start === undefined ? input.starts : { ...input.starts, [id]: Math.min(input.starts[id] ?? opts.start, opts.start) };
    return { sourceIds: input.ids.includes(id) ? input.ids : [...input.ids, id], ...(Object.keys(starts).length ? { starts } : {}) };
  };
  const now = () => new Date().toISOString();
  const urgent = !!opts.soon || opts.start !== undefined || !!(await sourceRoute(app, id))?.ingest;
  const there = queued.find(r => r.ids.includes(id));
  if (there) {
    if (opts.start !== undefined || urgent) await updateQueuedRun(app, there.id, { ...(opts.start !== undefined ? { input: withStart(there) as unknown as Record<string, unknown> } : {}), ...(urgent ? { notBefore: now() } : {}) });
    return;
  }
  const open = queued.find(r => r.ids.length < ARCHIVE_BATCH);
  if (open) {
    const input = withStart(open);
    await updateQueuedRun(app, open.id, { input: input as unknown as Record<string, unknown>, ...(urgent || input.sourceIds.length >= ARCHIVE_BATCH ? { notBefore: now() } : {}) });
  } else await createRun(app, {
    kind: "archive", spaceId: s.spaceId, title: "判断材料归属", input: withStart({ ids: [], starts: {} }), lane: `archive:${s.spaceId}`, userId,
    ...(urgent ? {} : { notBefore: new Date(Date.now() + ARCHIVE_WAIT_MS).toISOString() }),
  });
}
/**
 * Repack waiting archive runs: one source once, at most ARCHIVE_BATCH per run, sources no longer
 * pending dropped. Emptied runs are cancelled. Run at startup (an older queue merged badly).
 */
export async function compactArchiveQueue(app: App) {
  let cancelled = 0;
  await tx(app.db, async () => {
    for (const { space_id } of await all<{ space_id: string }>(app.db, "select distinct space_id from runs where kind='archive' and status='queued' and space_id is not null")) {
      const queued = await queuedArchives(app, space_id);
      const starts: Record<string, number> = {};
      for (const r of queued) for (const [id, n] of Object.entries(r.starts)) starts[id] = Math.min(starts[id] ?? n, n);
      const ids = await seqFilter([...new Set(queued.flatMap(r => r.ids))], async id => (await sourceRoute(app, id))?.pending);
      await seqEach(queued, async (r, i) => {
        const batch = ids.slice(i * ARCHIVE_BATCH, (i + 1) * ARCHIVE_BATCH);
        const own = Object.fromEntries(batch.filter((id) => id in starts).map((id) => [id, starts[id]]));
        if (batch.length) await run(app.db, "update runs set input=? where id=?", JSON.stringify({ sourceIds: batch, ...(Object.keys(own).length ? { starts: own } : {}) }), r.id);
        else cancelled += (await run(app.db, "update runs set status='cancelled', finished_at=?, quiet=1 where id=? and status='queued'", now(), r.id)).changes as number;
      });
    }
  });
  return cancelled;
}

/**
 * Whether it may go there: what `moveSource` asks, and making a processed copy of it there instead (sources/filter/share.ts).
 * A chat whose later part is collected there already goes beside it, as the channel says (`past`); not when something is
 * about to be written there at its address (`written`: a copy, what is being captured).
 */
export async function movable(app: App, id: string, target: string, expectedHash?: string, written = false) {
  const s = await getSource(app, id);
  if (s.deletedAt) throw new HttpError(409, "材料已删除");
  if (expectedHash && s.hash !== expectedHash) throw new HttpError(409, "材料已更新，请重新预览");
  if (["code", "conversation", "activity", "work"].includes(s.kind)) throw new HttpError(400, "代码、对话、活动和工作文件由所属工作区管理");
  if (s.visibility === "private" && target !== s.spaceId) throw new HttpError(409, "这份材料设成了仅私下，不能移到别的空间；要移先改成“跟着我”");
  if ((await getSpace(app, target)).kind === "worktree") throw new HttpError(400, "不能归档到临时工作区");
  // A deleted original still holds its address (the tombstone): it makes way for the one moving in.
  const there = await one<{ id: string; deleted_at: string | null }>(app.db, "select id, deleted_at from sources where space_id=? and uri=? and id!=?", target, s.uri, id);
  if (there && !there.deleted_at) {
    const past = s.kind === "chat" && !written ? await channelMaterialsOf(s.uri)?.past(app, id, there.id) : null;
    if (past === "overlap") throw new HttpError(409, "目标空间已有这个会话的材料，和这份的时间有重叠（这份不是整段都在它前面），不能自动接起来");
    if (!past) throw new HttpError(409, "目标空间已有同地址材料，请先处理重复材料");
    return { ...s, past: { ...past, live: there.id } };
  }
  if (there) await purgeSource(app, there.id);
  return { ...s, past: null };
}
/** 依据写在这份材料上的画像。聊天这类只增不改的不留锚，从依据里找。 */
const factsOn = async (app: App, { id, kind }: { id: string; kind: string }) => APPEND_ONLY.has(kind)
  ? (await all<{ id: string }>(app.db, "select id from profile_facts where superseded_at is null and retracted = 0 and instr(refs, ?) > 0", `src:${id}#`)).map(f => f.id)
  : (await all<{ holder: string }>(app.db, "select distinct holder from cite_anchors where source_id = ? and holder like 'pf:%'", id)).map(a => a.holder.slice(3));
/** Keep IDs, chunk IDs, embeddings, message positions and citations stable. */
export async function moveSource(app: App, id: string, target: string, reason: string, mode: Route["mode"] = "manual", ruleId?: string, expectedHash?: string, detail?: Record<string, unknown>) {
  const s = await movable(app, id, target, expectedHash);
  await tx(app.db, async () => {
    if (s.past) {
      // Beside the part that is collected there, as a past month: nothing captured anywhere is written into it any more.
      await run(app.db, "delete from source_locations where source_id=? and uri=?", id, s.uri);
      await run(app.db, "update sources set space_id=?, uri=?, meta=?, origin_key=? where id=?", target, s.past.uri, JSON.stringify(s.past.meta), originKeyOf({ kind: s.kind, uri: s.past.uri }), id);
      // A chat kept 仅私下 is so in every month (sources/store.ts upsertSource).
      await run(app.db, "update sources set visibility='private', visibility_at=? where id=? and exists (select 1 from sources c where c.id=? and c.visibility='private')", now(), id, s.past.live);
    } else {
      await run(app.db, "insert or ignore into source_locations(origin_space,uri,source_id) values(?,?,?)", s.spaceId, s.uri, id);
      await run(app.db, "update sources set space_id=? where id=?", target, id);
    }
    for (const table of ["chunks", "symbols", "code_refs"]) await run(app.db, `update ${table} set space_id=? where source_id=?`, target, id);
    await run(app.db, `insert into source_routes(source_id,origin_space,mode,reason,rule_id,decision_hash,pending) values(?,?,?,?,?,?,0)
      on conflict(source_id) do update set mode=excluded.mode,reason=excluded.reason,rule_id=excluded.rule_id,decision_hash=excluded.decision_hash,pending=0,verdict=null,suggested='[]'`, id, s.spaceId, mode, reason, ruleId ?? null, s.hash);
    await run(app.db, "insert into source_moves(source_id,from_space,to_space,reason,at,mode,detail) values(?,?,?,?,?,?,?)", id, s.spaceId, target, reason, now(), mode, JSON.stringify(detail ?? {}));
    await run(app.db, "delete from archive_recheck where source_id=?", id);
    await reindexSourceRows(app, id);
    await indexItems(app, "profiles", await factsOn(app, s));
  });
  vectorIndex().evict([s.spaceId, target]);
  await app.emit({ type: "changed", entity: "source", id, spaceId: target });
  return getSource(app, id);
}
export async function archiveHistory(app: App, id: string) { return all(app.db, "select from_space,to_space,reason,at,mode from source_moves where source_id=? order by id desc limit 50", id); }

/** Preview current-space historical material without changing it; applying rechecks the hash and rule. */
export async function previewArchive(app: App, spaceId: string, limit = 100, offset = 0) {
  await getSpace(app, spaceId);
  return seqMap(await all<{ id: string }>(app.db, "select id from sources where space_id=? and deleted_at is null and kind not in ('code','conversation','activity','work') order by id limit ? offset ?", spaceId, limit, offset), async ({ id }) => {
    const s = await getSource(app, id);
    const r = await matchedRule(app, { ...s, text: await sourceText(app, id) });
    const pinned = ["manual", "binding"].includes((await sourceRoute(app, id))?.mode ?? "") || (typeof s.meta.chatId === "string" && !!await chatBinding(app, archiveChannel(s) ?? "", s.meta.chatId));
    return { id, title: s.title, hash: s.hash, from: s.spaceId, target: pinned ? s.spaceId : r?.target ?? s.spaceId, ruleId: pinned ? undefined : r?.id, ruleVersion: pinned || !r ? undefined : sha256(JSON.stringify(r)), reason: pinned ? "已手动指定或绑定" : r ? `归档规则：${r.name}` : "未命中规则，保留当前空间", conflict: !!r && !!await one(app.db, "select 1 from sources where space_id=? and uri=? and id!=?", r.target, s.uri, id) };
  });
}
export async function applyArchivePreview(app: App, spaceId: string, entries: { id: string; hash: string; ruleId: string; ruleVersion: string; target: string }[]) {
  const { fileSource } = await import("../filter/share.ts");
  const out: { id: string; ok: boolean; error?: string }[] = [];
  for (const e of entries) {
    try {
      const s = await getSource(app, e.id);
      if (s.spaceId !== spaceId) throw new HttpError(409, "材料空间已变化");
      if (["manual", "binding"].includes((await sourceRoute(app, e.id))?.mode ?? "") || (typeof s.meta.chatId === "string" && !!await chatBinding(app, archiveChannel(s) ?? "", s.meta.chatId))) throw new HttpError(409, "材料已指定归属");
      const r = await matchedRule(app, { ...s, text: await sourceText(app, e.id) });
      if (!r || r.id !== e.ruleId || r.target !== e.target || sha256(JSON.stringify(r)) !== e.ruleVersion) throw new HttpError(409, "规则已变化，请重新预览");
      await fileSource(app, e.id, r.target, `归档规则：${r.name}`, "rule", r.id, e.hash);
      out.push({ id: e.id, ok: true });
    } catch (err) { out.push({ id: e.id, ok: false, error: (err as Error).message }); }
  }
  return out;
}
