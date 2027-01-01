import { beneficiaryFor } from "../../kernel/identity/run-subjects.ts";
import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { one, dbTurn, dbStart } from "../../core/db.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { delegatableRole } from "../../kernel/agent/prompt/builtin-roles.ts";
import { WORK_BOARD_TOOLS, CODE_STARTERS, DECISION_PLAN_TOOLS, ROLE_TOOLS, SEARCH_PLAN_TOOLS } from "../../agents/tool-help.ts";
import { OWNER } from "../../core/users.ts";
import { toolList } from "../../kernel/tools/catalog.ts";
import { validateExecution, executionSchema, type Execution } from "../../kernel/agent/execution.ts";
import { taskOrigin } from "../../kernel/agent/ai/categories.ts";
import { toolExecution } from "../../kernel/tools/named-ai.ts";
import { createRun, getRun, runUser, setRunOutput } from "../../kernel/agent/run/runs.ts";
import { writeSpace, space, inScope } from "../../kernel/tools/scope.ts";
import { type AgentWork, type AssistantScope, openWorkTopic, refreshWork, workInConversation, createAgentWork } from "../../context/work/agent-work.ts";
import type { Destination } from "../../context/work/work-device.ts";
import { replyAnchor } from "../../kernel/agent/host/home.ts";
import { groupPick, policyScope } from "../../kernel/agent/prompt/ai-policy.ts";
import { canReadRun, canAccessRun, isOwner } from "../../kernel/identity/permissions.ts";
import { longTaskForRun } from "../../loops/supervise/supervisor-code.ts";
import { def } from "../../kernel/tools/registry.ts";
import { markCarried } from "../../kernel/base/diagnostics/injection-uses.ts";
import { readAgentSpec, findAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { dispatchBoard, readBoard, reviewBoard, cancelBoard } from "../../context/work/work-board.ts";
import { getThread } from "../../kernel/agent/session/threads.ts";

/** A coordination turn (agents reported back) may hand out a next round only so many times in a row. */
async function autoTurnGuard(ctx: ToolContext, work: import("../../context/work/agent-work.ts").AgentWork) {
  const origin = ctx.runId ? await one<{ input: string }>(ctx.app.db, "select input from runs where id = ?", ctx.runId) : undefined;
  if (!origin || !(JSON.parse(origin.input) as { coordinate?: unknown }).coordinate) return;
  const { autoTurnsSinceOwner, maxAutoTurns } = await import("../../context/work/agent-work.ts");
  if (await autoTurnsSinceOwner(ctx.app, work) > maxAutoTurns(ctx.app))
    throw new HttpError(429, `本人上次说话以后已经自动推进了 ${maxAutoTurns(ctx.app)} 次：这一轮不要再交办，向本人汇报进展和下一步建议，等本人回复。`);
}

/** A temporary assistant task stays inside the caller's permissions and cannot hand on again. */
function assistantTaskScope(ctx: ToolContext, agent = "assistant") {
  return {
    spaces: ctx.writable ?? ctx.spaces,
    readScope: ctx.spaces ?? undefined,
    denyTools: delegatableRole(agent) ? [...new Set([...toolList().filter((t) => ctx.tools && !ctx.tools.has(t.name)).map((t) => t.name), "run_agent", "ask_agent", ...WORK_BOARD_TOOLS, ...CODE_STARTERS])] : [],
    userId: beneficiaryFor(ctx),
    lark: { chats: ctx.larkChats === undefined ? [] : ctx.larkChats, draft: ctx.larkDraft, urgent: ctx.larkPowers?.urgent, private: ctx.larkPowers?.private, ...(ctx.larkBot && { bot: ctx.larkBot }) },
  };
}

/**
 * Never lent with a hand-off (run_agent `extra_tools`): writing Feishu as the
 * owner, speaking in chats (what reaches the owner stays with the one who handed the work out),
 * handing work on again, and a role's own hand-in tools.
 */
const LEND_DENIED = new Set([
  "lark_write", "lark_invite", "lark_chat_create", "lark_chat_manage", "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_doc_authorize",
  "lark_send", "lark_react", "lark_card", "request_command_approval", "lark_send_file", "reply_to_asker", "meeting_suggest", "say",
  "run_agent", "ask_agent", ...WORK_BOARD_TOOLS,
  "stay_quiet", "report_rule_failure", "act_as", "my_capture", ...DECISION_PLAN_TOOLS, ...SEARCH_PLAN_TOOLS,
]);

const MAX_LENT_TOOLS = 12;

/**
 * Tools the caller lends the agent it hands a round to, for that run only: each must be one this
 * run may use itself (so nothing it was denied, nothing its person may not do), and none of
 * LEND_DENIED. Spaces are not widened: the round keeps its own scope, and every tool checks it.
 */
function lendTools(ctx: ToolContext, names: string[] | undefined): string[] {
  const wanted = [...new Set((names ?? []).map((n) => n.trim()).filter(Boolean))];
  if (!wanted.length) return [];
  if (wanted.length > MAX_LENT_TOOLS) throw new HttpError(400, `一次最多借 ${MAX_LENT_TOOLS} 件工具`);
  const known = new Set(toolList().map((t) => t.name));
  for (const n of wanted) {
    if (!known.has(n)) throw new HttpError(400, `没有工具 ${n}（用 omem_help 看本次能用的工具）`);
    if (LEND_DENIED.has(n) || CODE_STARTERS.includes(n) || ROLE_TOOLS.includes(n)) throw new HttpError(403, `${n} 不能借给别的 Agent（以本人身份写飞书、在群里发消息、再交办和角色专用的工具都不外借）：这一步你自己做，或让对方把要写的内容交回给你`);
    if (ctx.tools && !ctx.tools.has(n)) throw new HttpError(403, `你这次运行自己没有 ${n}，不能借出`);
  }
  return wanted;
}

const extraToolsSchema = z.array(z.string()).max(MAX_LENT_TOOLS).optional().describe("这一轮临时借给对方的工具名（只在这一轮有效）：对方档案里没有、做完这件事又要用的，比如读写某类数据的工具。只能借你这次自己能用的；以本人身份写飞书、在群里发消息、再交办的工具不能借");

/**
 * An outside Agent on a paired device hands work to one of this machine's Agents (peer-agent.ts):
 * queued as a run of the device's session, with this machine's models; the device reads the result
 * with read_run. There is no conversation to report back to, so the run only keeps its result.
 */
async function peerDispatch(ctx: ToolContext, spec: { name: string; space?: string }, task: string, execution: Awaited<ReturnType<typeof validateExecution>>, space?: string) {
  // The main assistant works with the device's own tool set (nothing outward), as for any task it is handed.
  const assistantScope = assistantTaskScope(ctx, spec.name);
  const r = await createRun(ctx.app, {
    kind: "agent",
    spaceId: await writeSpace(ctx, space ?? spec.space, "runs.operate"),
    title: `${spec.name}（设备 ${ctx.peer!.caller} 交办）：${truncate(task, 50)}`,
    input: { spec: spec.name, task, execution, assistantScope, spaces: assistantScope.readScope, fromPeer: ctx.peer!.caller },
    parentId: ctx.runId,
    userId: assistantScope.userId,
  });
  return `已交给这台机器上的 ${spec.name}，运行 ${r.id}（用这台机器的模型）。用 read_run 看进度和结果，做完前状态是 queued / running。`;
}

/** What a rule's run hands on: where it may answer, how, and on whose behalf the rule fired. */
const RULE_DELIVERY = ["rule", "lark", "threadId", "replyAt", "silent", "hideThinking", "conversationId", "fullAccess"] as const;

const HANDOFF_DENIED = ["run_agent", "ask_agent", ...WORK_BOARD_TOOLS, "save_rule", "set_chat_watch"];

/** Keep the rule's delivery limits. A different beneficiary gets only the task handed over. */
async function ruleHandoff(ctx: ToolContext, parent: Record<string, unknown>, spec: { name: string; space?: string }, task: string, execution: Awaited<ReturnType<typeof validateExecution>>) {
  const rule = parent.rule as { id: string; name: string; event?: string };
  const from = String(parent.spec ?? "assistant");
  if (spec.name === from) throw new HttpError(400, `这次运行就是 ${from}，不用交给自己`);
  const assistantScope = assistantTaskScope(ctx, spec.name);
  const inherited = Object.fromEntries(RULE_DELIVERY.filter((k) => parent[k] !== undefined).map((k) => [k, parent[k]]));
  const sameUser = assistantScope.userId === await runUser(ctx.app, ctx.runId);
  if (!sameUser) {
    delete inherited.fullAccess;
    inherited.rule = { id: rule.id, name: rule.name, event: rule.event };
  }
  const reply = parent.silent
    ? "你在静默排查：群里看不到你的过程，最后写的文字也不会发出去；有结论才用 lark_send 发到触发消息的话题里（reply_to 触发消息、in_thread=true），没有就什么都不发。"
    : (parent.lark as { chats?: string[] } | undefined)?.chats?.length
      ? (parent.lark as { draft?: boolean }).draft ? "你在群里要说的话用 lark_send 写，会先变成给本人确认的草稿。" : "你的最后回答会按规则发到触发的群或话题里；只能发到这个群。"
      : "不要在群里发消息；最后的回答发给本人。";
  const r = await createRun(ctx.app, {
    kind: "agent",
    spaceId: await writeSpace(ctx, spec.space, "runs.operate"),
    title: truncate(`${spec.name}（规则「${rule.name}」，${from} 交来）：${task.split("\n")[0]}`, 80),
    input: {
      spec: spec.name,
      ...inherited,
      assistantScope, spaces: assistantScope.readScope,
      execution: execution ?? (sameUser ? parent.execution : undefined),
      denyTools: [...HANDOFF_DENIED, ...CODE_STARTERS],
      handoff: { from, runId: ctx.runId },
      task: [
        `# 规则「${rule.name}」触发，${from} 交给你处理`,
        "",
        `## ${from} 要你做的`,
        "",
        task,
        "",
        "## 怎么交付",
        "",
        reply,
        "执行失败或无法完成时调用 report_rule_failure(summary)，然后调用 stay_quiet 结束；已经用 lark_send 发过结论、或这次不用说什么的，调用 stay_quiet 结束。不能再交给别的 Agent。",
        ...(sameUser ? ["", `## 规则交给 ${from} 的原始任务（触发事件和规则要求，供参考）`, "", String(parent.task ?? "")] : []),
      ].join("\n"),
    },
    parentId: ctx.runId,
    userId: assistantScope.userId,
  });
  return `已在规则「${rule.name}」的范围内交给 ${spec.name}（运行 ${r.id}）：它按规则的回复方式在原来的群或话题里处理，话题里的后续回复仍回到你这里。你这一轮不要再在群里回复同一件事，调用 stay_quiet 结束（还有别的事要做就先做完）。`;
}

async function openDelegatedTopic(ctx: ToolContext, conversationId: string, work: AgentWork) {
  const larkChat = await one<{ channel: string; external_id: string | null }>(ctx.app.db, "select channel, external_id from conversations where id = ?", conversationId);
  const inChat = !!larkChat?.external_id && (larkChat.channel === "lark" || larkChat.channel.startsWith("lark:")) && !larkChat.external_id.includes("#");
  // The topic opens under the owner's message this turn answers; a turn nobody sent (a wake-up, a
  // result handed back) opens it under this work's own latest message here (agents/home.ts).
  const anchor = inChat
    ? (await one<{ id: string }>(ctx.app.db, "select json_extract(meta, '$.externalId') id from messages where run_id = ? and role = 'user' and json_extract(meta, '$.externalId') is not null order by created_at desc limit 1", ctx.runId!))?.id
      ?? await replyAnchor(ctx.app, ctx.runId, conversationId) ?? undefined
    : undefined;
  if (anchor) { await dbStart(() => openWorkTopic(ctx.app, work, anchor)); }
  return { inChat, anchor };
}

const boardDestination = { device: z.string().min(1).optional().describe("设备 id；local 回本机"), mode: z.enum(["borrow", "remote"]).optional().describe("borrow 借后端在本机只读调查；remote 用对方环境"), access: z.enum(["read", "write"]).optional().describe("remote 默认 read；write 要对方接写任务且有空间写权限") };

const boardExecution = z.union([executionSchema, z.string().min(1)]);

async function resolveBoardExecution(ctx: ToolContext, value?: z.infer<typeof boardExecution>, device?: string) {
  const userId = beneficiaryFor(ctx);
  if (typeof value !== "string") return device && device !== "local" ? value : await toolExecution(ctx, value, userId, policyScope(ctx.app, "agent"));
  const tier = await groupPick(ctx.app, value, userId, policyScope(ctx.app, "agent"));
  if (!tier) throw new HttpError(400, `请先配置 ${value} 档位，或指定后端与模型`);
  const e = { ...tier, source: "auto" as const, reason: `任务板选用 ${value} 档` };
  return device && device !== "local" ? e : await validateExecution(ctx.app, e, userId);
}

async function resolveBoardDevice(ctx: ToolContext, target: Destination, spaceId: string, execution: Execution | undefined, scope?: AssistantScope) {
  const { selectDevice } = await import("../../context/work/work-device.ts");
  const device = await selectDevice(ctx.app, target, ctx.userId, spaceId, execution);
  if (device?.access === "write") {
    await inScope(ctx, spaceId, "任务板");
    if (scope?.spaces && !scope.spaces.includes(spaceId)) throw new HttpError(403, "原任务没有这个空间的写权限");
  }
  return device;
}

async function boardOrigin(ctx: ToolContext) {
  const origin = ctx.runId && await getRun(ctx.app, ctx.runId);
  if (ctx.peer || !origin || origin.input.rule || typeof origin.input.conversationId !== "string")
    throw new HttpError(403, "任务板只在本机会话中使用");
  return { id: origin.id, conversation: origin.input.conversationId };
}

async function authorizedWork(ctx: ToolContext, id: string, edit: boolean) {
  const origin = await boardOrigin(ctx);
  const work = await refreshWork(ctx.app, id);
  if (!work || work.askRunId !== id || !await canReadRun(ctx.app, ctx.userId, id)) throw new HttpError(404, "找不到工作会话");
  const parent = await getRun(ctx.app, id);
  if (parent.spaceId) await space(ctx, parent.spaceId);
  if (edit && ctx.role === "supervisor") {
    const task = await longTaskForRun(ctx.app, origin.id);
    if (task?.sourceKind !== "agentWork" || task.sourceId !== id || task.userId !== ctx.userId)
      throw new HttpError(403, "只能处理本次跟进的任务板");
    if (task.status !== "active" || (await getRun(ctx.app, origin.id)).output.supervisorReport)
      throw new HttpError(409, "当前跟进轮已停止派活");
    return work;
  }
  if (edit && (!([work.workConversationId, work.rootConversationId].includes(origin.conversation)) || await runUser(ctx.app, id) !== ctx.userId))
    throw new HttpError(403, "请在发起或承接这项工作的会话中操作");
  return work;
}

export function registerDelegationTools() {
  def({
    name: "dispatch_work", write: true,
    description: "各查一个系统、仓库或材料时，并行派出 2～6 块互不依赖、能分别验收的任务。device 指定设备，默认 borrow 借后端在本机只读调查；需要对方仓库或登录时用 remote，默认只读。每块写明目标、材料和验收条件；一两步能完成或各块要互等时不用。派出后结束回合，必选块收齐会再叫你。",
    schema: z.object({ title: z.string().trim().min(1).max(160), work_id: z.string().optional(), tasks: z.array(z.object({
      title: z.string().trim().min(1).max(160), goal: z.string().trim().min(1), accept: z.string().trim().min(1),
      ...boardDestination, space: z.string().optional(), agent: z.string().optional(), execution: boardExecution.optional(), required: z.boolean().optional(), deadline_minutes: z.number().int().positive().max(525600).optional(),
    })).min(2).max(6) }),
    handler: async (ctx, a) => {
      const origin = await boardOrigin(ctx);
      const { workDevices } = await import("../../context/work/work-device.ts");
      const plans = await Promise.all(a.tasks.map(async t => dbTurn(async () => {
        const remote = !!t.device && t.device !== "local" && t.mode === "remote";
        const spec = !remote && t.agent && t.agent !== "assistant" ? readAgentSpec(ctx.app, t.agent) : undefined;
        if (spec && spec.status !== "active") throw new HttpError(400, `档案 ${spec.name} 尚未启用`);
        const spaceId = await space(ctx, t.space ?? spec?.space ?? ctx.spaceId);
        const scope = assistantTaskScope(ctx);
        if (spec && !spec.spaces.includes("*")) scope.spaces = [spaceId, ...spec.spaces].filter(id => !scope.spaces || scope.spaces.includes(id));
        scope.denyTools.push(...LEND_DENIED, "notify", "ask_user", "suggest_next", "show", "wake",
          "flow_start", "improve_start", "switch_run_ai", "generate_wiki");
        scope.lark = { chats: [], draft: false, urgent: false, private: false };
        const execution = await resolveBoardExecution(ctx, t.execution, t.device);
        const boardDevice = await resolveBoardDevice(ctx, t, spaceId, execution, scope);
        return { ...t, execution, boardDevice, scope, spaceId };
      })));
      const existing = a.work_id ?? (await refreshWork(ctx.app, origin.id))?.askRunId ?? (await workInConversation(ctx.app, origin.conversation))?.askRunId;
      const current = existing ? await authorizedWork(ctx, existing, true) : null;
      if (current) await autoTurnGuard(ctx, current);
      const work = current ?? await createAgentWork(ctx.app, { askRunId: origin.id, rootConversationId: origin.conversation, spaceId: ctx.spaceId, title: a.title, startMessage: a.title });
      const ids = await dispatchBoard(ctx.app, work, plans, origin.id);
      if (!current) await openDelegatedTopic(ctx, origin.conversation, work);
      if (origin.id !== work.askRunId) await setRunOutput(ctx.app, origin.id, { boardId: work.askRunId });
      return JSON.stringify({ devices: await workDevices(ctx.app,ctx.userId), work_id: work.askRunId, tasks: ids.map((id,i) => ({ id, title: plans[i].title })), message: "这一回合到此为止，告诉本人已经分头在做，不要等、不要轮询。必选块都有结果后会再叫你。" });
    },
  });

  def({
    name: "work_status", description: "按运行或事项读分头工作的进度、等待原因和用量；work_id 读取原任务板。派出后不要轮询。",
    schema: z.object({ work_id: z.string().min(1).optional(), run_id: z.string().min(1).optional(), item_id: z.string().min(1).optional() })
      .refine(a => [a.work_id,a.run_id,a.item_id].filter(Boolean).length === 1, "指定一个 work_id、run_id 或 item_id"),
    handler: async (ctx, a) => {
      const { boardForReader, itemProgress, runProgress, progressText } = await import("../../loops/chat/progress.ts");
      const reader = { user: ctx.userId, spaces: ctx.spaces };
      const root = a.work_id ?? a.run_id;
      if (ctx.role === "front-desk" && root && reader.user !== OWNER && await runUser(ctx.app, root) !== reader.user) throw new HttpError(404, "找不到运行");
      if (a.work_id) {
        await authorizedWork(ctx, a.work_id, false);
        return JSON.stringify(await boardForReader(ctx.app, a.work_id, reader));
      }
      if (ctx.role === "front-desk" && a.run_id) {
        const { seesProgress, workTreeText } = await import("../../loops/chat/live-progress.ts");
        if (await seesProgress(ctx.app, a.run_id, reader)) return await workTreeText(ctx.app, a.run_id, reader) || "没有可见的进度";
      }
      return progressText(a.item_id ? await itemProgress(ctx.app, a.item_id, reader) : await runProgress(ctx.app, a.run_id!, reader));
    },
  });

  def({
    name: "work_review", write: true, description: "协调回合按验收条件接受、标阻塞或退回已结束的块。退回写明缺口，可以换档位、device 和 mode（local 回本机），不填沿用上次设备，每块最多重做两次；还有重做就结束本轮。",
    schema: z.object({ work_id: z.string(), decisions: z.array(z.object({ ...boardDestination, task: z.string(), decision: z.enum(["accept","redo","block"]), note: z.string().optional(), execution: boardExecution.optional() })).min(1).max(30) }),
    handler: async (ctx, a) => {
      const work = await authorizedWork(ctx, a.work_id, true);
      if (a.decisions.some(d => d.decision === "redo")) await autoTurnGuard(ctx, work);
      const board = ctx.role === "supervisor"
        ? await (await import("../../loops/chat/progress.ts")).boardForReader(ctx.app, a.work_id, { user: ctx.userId, spaces: ctx.spaces })
        : await readBoard(ctx.app, a.work_id);
      if (a.decisions.some(d => !board.tasks.some(t => t.id === d.task))) throw new HttpError(404, "找不到本板的块");
      const decisions = await Promise.all(a.decisions.map(async d => dbTurn(async () => {
        if (d.decision !== "redo") return { ...d, execution: undefined };
        const t = board.tasks.find(t => t.id === d.task)!;
        const last = t.attempts.at(-1)!;
        const target = { device: d.device ?? (last.mode ? last.device : undefined), mode: d.mode ?? (d.device === "local" ? "borrow" : last.mode), access: d.access ?? (d.device === "local" || d.mode === "borrow" ? "read" : last.access) };
        const execution = await resolveBoardExecution(ctx,d.execution ?? (target.device === "local" ? undefined : t.execution),target.device);
        const previous = await getRun(ctx.app, last.runId);
        const boardDevice = await resolveBoardDevice(ctx, target, previous.spaceId!, execution, previous.input.assistantScope as AssistantScope | undefined);
        return { ...d, execution, boardDevice };
      })));
      await reviewBoard(ctx.app, a.work_id, decisions, ctx.runId!);
      return a.decisions.some(d => d.decision === "redo") ? "已退回重做，结束本轮；结果齐后会再叫你。" : "已记录验收决定。";
    },
  });

  def({
    name: "work_cancel", write: true, description: "工作撤销时取消整板或指定块的未完成运行。退回补证据用 work_review。",
    schema: z.object({ work_id: z.string(), task: z.string().optional() }),
    handler: async (ctx, a) => { await authorizedWork(ctx, a.work_id, true); await cancelBoard(ctx.app, a.work_id, a.task); return "已取消"; },
  });

  def({
    name: "run_agent",
    description:
      "有一件能单独交付的工作时，交给合适的 Agent 档案在后台做。没有专门档案时 name=assistant 使用主助手角色完成这次任务，不新建档案。多步/长任务（要调查、产出、可能再交办或需要本人定夺）用 own_topic=true：omem 为这件事单独建一个工作会话（飞书里是一条新话题）。每轮 Agent 交回报告后，你会在那个工作会话里接手：决定继续交办（可以换 Agent）、向本人汇报结论，或请本人决定；只是接着交办时你的回复留在工作会话里（话题里有一张原地更新的进度卡），做完、要本人决定或卡住时才发到话题里，报告折叠在下面。list_agents 列出对方档案的工具时，交办前先核对。对方缺少必要的工具，那一步你自己做，或用 extra_tools 借给它这一轮。简单一次性的事 own_topic 保持 false：报告只交回给你，不会原样发给本人或群里；这一轮结束后（你在这一轮里用 read_run 读过完成的报告就不再）omem 会在本会话再给你一轮，由你按报告写回复。要在这一轮就用到结果，用 ask_agent 同步等它，不要 run_agent 之后反复 read_run 轮询。" +
      "继续一个已经在独立工作会话里进行的工作（本人补充了要求，或你看了报告认为还要再推进）：传 work_id（或 own_topic=true 且不传 name，取本会话最近一个仍在进行的工作），在原工作会话里排下一轮，同一个 Agent 接着它上一轮的会话，name 不传沿用上一轮的 Agent；不要为同一件事新开一个工作会话。上一轮它回头找你代做的（缺工具），这一轮用 extra_tools 借给它，或你先做完那一步再交办。",
    schema: z.object({
      execution: executionSchema.optional(),
      basis: z.string().trim().min(1).max(3000).optional().describe("助手派活的依据：任务书条目、本人补充或运行 ID"),
      name: z.string().optional().describe("Agent 档案名，或可交办的内置角色（assistant、researcher）；继续已有工作时不传就沿用上一轮的 Agent"),
      task: z.string().describe("完整的任务说明：背景、目标、交付物、相关会话或材料 id；复杂任务写清怎样算完成、什么情况要请本人介入。继续已有工作时写这一轮要做什么：本人的新要求或你判断还需要推进的事"),
      space: z.string().optional(),
      own_topic: z.boolean().optional().describe("长任务/多 Agent 协同：单独工作会话（飞书新话题），每轮报告交回给你继续推进"),
      work_id: z.string().optional().describe("继续这项工作（发起它的那次运行 id，r…）"),
      extra_tools: extraToolsSchema,
    }),
    handler: async (ctx, a) => {
      if (ctx.role === "supervisor" && (a.work_id || !a.name)) throw new HttpError(400, "在本长任务的话题里用 name 和 task 派活");
      if (a.work_id || (a.own_topic && !a.name)) return continueAgentWork(ctx, a);
      if (!a.name) throw new HttpError(400, "要交给哪个 Agent：传 name（档案名或 assistant）；继续已有的工作传 work_id");
      const spec = delegatableRole(a.name) ? { name: a.name, status: "active", space: undefined } : readAgentSpec(ctx.app, a.name);
      if (spec.status !== "active") throw new HttpError(400, `档案 ${a.name} 是草稿，需要本人先启用`);
      await markCarried(ctx.app, ctx.runId, [`agent:${spec.name}`]);
      const extraTools = lendTools(ctx, a.extra_tools);
      const parentInput = ctx.runId ? (await getRun(ctx.app, ctx.runId)).input : {};
      if (extraTools.length && (ctx.peer || parentInput.rule)) throw new HttpError(400, "从别的设备交办、或在规则的运行里交办时不能借工具");
      const conversationId = typeof parentInput.conversationId === "string" ? parentInput.conversationId : undefined;
      const existing = a.own_topic && conversationId && !ctx.peer && !parentInput.rule && ctx.role !== "supervisor"
        ? await workInConversation(ctx.app, conversationId) : undefined;
      if (existing) await requireWorkOperator(ctx, existing);
      const execution = await delegationExecution(ctx, a.name, a.execution, parentInput, existing);
      if (ctx.peer) return peerDispatch(ctx, spec, a.task, execution, a.space);
      if (parentInput.rule) return ruleHandoff(ctx, parentInput, spec, a.task, execution);
      const assistantScope = assistantTaskScope(ctx, spec.name);
      const lentNote = extraTools.length ? `；这一轮借给它 ${extraTools.join("、")}` : "";
      if (!conversationId) throw new HttpError(400, "只能在一个会话里交办 Agent");
      if (ctx.role === "supervisor" && ctx.runId) {
        const { checkSupervisorBasis } = await import("../../loops/supervise/supervisor-code.ts");
        await checkSupervisorBasis(ctx.app, ctx.runId, ctx.runId, a.basis);
        const { queueSupervisedAgent } = await import("../../context/work/agent-work.ts");
        const id = await queueSupervisedAgent(ctx.app, ctx.runId, { agent: spec.name, task: a.task + "\n\n跟进依据：" + a.basis, execution, assistantScope, extraTools });
        return `已在长任务话题里派给 ${spec.name}，运行 ${id}；结束后由助手接手。`;
      }
      if (a.own_topic) {
        const { startAgentWork, queueAgentRound } = await import("../../context/work/agent-work.ts");
        // The owner may continue an existing work from a different conversation (a new Feishu topic):
        // only the work of THIS conversation continues here; a work from another topic is forked
        // into this conversation so reports stop going back to the old topic.
        if (existing) {
          await autoTurnGuard(ctx, existing);
          const id = await queueAgentRound(ctx.app, existing, { agent: spec.name, task: a.task, execution, assistantScope, queuedBy: ctx.runId, extraTools });
          return `已在这项工作的话题里安排 ${spec.name} 的下一轮 ${id}${lentNote}；它交回报告后你会在这里接着处理。`;
        }
        const w = await startAgentWork(ctx.app, {
          askRunId: ctx.runId!,
          rootConversationId: conversationId,
          spaceId: await writeSpace(ctx, a.space ?? spec.space, "runs.operate"),
          title: truncate(a.task.split("\n")[0], 60),
          agent: spec.name,
          task: a.task,
          startMessage: a.task,
          execution, assistantScope, extraTools,
        });
        // Open the Feishu topic from the message that triggered this ask (lark only).
        const { inChat, anchor } = await openDelegatedTopic(ctx, conversationId, w.work);
        if (inChat && !anchor) return `已在独立工作会话把这件事交给 ${spec.name}，运行 ${w.runId}。这里没有这件事自己的飞书消息可以挂话题，它的结论和要本人决定的事会直接发在本会话（不是话题），不要说“已在话题里”。`;
        return `已在独立工作会话（飞书话题）把这件事交给 ${spec.name}，运行 ${w.runId}${lentNote}。它每轮交回报告后，你会在那个工作会话里接手推进，结论和需要本人决定的事发在那条话题里；这里回一句“已在话题里交给 ${spec.name}”就够了。`;
      }
      const r = await createRun(ctx.app, { kind: "agent", spaceId: await writeSpace(ctx, a.space ?? spec.space, "runs.operate"), title: `${spec.name}：${truncate(a.task, 50)}`, input: { spec: spec.name, task: a.task, execution, assistantScope, spaces: assistantScope.readScope, threadId: conversationId, ...(extraTools.length ? { extraTools } : {}) }, parentId: ctx.runId, userId: assistantScope.userId });
      return `已交给 ${spec.name}，运行 ${r.id}${lentNote}。它的报告只交回给你：这一轮结束后会在本会话再给你一轮按报告写回复，不要在这一轮反复 read_run 等它。`;
    },
  });

  def({
    name: "ask_agent",
    description:
      "向另一个 Agent 档案请教一个具体问题，并等它回答（同步，通常几分钟）：需要它的专长、它掌握的情况或它的判断时用。它能用自己的工具和技能去查，但不能再请教别人或交办。回答只回到你这里，由你决定怎么用；要它真正接手一件事用 run_agent。",
    schema: z.object({
      execution: executionSchema.optional(),
      name: z.string().describe("档案名（list_agents）；别的 omem 的 Agent 写「档案@节点」（常驻说明“网络里的其他 omem”里列出的）"),
      question: z.string().describe("问题本身和它需要的背景：你在做什么、卡在哪、希望它回答到什么程度"),
    }),
    handler: async (ctx, a) => {
      const userId = beneficiaryFor(ctx);
      const at = a.name.lastIndexOf("@");
      if (at > 0) {
        if (userId !== OWNER) throw new HttpError(403, "只有本人的运行能请教别的 omem 的 Agent");
        const [agent, peer] = [a.name.slice(0, at), a.name.slice(at + 1)];
        const { askPeerAgent } = await import("../../kernel/peers/mesh.ts");
        const r = await askPeerAgent(ctx.app, peer, agent, a.question, { runId: ctx.runId, asker: ctx.spec ?? "主助手" });
        return `${agent}@${peer} 的回答（对方的运行 ${r.remoteRun}）：

${r.answer}${r.missed.length ? `

（回答里有 ${r.missed.length} 处引用的材料在对方那边，这里没有订阅它所在的空间，引用打不开；要用就转述并说明出处在 ${peer}。）` : ""}`;
      }
      const spec = readAgentSpec(ctx.app, a.name);
      const execution = await toolExecution(ctx, a.execution, beneficiaryFor(ctx), policyScope(ctx.app, "agent", undefined, spec, ctx.peer ? { route: "agent:peer" } : undefined));
      if (spec.status !== "active") throw new HttpError(400, `档案 ${a.name} 是草稿，需要本人先启用`);
      if (spec.name === ctx.spec) throw new HttpError(400, "不能请教自己");
      await markCarried(ctx.app, ctx.runId, [`agent:${spec.name}`]);
      // From another device the answer can take longer than a forwarded request waits: queue it like run_agent.
      if (ctx.peer) return peerDispatch(ctx, spec, a.question, execution);
      const { consultAgent } = await import("../../loops/coding/consult.ts");
      const spaceId = userId === OWNER ? spec.space ?? ctx.spaceId : await space(ctx, spec.space);
      return consultAgent(ctx.app, { spec, execution, question: a.question, askedBy: ctx.spec ?? "主助手", parentRunId: ctx.runId, spaceId, userId,
        extra: userId === OWNER ? undefined : { readScope: ctx.spaces ?? undefined } });
    },
  });
}

/** Only a report from this work can carry the owner's verified pick into its automatic next round. */
async function delegationExecution(ctx: ToolContext, agent: string, ai: Execution | undefined, input: Record<string, unknown>, work?: AgentWork | null) {
  const userId = beneficiaryFor(ctx);
  const origin = ctx.peer ? { route: "agent:peer" } : taskOrigin("agent", input);
  if (origin && input.rule && userId !== await runUser(ctx.app, ctx.runId)) delete origin.category;
  const scope = policyScope(ctx.app, "agent", undefined, findAgentSpec(ctx.app, agent) ?? undefined, origin);
  const coordinate = input.coordinate as { workId?: string; sourceRunIds?: string[] } | undefined;
  if (work && coordinate?.workId === work.askRunId && userId === ctx.userId && input.conversationId === work.workConversationId) {
    const round = work.rounds.filter(r => r.agent !== "digester").at(-1);
    if (round?.agent === agent && coordinate.sourceRunIds?.includes(round.runId)) {
      const prev = await getRun(ctx.app, round.runId);
      const pick = prev.input.execution as Execution | undefined;
      if (prev.kind === "agent" && prev.parentId === work.askRunId && prev.input.agentWorkId === work.askRunId &&
          prev.input.threadId === work.workConversationId && prev.input.spec === agent && !prev.input.boardTaskId &&
          pick?.named && pick.source === "user" && await isOwner(ctx.app, userId) && await runUser(ctx.app, prev.id) === userId &&
          (!ai || ai.source === "auto" || ai.source === "user" && ai.profile === pick.profile && (!ai.model || ai.model === pick.model) && (!ai.effort || ai.effort === pick.effort))) {
        return validateExecution(ctx.app, pick, userId, false, scope, true);
      }
    }
  }
  return toolExecution(ctx, ai, userId, scope);
}

async function requireWorkOperator(ctx: ToolContext, work: AgentWork) {
  const user = ctx.userId;
  if (await runUser(ctx.app, work.askRunId) !== user || !await canAccessRun(ctx.app, user, work.askRunId, "runs.operate"))
    throw new HttpError(403, "只能续办自己有权操作的工作");
  await inScope(ctx, (await getThread(ctx.app, work.workConversationId)).spaceId, "工作", "runs.operate");
}

/** run_agent with work_id (or own_topic without name): the next round of a work in its own conversation. */
async function continueAgentWork(ctx: ToolContext, a: { execution?: z.infer<typeof executionSchema>; work_id?: string; name?: string; task: string; extra_tools?: string[] }) {
  // A rule's run or another device hands work on only as a fresh run (ruleHandoff, peerDispatch), never into a work here.
  const parentInput = ctx.runId ? (await getRun(ctx.app, ctx.runId)).input : {};
  if (ctx.peer || parentInput.rule) throw new HttpError(403, "从别的设备、或在规则的运行里不能接着一项已有的工作：用 run_agent(name, task) 交一件新的");
  const extraTools = lendTools(ctx, a.extra_tools);
  const lentNote = extraTools.length ? `；这一轮借给它 ${extraTools.join("、")}` : "";
  const { refreshWork, queueAgentRound, MAX_AGENT_WORK_RUNS, workInConversation, forkAgentWorkTo } = await import("../../context/work/agent-work.ts");
  const conv = typeof parentInput.conversationId === "string" ? parentInput.conversationId : undefined;
  const work = a.work_id ? await refreshWork(ctx.app, a.work_id) : conv && await workInConversation(ctx.app, conv, { includeRoot: true });
  if (!work) throw new HttpError(404, "找不到进行中的多 Agent 工作；复杂任务先用 run_agent(name, task, own_topic=true) 开始");
  await requireWorkOperator(ctx, work);
  const agent = a.name ?? work.rounds.filter((r) => r.agent !== "digester").at(-1)?.agent;
  if (!agent) throw new HttpError(400, "说不出用哪个 Agent，先用 run_agent 交办");
  const execution = await delegationExecution(ctx, agent, a.execution, parentInput, work);
  const assistantScope = assistantTaskScope(ctx, agent);
  // The owner continues the work from another conversation (a new Feishu topic): fork it into
  // this conversation so the specialist's report and every later coordination reply land here.
  if (conv && work.workConversationId !== conv) {
    const here = await getThread(ctx.app, conv);
    const otherTopic = !!String(here?.key ?? "").includes("#") && here?.key !== work.larkKey;
    if (otherTopic || work.rootConversationId !== conv) {
      await inScope(ctx, here.spaceId, "工作", "runs.operate");
      const f = await forkAgentWorkTo(ctx.app, { askRunId: work.askRunId, rootConversationId: conv, spaceId: here.spaceId, title: truncate(a.task.split("\n")[0], 60), agent, task: a.task, execution, assistantScope, queuedBy: ctx.runId, extraTools });
      return `已把这项工作转到当前话题继续（运行 ${f.runId}${lentNote}）；后续 ${agent} 的报告和协调回复都在这里，不再回到旧话题。旧话题里的经过可以用 read_conversation 读工作会话 ${work.workConversationId}。`;
    }
  }
  await autoTurnGuard(ctx, work);
  let id: string;
  try {
    id = await queueAgentRound(ctx.app, work, { agent, task: a.task, execution, assistantScope, queuedBy: ctx.runId, extraTools });
  } catch (e) {
    if (!String((e as Error).message).includes("已达上限")) throw e;
    // A cap is only a guard against loops, not a reason to drop the user's request:
    // the main assistant takes over the remaining work directly in this conversation.
    return `这项工作在独立工作会话里已循环 ${MAX_AGENT_WORK_RUNS} 轮（防失控上限）。不要再开新的工作会话；请你直接在本会话完成本人这条要求：${a.task}。需要的上下文用 read_conversation 读该工作会话，结论直接回复本人。`;
  }
  return `已在原工作会话安排 ${agent} 的下一轮 ${id}${lentNote}；它交回报告后你会接着处理。`;
}
