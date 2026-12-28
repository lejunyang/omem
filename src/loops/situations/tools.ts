import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { getRun, runUser } from "../../kernel/agent/run/runs.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import { all, one, withinTx } from "../../core/db.ts";
import { runSubjects } from "../../kernel/identity/run-subjects.ts";
import { seqFilter } from "../../core/seq.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { activeUser, findUser, listUsers, OWNER, personalSpaceId, userName } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { situationChats } from "./channel-points.ts";
import { listContexts } from "../intake/listen.ts";
import { requireSituation, saveSituation, situationMember } from "./settings.ts";
import { requireInstance, startSituation, updateSituation } from "./instances.ts";
import { attachSituationChat, bindSituationChat, contextForBinding, situationOfRun } from "./chat.ts";
import { DEFAULT_ACTIVE, DEFAULT_PER_DAY, DEFAULT_WINDOW_MINUTES, HARD_ACTIVE, HARD_PER_DAY, MAX_EXTENSION_MINUTES, MAX_WINDOW_MINUTES } from "./limits.ts";
import { WATCH_MAX, cleanWatch, watchOf } from "./watch.ts";
import { escalationsSchema } from "./escalation-schema.ts";
import { proposeSituation } from "./teaching.ts";

const name = z.string().trim().min(1).max(80);
const note = z.string().trim().min(1).max(2000);
const recognize = z.string().trim().min(1).max(1000);
export const saveSituationArgs = z.object({ id: z.string().optional(), name: name.optional(), note: note.optional(), recognize: recognize.optional().describe("一句话描述什么时候开始跟进，宿主编成触发条件"),
  reply: z.enum(["none", "draft", "auto", "shadow"]).optional().describe("这一次的群里：不发、只记不发（shadow）、先给本人看、直接发；不填就不改"),
  space: z.string().optional(), spec: name.optional(),
  escalations: escalationsSchema.optional().describe("预设升级名单、方式和等待时间，保存前要确认。执行时只允许选已确认的场景 id。"),
  for_member: z.string().trim().min(1).max(80).nullable().optional().describe("为成员做：每一次都为这位成员做（omem 用户的 id 或名字），他在私聊里同意后生效，草稿确认、通知和卡片都发给他；null 取消；不填就不改"),
  max_active: z.number().int().min(1).max(HARD_ACTIVE).nullable().optional().describe(`同时进行的上限：满了新的一回开不出来；null 恢复默认 ${DEFAULT_ACTIVE}；不填就不改`),
  max_per_day: z.number().int().min(1).max(HARD_PER_DAY).nullable().optional().describe(`每天最多新开几回；null 恢复默认 ${DEFAULT_PER_DAY}；不填就不改`),
  window_minutes: z.number().int().min(1).max(MAX_WINDOW_MINUTES).nullable().optional().describe(`每一回开始时盯多久（分钟），之后每来一条信号从那时起再顺延这么久；null 恢复默认 ${DEFAULT_WINDOW_MINUTES}；不填就不改`),
  quiet_days: z.number().int().min(1).max(365).nullable().optional().describe("这一回绑了群时，群里多少天没人说话就自动结束；null 取消；不填就不改"),
  owner_requested: z.boolean().optional().describe("只有本人这轮明确要建或改才写 true；自己提议留空，回复后等卡片确认") });
export const startSituationArgs = z.object({ name: z.string().trim().min(1).max(100).describe("持续跟进规则的确切名字或 id"), about: note });
export const escalateSituationArgs = z.object({ escalation: z.string().trim().min(1).max(80), note: z.string().trim().min(1).max(2000) });
export const updateSituationArgs = z.object({ mode: z.enum(["lead", "assist"]).optional(), current: z.string().trim().min(1).max(300).optional(), extend_minutes: z.number().int().min(1).max(MAX_EXTENSION_MINUTES).optional(), summary: z.string().trim().min(1).max(3000).optional().describe("结束这一次并写小结"),
  chat: z.string().trim().min(1).max(100).optional().describe("确认是这一次对应的群后，填 chat_id 绑定或换群；不发消息"),
  title: z.string().trim().min(2).max(120).optional().describe("查清范围后把这一回的标题改成看得懂是哪一次（如上线单的名字）；事项和会话标题一起改"),
  watch: z.array(z.string().trim().min(1).max(100)).max(WATCH_MAX).optional().describe("这一回要盯的标识（服务名、发布单名或单号、项目名等短词），整组替换，[] 清空；跟进进行中任何飞书会话里出现它们的新消息（含机器人卡片）都会送进来，这一回结束即失效。少于 3 个字符或纯数字的会被忽略") });
export const proposeSituationArgs = z.object({ name, note, recognize, item_id: z.string(), steps: z.array(z.string().trim().min(1).max(100)).min(3).max(6), until: z.string().trim().min(1).max(100),
  gist: z.string().trim().min(2).max(40).describe("十来个字概括这几步是在干什么（“按日志查清入口为什么没下发”），给本人看的大白话，不带 id 和内部代号") });

async function ownerConversation(ctx: ToolContext, ownerTurn: boolean) {
  const subjects = ctx.runId && await runSubjects(ctx.app, ctx.runId);
  if (!ctx.runId || !subjects || !ownerTurn || ctx.spec || (ctx.role && ctx.role !== "assistant") || ctx.peer || ctx.shadow || ctx.view ||
      subjects.beneficiaryId !== ctx.userId || subjects.identityId !== ctx.userId || await runUser(ctx.app, ctx.runId) !== ctx.userId)
    throw new HttpError(403, "只能由主助手在本人自己的对话里设置持续跟进的规则或开始一次跟进");
  const r = await getRun(ctx.app, ctx.runId);
  const t = typeof r.input.conversationId === "string" && await findThread(ctx.app, r.input.conversationId);
  if (!t || r.kind !== "ask" || t.channel === "listen" || t.userId !== ctx.userId || r.input.fromAsk || r.input.guest || r.input.rule) throw new HttpError(403, "这一轮不是本人的对话");
  const ids = (r.input.messageIds as string[] | undefined) ?? [];
  const rows = await all<{ id: string; meta: string }>(ctx.app.db, "select id,meta from messages where conversation_id=? and role='user' and id in (select value from json_each(?))", t.id, JSON.stringify(ids));
  if (!isToolOwner(ctx.userId) && !rows.some(m => {
    const meta = JSON.parse(m.meta);
    return meta.userId === ctx.userId && !meta.speaker && !meta.wake && !meta.fromAsk;
  })) throw new HttpError(403, "需要成员自己在本轮明确提出");
  if (rows.some(m => JSON.parse(m.meta).asker || (JSON.parse(m.meta).userId && JSON.parse(m.meta).userId !== ctx.userId))) throw new HttpError(403, "访客在场的这一轮不能管理持续跟进的规则");
  return { t, r, ids: rows.filter(m => { const x = JSON.parse(m.meta); return !x.speaker && !x.asker && !x.wake && !x.fromAsk; }).map(m => m.id) };
}

export async function saveFromChat(ctx: ToolContext, a: z.infer<typeof saveSituationArgs>, ownerTurn: boolean, write: (space?: string | null) => string | Promise<string>, currentChat: string | null) {
  const { t, r } = await ownerConversation(ctx, ownerTurn);
  const before = a.id ? await requireSituation(ctx.app, ctx.userId, a.id) : null;
  if (before) await write(before.spaceId);
  const member = a.for_member === undefined ? undefined : a.for_member === null ? null : await memberId(ctx, a.for_member);
  const knobs = { ...(a.escalations && { escalations: a.escalations }), ...(a.reply !== undefined && { reply: a.reply }), ...(member !== undefined && { forMember: member ?? undefined }), ...limitKnobs(a) };
  const { context: c, proposed, previousNote, replyLine, limitsLine, confirmation, conditionsKept } = await saveSituation(ctx.app, ctx.userId, { id: a.id, name: a.name, note: a.note, recognize: a.recognize, spec: a.spec, spaceId: await write(a.space ?? before?.spaceId), ...(Object.keys(knobs).length ? { knobs } : {}) },
    { currentChat, ...(a.owner_requested && !a.escalations ? {} : { confirmation: { runId: r.id, conversationId: t.id } }) });
  const reviewer = confirmation && confirmation.userId !== ctx.userId ? "本机账号持有人" : "本人";
  return [`持续跟进的规则 ${c.id}「${proposed.name}」${confirmation ? (before ? `等待${reviewer}确认改动，原版继续生效；回复后展示确认卡片` : `等待${reviewer}启用，回复后展示确认卡片`) : "已保存，" + (c.status === "active" ? "已启用" : "保持停用")}`,
    ...(proposed.recognize ? [`什么时候开始：${proposed.recognize}`] : []),
    ...(limitsLine ? [limitsLine] : []),
    ...(c.knobs.forMember ? [`为成员做：${await userName(ctx.app, c.knobs.forMember)}${await situationMember(ctx.app, c.id) ? "（已同意）" : "（宿主已在私聊里请他同意，同意前仍为本人做）"}`] : []),
    ...(conditionsKept ? ["开始的条件是本人在规则页手改过的，这句话只更新了描述、没有重新生成条件；要按新的说法重来，请本人在规则页点“重新生成条件”。"] : []), replyLine,
    ...(previousNote !== null && previousNote !== proposed.note ? [`原说明：${previousNote}`, `新说明：${proposed.note}`, "回复中列出这项对照。"] : [`说明：${proposed.note}`])].join("\n");
}

/** The limits the call set: a number, or undefined (null in the call) for back to the default. */
function limitKnobs(a: z.infer<typeof saveSituationArgs>) {
  const named = { maxActive: a.max_active, maxPerDay: a.max_per_day, windowMinutes: a.window_minutes, quietDays: a.quiet_days };
  return Object.fromEntries(Object.entries(named).filter(([, v]) => v !== undefined).map(([k, v]) => [k, v ?? undefined]));
}

/** The member named for “为成员做”: an id, or a name only one active member has. */
async function memberId(ctx: ToolContext, who: string) {
  const byId = await findUser(ctx.app, who);
  if (byId) return byId.id;
  const named = (await listUsers(ctx.app)).filter((u) => u.id !== OWNER && activeUser(u) && u.name === who.trim());
  if (named.length !== 1) throw new HttpError(400, named.length ? `有 ${named.length} 个成员叫 ${who}：用 id 指明是谁` : `没有成员 ${who}：写 omem 用户的 id 或名字`);
  return named[0].id;
}

export async function startFromChat(ctx: ToolContext, a: z.infer<typeof startSituationArgs>, ownerTurn: boolean, write: (space?: string | null) => string | Promise<string>) {
  const { r, ids } = await ownerConversation(ctx, ownerTurn);
  const list = await seqFilter(await listContexts(ctx.app, { kind: "situation", userId: ctx.userId }), async c => {
    const id = c.spaceId ?? personalSpaceId(ctx.userId);
    return (!ctx.spaces || ctx.spaces.includes(id)) && await can(ctx.app, ctx.userId, "situations.start", id) && await can(ctx.app, ctx.userId, "items.edit", id);
  });
  const matches = list.filter(c => c.id === a.name || c.name === a.name);
  if (matches.length !== 1) throw new HttpError(400, `请指定一条持续跟进规则的名字或 id：${list.slice(0, 20).map(c => `${c.name}（${c.id}）`).join("、") || "还没有持续跟进的规则"}`);
  await write(matches[0].spaceId);
  const { instance, runId } = await startSituation(ctx.app, ctx.userId, matches[0].id, a.about, { runId: r.id, refs: ids.slice(-5).map(id => `msg:${id}`) });
  return `已开始：${instance.title}（${instance.id}，事项 ${instance.itemId}），窗口到 ${instance.windowUntil}${runId ? `，处理运行 ${runId}` : ""}。`;
}

export async function updateFromTurn(ctx: ToolContext, a: z.infer<typeof updateSituationArgs>, write: (space?: string | null) => string | Promise<string>) {
  const i = await situationOfRun(ctx.app, ctx.runId, ctx.userId);
  if (!ctx.runId || !i || i.userId !== ctx.userId) throw new HttpError(403, "只能更新本次运行所在的这一次跟进");
  const watched = a.watch && cleanWatch(a.watch);
  const update = a.mode !== undefined || a.current !== undefined || a.extend_minutes !== undefined || a.summary !== undefined || a.title !== undefined || watched !== undefined;
  if (!update && !a.chat) throw new HttpError(400, "请给现状、模式、延长时间、小结、标题、要盯的标识或这一次的群");
  await write(i.spaceId);
  const runId = ctx.runId;
  const patch = { mode: a.mode, current: a.current, extendMinutes: a.extend_minutes, summary: a.summary, title: a.title, watch: watched?.kept };
  let next;
  let warning = "";
  if (a.chat) {
    const chat = a.chat;
    await contextForBinding(ctx.app, i);
    const reader = situationChats("lark");
    if (!reader) throw new HttpError(503, "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务");
    // The situation's own account (checked above), as before this went through the channel: not whoever the turn runs for.
    const name = await reader.readChat(ctx.app, i.userId, chat);
    next = await withinTx(ctx.app.db, async () => {
      await bindSituationChat(ctx.app, i, chat, name, runId);
      const fresh = await requireInstance(ctx.app, i.userId, i.id);
      return update ? await updateSituation(ctx.app, fresh, patch, runId) : fresh;
    });
    await attachSituationChat(ctx.app, i, chat, runId).catch((error: Error) => { warning = `；群材料未挂到事项：${error.message}`; });
  } else next = await updateSituation(ctx.app, i, patch, runId);
  const bound = a.chat ? `已绑定这一次的群 ${a.chat}（未发消息）${warning}。` : "";
  const ids = watchOf(next.watch);
  const watching = watched === undefined || next.status === "ended" ? "" : `${ids.length ? `在盯：${ids.join("、")}` : "不再盯任何标识"}${watched.dropped.length ? `（忽略了过短或纯数字的：${watched.dropped.join("、")}）` : ""}。`;
  return bound + watching + (next.status === "ended" ? `已结束「${next.title}」：${next.summary}` : `标题：${next.title}；现状：${next.current}；窗口到 ${next.windowUntil}`);
}

export async function escalateFromTurn(ctx: ToolContext, a: z.infer<typeof escalateSituationArgs>, write: (space?: string | null) => string | Promise<string>) {
  const i = await situationOfRun(ctx.app, ctx.runId, ctx.userId);
  if (!ctx.runId || !i) throw new HttpError(403, "只给持续跟进的处理运行升级");
  await write(i.spaceId);
  return (await import("./escalations.ts")).escalateSituation(ctx.app, i, a.escalation, a.note, ctx.runId);
}

export async function proposeFromSettle(ctx: ToolContext, a: z.infer<typeof proposeSituationArgs>, write: (space?: string | null) => string | Promise<string>) {
  if (!ctx.runId || ctx.actor !== "agent" || ctx.shadow || ctx.view || await runUser(ctx.app, ctx.runId) !== ctx.userId) throw new HttpError(403, "只能从本人的事项收尾提议持续跟进的规则");
  const r = await getRun(ctx.app, ctx.runId);
  if (r.kind !== "item-settle" || r.input.situationTeaching !== a.item_id) throw new HttpError(403, "只能从本轮正在收尾的事项提议");
  const item = await one<{ space_id: string }>(ctx.app.db, "select space_id from items where id=? and user_id=?", a.item_id, ctx.userId);
  if (!item) throw new HttpError(404, "没有这个事项");
  await write(item.space_id);
  return proposeSituation(ctx.app, a.item_id, ctx.runId, a);
}
