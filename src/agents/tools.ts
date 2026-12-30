import { maybe, seqFilter, seqSome } from "../core/seq.ts";
import { activeAssignment, assignmentValid, canEndAssignment, pinReaders, readersFor } from "../kernel/identity/run-subjects.ts";
import { withConsultationTool } from "../kernel/identity/consultation.ts";
import { readingForRun } from "../kernel/identity/visibility/private.ts";
import "../kernel/modules/host.ts";
import { z } from "zod";
import type { ToolContext } from "../kernel/tools/context.ts";
import { HttpError } from "../core/util.ts";
import { writeSpace } from "../kernel/tools/scope.ts";
import { materialIntake, type Arrived, type Arriving } from "../kernel/identity/capture/arriving.ts";
import { OWNER, userName, wordingForOthers, scopeFor, canWrite, activeUser, findUser } from "../core/users.ts";
import { pluginChange } from "../kernel/modules/plugins/catalog/objects.ts";
import { isOwner } from "../kernel/identity/permissions.ts";
import { addWatch, syncWatches, removeWatch, listWatches } from "../kernel/modules/plugins/catalog/platforms.ts";
import { type OperationWho, type Operation, digest, fingerprint, decide, auditOperation, operationWho } from "../kernel/agent/commands/operation-policy.ts";
import type { OperationRule } from "../core/config.ts";
// Every built-in tool is registered by the assembly (and the channels' tool hooks with it) wherever tool calls are made.
import "../app/agent-tools.ts";
import { toolRuleApprover, toolChannelIdentity, runWithChannelIdentity } from "../kernel/tools/channel-points.ts";
import { held } from "../kernel/tools/approval.ts";
import type { App } from "../core/app.ts";
import type { StepOperation } from "../context/items/changes/change-step-store.ts";
import { CORE_TOOLS, DIRECT_ALL, TOOL_GROUPS, helpText, MERGED_TOOLS, OTHER_NAMES, WEB_TOOL_NAMES, WORK_BOARD_TOOLS } from "./tool-help.ts";
import { toolList, contextToolNames, toolSchemas, alwaysApprove, singleReaderTool } from "../kernel/tools/catalog.ts";
import type { ImageToolOutput } from "../kernel/tools/mcp-server.ts";
import { isTaped, recordTool, LIVE_TOOLS } from "../loops/improve/evals/tape.ts";
import { tools, type Tool } from "../kernel/tools/registry.ts";
import { issuesText, meant, parseArgs, settleArgs, argNamesText, renamedText } from "../kernel/tools/tool-args.ts";
import { plainAgentMarkupDeep } from "../kernel/base/agent-markup.ts";
import { extensions } from "../kernel/modules/extension-points.ts";
import { memberToolAccess, toolCapability } from "../kernel/identity/tools.ts";
import { mark } from "../kernel/base/diagnostics/loop-monitor.ts";
import { actingMember } from "../loops/rules/acting.ts";
import { recordShadow } from "../context/memory/tools/validation.ts";
import { one, withinTx, dbTurn, dbBegun, dbAfter } from "../core/db.ts";
import { ownerAskedThisTurn } from "../kernel/tools/turn.ts";
import { homeOf, moveHome } from "../kernel/agent/host/home.ts";
import { preSendCheck, afterToolCall, ownerNews } from "../loops/chat/awareness.ts";
import { situationOfRun, situationChatScope, situationDraftRun } from "../loops/situations/chat.ts";
import { addRunEvent, runUser } from "../kernel/agent/run/runs.ts";
import { isHostBug, noteToolBug } from "../kernel/base/diagnostics/tool-bugs.ts";
import { takeBranchSyncSteering } from "../loops/coding/branch/code-round-sync.ts";
import { sayAllowed, takeSayNudge } from "../loops/chat/say.ts";
import { checkCall, nobodyReads, wrote } from "../kernel/agent/answer/check/calls.ts";
import { takeCodeSteering } from "../loops/coding/code-steer.ts";
import { setApprovalExecutor } from "../kernel/asks/asks.ts";
import { identityOwnerOf } from "../kernel/asks/recipients.ts";

export { calledThrough } from "../kernel/tools/history.ts";
export { runSendFile } from "../kernel/tools/files.ts";
export {
  type HostTool, registerTool, unregisterTools, toolAlwaysApproves, toolList, dropUnavailable, contextToolNames,
  toolSchemas, mcpTools, atHand,
} from "../kernel/tools/catalog.ts";
export {
  issueToolToken, retargetToolToken, trackCommandTurns, outsideCommandTurn, beginCommandTurn, onToolTokenRevoked,
  aliasToolToken, revokeToolToken, forgetToolTokensForTests, toolContextForToken,
} from "../kernel/tools/tokens.ts";

export type { ToolContext };

/** Tools with effects a shadow run must not have, beyond those flagged write. */
const SHADOW_BLOCKED = new Set(["save_agent", "run_agent", "save_skill", "organize_skills"]);

/**
 * A plugin tool keeps something as a source (src/kernel/modules/plugins/types.ts PluginContext.saveSource): into a
 * space this call may write, the same uri updating it. The uri is the thing's address on its platform,
 * so it is also the origin key that tells copies captured by different people apart from new things.
 */
export async function saveSourceFor(ctx: ToolContext, input: { space?: string; kind?: "doc" | "chat" | "web" | "note"; uri: string; title: string; text: string; meta?: Record<string, unknown> }) {
  if (!/^[a-z][\w.-]*:\S+$/.test(input.uri) || input.uri.length > 500) throw new HttpError(400, "uri 要写成 平台:对象 的形式（例如 notion:page/abc），不超过 500 个字符");
  if (!input.text.trim()) throw new HttpError(400, `${input.title || input.uri} 没有正文`);
  const spaceId = await writeSpace(ctx, input.space, "sources.edit");
  if (input.meta && ("original" in input.meta || "media" in input.meta)) throw new HttpError(400, "存储文件归属由宿主在保存文件时登记");
  const source: Arriving = { spaceId, kind: input.kind ?? "doc", uri: input.uri, title: input.title.trim().slice(0, 300) || input.uri, text: input.text, meta: { ...(input.meta ?? {}), originKey: input.uri, capturedBy: ctx.userId } };
  const kept = (r: Arrived) => ({ id: r.id, created: r.status === "created", changed: r.status !== "unchanged", space: spaceId });
  // At once while no plugin has to look at it first.
  const by = { userId: ctx.userId }, now = await materialIntake().bringInNow(ctx.app, source, by);
  return now ? kept(now) : materialIntake().bringIn(ctx.app, source, by).then(kept);
}

/**
 * A plugin tool's view of this person's watches (src/kernel/modules/plugins/catalog/platforms.ts): added into a space this
 * call may write, and read once right away in the background.
 */
export function watchesFor(ctx: ToolContext) {
  const userId = ctx.userId;
  return {
    add: async (input: { provider: string; kind: string; target: string; title?: string; space?: string }) => {
      const w = await addWatch(ctx.app, userId, { ...input, spaceId: await writeSpace(ctx, input.space) });
      void dbTurn(() => syncWatches(ctx.app, { id: w.id })).catch((e) => console.warn(`[omem] 平台同步失败（${w.provider} ${w.kind}）：${(e as Error).message}`)); await dbBegun();
      return w;
    },
    remove: (id: string) => removeWatch(ctx.app, userId, id),
    list: (provider?: string) => listWatches(ctx.app, userId, provider),
  };
}

const metaArgs = { omem_help: z.object({ topic: z.string().optional() }), omem_call: z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }) };

/** Tools whose write into a mirror space goes to the space's home (core/mesh-write.ts FORWARDED). */
const MIRROR_FORWARDED = new Set(["remember", "supersede", "forget", "save_note", "write_page"]);

export function approvalKey(who: OperationWho, op: Operation, rule: OperationRule) {
  return digest([who, rule.id, rule.revision, fingerprint(op, rule)]);
}

async function checkToolOperation(
  ctx: ToolContext, op: { kind: "tool"; name: string; args: Record<string, unknown> },
  who: OperationWho, { rule, action }: ReturnType<typeof decide>,
) {
  const { name, args } = op;
  if (rule && action === "deny") {
    await auditOperation(ctx.app, op, who, rule, action, "denied");
    return { text: `操作规则「${rule.title || rule.id}」拒绝调用 ${name}`, isError: true };
  }
  const key = rule && action === "approve" ? approvalKey(who, op, rule) : undefined;
  const grant = ctx.operationGrant;
  // Some native approvals resolve human names to stable IDs. Check both the original rule
  // and the IDs on the native card, including any deny rule specific to those IDs.
  let approvedKey = key;
  let approvedRule = rule;
  if (grant?.resolved) {
    const original = { ...op, args: grant.resolved.from };
    const decision = decide(ctx.app, original, who);
    approvedRule = decision.rule;
    approvedKey = approvedRule && decision.action === "approve" && digest(args) === grant.resolved.target
      ? approvalKey(who, original, approvedRule) : undefined;
  }
  if (grant && (grant.key !== approvedKey || Date.now() >= grant.expiresAt)) {
    await auditOperation(ctx.app, op, who, rule, "approve", "stale", grant.approver);
    return { text: "工具审批已失效，成员、规则或参数已变更，或已超过有效期。", isError: true };
  }
  if (rule && key && (!grant || approvedRule?.id !== rule.id)) {
    let approver: string;
    try { approver = await toolRuleApprover(ctx.app, rule.approval?.approver); }
    catch (e) {
      await auditOperation(ctx.app, op, who, rule, action, "approver unavailable");
      return { text: (e as Error).message, isError: true };
    }
    const expiresAt = Date.now() + (rule.approval?.expiresSeconds ?? 86400) * 1000;
    await auditOperation(ctx.app, op, who, rule, action, "pending", approver);
    return held({ ...ctx, operationGrant: { key, expiresAt, approver } }, name, args,
      `${await userName(ctx.app, who.member)} 的助理要调用 ${name}。规则「${rule.title || rule.id}」要求批准本次调用。\n空间 ${ctx.spaceId}，参数指纹 ${fingerprint(op, rule).slice(0, 12)}，有效期至 ${new Date(expiresAt).toISOString()}。`,
      { operationApproval: rule, askedBy: who.member, toName: await userName(ctx.app, approver) }, rule);
  }
  if (rule) await auditOperation(ctx.app, op, who, rule, action, grant ? "approved" : "allowed", grant?.approver);
  return null;
}

/** The confirmation shows exactly the canonical tool arguments that will be replayed. */
export async function itemStepOperation(app: App, userId: string, spaceId: string, op: StepOperation): Promise<StepOperation> {
  const { loadRole } = await import("../kernel/agent/run/runner.ts");
  const allowed = new Set(["write_file", "lark_send", "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_write",
    ...(TOOL_GROUPS.find(g => g.id === "object-actions")?.tools ?? [])]);
  const tool = allowed.has(op.tool) && toolList().find(t => t.name === op.tool && t.write);
  if (!tool || !(await contextToolNames({ app, userId, spaceId, spaces: [spaceId], writable: [spaceId], runId: null, actor: "agent", tools: new Set(loadRole("assistant", app).tools) })).has(op.tool))
    throw new HttpError(403, "主助手没有这项外部写入工具；不能改用命令或其他工具绕过");
  const args = tool.schema.parse(op.args) as Record<string, unknown>;
  if (op.tool === "lark_send" && (args.user_id || args.urgent || args.only_to || !args.chat_id || (args.mentions as string[] | undefined)?.includes("all")))
    throw new HttpError(400, "只能用机器人在事项关注的关联群回复，不私聊、不加急、不指定部分成员");
  if (op.tool === "lark_write" && args.approval_targets) throw new HttpError(400, "只确认这一个目标，不随操作申请其他文件的审批");
  if (op.tool !== "write_file" && JSON.stringify(args).length > 7000) throw new HttpError(400, "操作参数太长，不能完整放在确认卡片里");
  return { tool: op.tool, args };
}

/**
 * One tool call. A question-answering run's calls are also written to its recording
 * (evals/tape.ts): the tool, the full arguments and what came back, so a run collected into the
 * evaluation set later has what it needs. `omem_call` is recorded as the tool it names.
 */
export async function callTool(ctx: ToolContext, name: string, args: unknown): Promise<{ text: string; isError: boolean; image?: ImageToolOutput["image"]; deniedCapability?: string }> {
  if (!ctx.userId?.trim()) return { text: "工具调用缺少使用人。", isError: true };
  ctx = pinReaders(ctx);
  // One that writes is in a turn as a whole, its checks included; the others only where they hold a call back.
  const own = () => callForCaller(ctx, name, args);
  const call = () => withConsultationTool(ctx, () => tools.some((t) => t.name === name && t.write) ? dbTurn(own) : own());
  return ctx.runId ? readingForRun(ctx.app, ctx.runId, call) : call();
}

async function callForCaller(ctx: ToolContext, name: string, args: unknown) {
  const { runId } = ctx;
  if (name === "omem_help" || name === "omem_call" || ctx.actor !== "agent" || !runId || !await isTaped(ctx.app, runId)) {
    const out = await forReader(ctx, await callToolNow(ctx, name, args));
    if (name !== "omem_call" && name !== "omem_help" && ctx.view?.evalTools) {
      ctx.view.evalTools.result(name, args, out);
      const delivery = ctx.view.evalTools.delivery?.();
      if (delivery) out.text += `\n\n${delivery}`;
    }
    return out;
  }
  const started = Date.now();
  const out = await forReader(ctx, await callToolNow(ctx, name, args));
  recordTool(ctx.app, runId, name, args, out, Date.now() - started, !!tools.find((t) => t.name === name)?.write);
  return out;
}

/**
 * A refusal read in a turn answering a colleague is passed on to that person: the host's “本人” there is
 * the owner, by name. Not in a member's own turn, where the word also stands for the member being served
 * (“to 是本人自己”): refusals about the owner name them where they are written (auth/tools.ts).
 */
async function forReader<T extends { text: string; isError: boolean }>(ctx: ToolContext, out: T): Promise<T> {
  if (!out.isError || ctx.actor !== "agent" || ctx.userId !== OWNER || ctx.commandHomeUser !== null) return out;
  return { ...out, text: await wordingForOthers(ctx.app, out.text) };
}

async function callToolNow(ctx: ToolContext, name: string, args: unknown): Promise<{ text: string; isError: boolean; image?: ImageToolOutput["image"]; deniedCapability?: string }> {
  if (name === "omem_help" || name === "omem_call") {
    const parsed = metaArgs[name].safeParse(args ?? {});
    if (!parsed.success) return { text: `参数错误：${issuesText(parsed.error.issues)}`, isError: true };
    if (name === "omem_help") return { text: helpText(toolSchemas(await contextToolNames(ctx)), (parsed.data as { topic?: string }).topic) + await branchSyncSteering(ctx), isError: false };
    const call = parsed.data as { tool: string; args?: Record<string, unknown> };
    if (call.tool === "omem_help" || call.tool === "omem_call") return { text: "omem_call 不能调用它自己或 omem_help", isError: true };
    return callTool(ctx, call.tool, call.args ?? {});
  }
  // A backend's own citation markup reads as plain links before anything is sent or saved (core/agent-markup.ts).
  if (args && typeof args === "object" && JSON.stringify(args).includes("<RichMediaReference>")) args = plainAgentMarkupDeep(args);
  const tool = tools.find((t) => t.name === name);
  if (!tool && MERGED_TOOLS[name]) return { text: `工具 ${name} 已并入 ${MERGED_TOOLS[name].into}：${MERGED_TOOLS[name].how}`, isError: true };
  if (!tool) {
    const near = meant(name, [...await contextToolNames(ctx)]);
    if (OTHER_NAMES[name]) return { text: `工具 ${name} 不可用：omem 没有这个工具，${OTHER_NAMES[name]}。`, isError: true };
    return { text: `工具 ${name} 不可用：omem 没有这个工具${near ? `，是不是 ${near}？` : "。"}能用的工具和做法用 omem_help 看。`, isError: true };
  }
  if (name !== "act_as" && !await assignmentValid(ctx.runId))
    return { text: "账号授权已撤回或失效，请先用 act_as(user=null) 切回自己的身份。", isError: true };
  if (ctx.plugin && ["search", "list_sources", "read_source"].includes(name)) {
    const { pluginSourceSpaces } = await import("../kernel/modules/plugins/registry.ts");
    const selected = await pluginSourceSpaces(ctx.app, ctx.plugin, ctx.userId);
    if (selected) {
      const ceiling = ctx.sourceSpaces ?? ctx.spaces;
      const spaces = selected.filter(id => !ceiling || ceiling.includes(id));
      if (!spaces.length) return { text: "本轮没有可读的材料空间。", isError: true };
      if (name === "search" && args && typeof args === "object" && "branch" in args && args.branch)
        return { text: "材料检索只读所选空间已收录的版本。", isError: true };
      ctx = { ...ctx, spaces, sourceSpaces: spaces, spaceId: spaces[0], writable: [] };
      if (name === "search" && args && typeof args === "object" && !("space" in args)) args = { ...args, space: "*" };
    } else if (ctx.sourceSpaces) {
      ctx = { ...ctx, sourceSpaces: undefined };
    }
  }
  if ((ctx.role === "guest" || ctx.role === "gatekeeper") && WEB_TOOL_NAMES.some(tool => tool === name))
    return { text: "访客运行没有外部搜索工具。", isError: true };
  // A member's own 关注 at work keeps two of the owner's tools, each held to that 关注 by its handler
  // (channels/listen-member.ts OWN_WATCH_TOOLS); its reads stay within his spaces.
  const caller = ctx.userId;
  const listen = caller !== OWNER ? await import("../loops/intake/listen-member.ts") : null;
  const ownWatch = !!listen && listen.OWN_WATCH_TOOLS.includes(name) && await listen.ownWatchRun(ctx.app, caller, ctx.runId);
  // A module may grant this run a tool within the caller's readable spaces.
  const fixRun = caller !== OWNER && await seqSome(extensions("runToolGrants"), async (grant) => await grant(ctx.app, caller, ctx.runId, name));
  const resetIdentity = name === "act_as" && (args as { user?: unknown } | null)?.user === null && canEndAssignment(ctx.runId, caller);
  const scope = ownWatch || fixRun || resetIdentity ? { spaces: await scopeFor(ctx.app, caller, ctx.spaces) } : await (await memberToolAccess(ctx.app, caller, ctx))(name);
  if ("deniedCapability" in scope) return {
    text: `工具 ${name} 不可用：${scope.reason}（${scope.deniedCapability}）。请勿重试。`,
    deniedCapability: scope.deniedCapability, isError: true,
  };
  if ((ctx.tools && (!ctx.tools.has(name) || (name !== "work_status" && WORK_BOARD_TOOLS.includes(name) && !ctx.tools.has("run_agent"))))
      || (tool.available && !await tool.available(ctx.app, caller, ctx))) {
    return { text: `工具 ${name} 不可用：本次运行未开放，请勿重试。`, isError: true };
  }
  mark(`tool ${name}`);
  ctx = { ...ctx, ...scope, userId: caller };
  // Intersect the rule's and beneficiary's permissions. A new assignment also uses the beneficiary's account.
  const member = readersFor(ctx)[1];
  if (member && member !== caller && name !== "act_as") {
    if (singleReaderTool(tool)) return { text: `工具 ${name} 涉及个人数据，不能在为其他人办事时使用。`, deniedCapability: toolCapability(name), isError: true };
    const as = await (await memberToolAccess(ctx.app, member, ctx))(name);
    if ("deniedCapability" in as && as.deniedCapability !== "owner" &&
        !(as.deniedCapability === "lark.send" && await situationDraftRun(ctx.app, member, ctx.runId))) return {
      text: `工具 ${name} 不可用：以${await userName(ctx.app, member)}的身份${as.reason}（${as.deniedCapability}）。请勿重试。`,
      deniedCapability: as.deniedCapability, isError: true,
    };
    const spaces = "deniedCapability" in as ? await scopeFor(ctx.app, member, ctx.spaces) : as.spaces;
    const within = (id: string) => !spaces || spaces.includes(id);
    const writable = "deniedCapability" in as || !as.writable
      ? await maybe(ctx.writable ?? spaces ?? undefined, (xs) => seqFilter(xs, async (id) => within(id) && await canWrite(ctx.app, member, id)))
      : as.writable;
    const handoff = name === "run_agent" || name === "ask_agent" || WORK_BOARD_TOOLS.includes(name) || toolCapability(name) === "code.delegate";
    ctx = { ...ctx, spaces, writable, userId: handoff ? member : caller, ...(ctx.sourceSpaces && { sourceSpaces: ctx.sourceSpaces.filter(within) }) };
  }
  // A name the tool does not know: taken as the one it can only mean; refused when it looks like a misspelling of
  // one it has and that is not sure (the call would otherwise run without it); otherwise said after the result.
  const settled = settleArgs(tool, args, LIVE_TOOLS.has(name)), names = settled.left;
  args = settled.args as typeof args;
  if (names && Object.keys(names.guesses).length) return { text: `参数错误：${argNamesText(name, names)}`, isError: true };
  const parsed = parseArgs(tool.schema, args ?? {});
  // Not listed with the full shape of its arguments (Tool.brief, or behind omem_call): where the shape is.
  const shape = !parsed.success && (parsed.error.issues.some((i) => tool.brief?.[String(i.path[0])]) || (!CORE_TOOLS.has(name) && (await contextToolNames(ctx)).size > DIRECT_ALL)) ? `。每项怎么写见 omem_help("${name}")` : "";
  if (!parsed.success) return { text: `参数错误：${issuesText(parsed.error.issues)}${names ? `；${argNamesText(name, names)}` : ""}${shape}`, isError: true };
  if (ctx.itemStepOperation) {
    try {
      const { checkStepOperation } = await import("../loops/flows/takeover.ts");
      const op = await itemStepOperation(ctx.app, ctx.userId, ctx.spaceId, { tool: name, args: parsed.data as Record<string, unknown> });
      const c = await checkStepOperation(ctx.app, ctx.runId, ctx.userId, ctx.itemStepOperation.id, name, op.args, ctx.itemStepOperation.recheck);
      ctx = { ...ctx, larkChats: c.knobs.reply === "none" ? [] : c.chats, larkDraft: !ctx.approved && c.knobs.reply !== "auto" };
    } catch (e) { return { text: (e as Error).message, isError: true }; }
  }
  const larkIdentity = toolChannelIdentity(name, parsed.data);
  const acting = actingMember(ctx);
  if (acting && larkIdentity === "owner") return { text: "这项操作需要本人身份，请先 act_as(null) 换回本人。", isError: true };
  if (larkIdentity === "user") ctx.larkUserId ??= acting ?? ctx.userId;
  if ((ctx.shadow && (tool.write || SHADOW_BLOCKED.has(name))) || (ctx.view && name === "say"))
    return { text: await dbTurn(() => recordShadow(ctx, name, parsed.data as Record<string, unknown>)), isError: false };
  // 整理 judges where its material belongs before writing about it, and writes nothing about what it filed elsewhere (sources/ingest-homing.ts).
  if (tool.write && ctx.role === "ingest" && ctx.runId && name !== "classify_source" && name !== "stay_quiet") {
    const stop = await (await import("../context/sources/intake/ingest-homing.ts")).judgingGate(ctx.app, ctx.runId, ctx.spaceId, name, parsed.data);
    if (stop) return { text: stop, isError: true };
  }
  // An evaluation arm: library reads are done live as of the question's time; everything else is
  // answered from the case's recording, or told there was no such data then. Nothing outside is asked.
  const pairResult = ctx.view?.evalTools?.pairTool?.(name, parsed.data);
  if (pairResult) return pairResult;
  if (ctx.view?.tape && !LIVE_TOOLS.has(name)) return ctx.view.tape.tool(name, parsed.data);
  // What people will read is looked over before it is written, and before anyone is asked to approve it (kernel/agent/answer/check/).
  const checked = await checkCall(ctx, tool, parsed.data, () => callTool(ctx, name, args));
  if (checked.stop) return checked.stop;
  if (ctx.runId && !ctx.approved && extensions("cardTools")[0]?.confirmDiscovered(name)) {
    try {
      const text = await (await import("../kernel/asks/actions/options.ts")).confirmDiscovered(ctx, name, parsed.data as Record<string, unknown>);
      if (text) return { text, isError: false };
    } catch (e) { return { text: (e as Error).message, isError: true }; }
  }
  const op = { kind: "tool" as const, name, args: parsed.data };
  const who = await operationWho(ctx);
  const decision = ctx.actor === "agent" ? decide(ctx.app, op, who) : undefined;
  if (decision && (decision.rule || ctx.operationGrant)) {
    const stopped = await dbTurn(() => checkToolOperation(ctx, op, who, decision));
    if (stopped) return stopped;
  }
  const legacy = ctx.actor === "agent" && !ctx.approved && (!decision?.rule || decision.action === "log");
  // The owner letting an outside change run by itself covers the owner's own calls: a member's goes out in the member's name, who says so each time.
  const membersOwn = legacy && !await isOwner(ctx.app, caller) && !!pluginChange(name);
  if ((legacy && ctx.app.config.approvals.tools.includes(name)) || membersOwn || (ctx.actor === "agent" && !ctx.approved && alwaysApprove.has(name)))
    return dbTurn(() => held(ctx, name, parsed.data));
  // A memory, note or page written into a mirror of another node's space is written on its home (core/mesh-write.ts).
  if (tool.write && MIRROR_FORWARDED.has(name)) {
    const { forwardToHome } = await import("../kernel/peers/mesh-write.ts");
    const there = await forwardToHome(ctx.app, ctx, name, parsed.data as Record<string, unknown>);
    if (there && !there.isError) await wrote(ctx, tool, parsed.data);
    if (there) return there;
  }
  const out = await runTool(ctx, tool, name, parsed.data);
  if (checked.note && !out.isError) out.text += checked.note;
  if (names && !out.isError) out.text += `\n\n（忽略了不认识的参数。${argNamesText(name, names)}）`;
  const renamed = renamedText(settled.renamed);
  if (renamed && !out.isError) out.text += `\n\n${renamed}`;
  // On the middle rung (approval-ladder.ts): done without asking, and the owner is told what was done.
  if (legacy && (ctx.app.config.approvals.report ?? []).includes(name))
    await (await import("../kernel/asks/approval-ladder.ts")).reportDone(ctx.app, { who: ctx.spec ?? ctx.role ?? "助理", userId: ctx.userId, runId: ctx.runId }, name, parsed.data as Record<string, unknown>, out);
  return out;
}

/** Tools the owner steers a delegation with: when used from another conversation of theirs, its reports follow there. */
const STEERS_CODE = new Set(["continue_code_run", "settle_code_task", "apply_code_run"]);

/**
 * The conversation this call's run answers in becomes where the delegation reports (followOwner); a note
 * for the reply when it moved. Only a turn the owner spoke in: a handoff queued in the old topic, a wake
 * or a rule's run steering the work leaves its reports where the owner last took them.
 */
async function followFrom(ctx: ToolContext, runId: string | undefined): Promise<string> {
  if (!runId || !ctx.runId || !await ownerAskedThisTurn(ctx)) return "";
  const me = await one<{ input: string }>(ctx.app.db, "select input from runs where id = ?", ctx.runId);
  const conversationId = me ? (JSON.parse(me.input) as { conversationId?: string }).conversationId : undefined;
  try {
    const { followOwner } = await import("../loops/coding/tasks/code-chain.ts");
    return await followOwner(ctx.app, runId, conversationId, ctx.userId) ? "\n之后这次交办的结果、汇报和要本人决定的卡片都发在这个会话；飞书进度卡片还在原来的话题里，告诉本人一声。" : "";
  } catch {
    return "";
  }
}

/**
 * The owner's turn acted on a run of some work (by its run or work id) from another conversation of
 * theirs: the work is followed here from now on (agents/home.ts) — its wake-ups, results and replies
 * come here. Reading about it (read_run) is not carrying it on; only a write does.
 */
async function followWork(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const ids = [args.run_id, args.work_id].filter((x): x is string => typeof x === "string" && x.startsWith("r"));
  if (!ids.length || !ctx.runId || !await ownerAskedThisTurn(ctx)) return "";
  return withinTx(ctx.app.db, async () => {
    const me = await one<{ input: string }>(ctx.app.db, "select input from runs where id = ?", ctx.runId);
    const conversationId = me ? (JSON.parse(me.input) as { conversationId?: string }).conversationId : undefined;
    if (!conversationId) return "";
    const mine = async (id: string) => (await one<{ user_id: string | null }>(ctx.app.db, "select user_id from conversations where id = ?", id))?.user_id === ctx.userId;
    if (!await mine(conversationId)) return "";
    const anchor = (await one<{ id: string | null }>(ctx.app.db, "select json_extract(meta, '$.externalId') id from messages where run_id = ? and role = 'user' and json_extract(meta, '$.externalId') is not null order by created_at desc limit 1", ctx.runId))?.id ?? null;
    let moved = false;
    for (const id of ids) {
      if (!await one(ctx.app.db, "select 1 from runs where id = ?", id)) continue;
      const from = (await homeOf(ctx.app, id))?.conversationId;
      if (!from || from === conversationId || !await mine(from)) continue;
      if (await moveHome(ctx.app, id, conversationId, anchor)) moved = true;
    }
    return moved ? "\n这件事之后的结果、唤醒和汇报都发在这个会话。" : "";
  });
}

async function runTool(ctx: ToolContext, tool: Tool, name: string, data: unknown): Promise<{ text: string; isError: boolean; image?: ImageToolOutput["image"] }> {
  const parsed = { data };
  try {
    // A background run about to post, and the owner spoke in its scope since it began: its words go back to it first (awareness.ts).
    const recheck = await preSendCheck(ctx.app, ctx.runId, name, data as Record<string, unknown>);
    if (recheck) return recheck;
    if (name === "lark_send") {
      const situation = await situationOfRun(ctx.app, ctx.runId, ctx.userId);
      if (situation) {
        const scope = await situationChatScope(ctx.app, situation);
        ctx = { ...ctx, larkChats: scope.chats, larkDraft: scope.draft, larkBot: "main", larkPowers: undefined };
      }
    }
    const output = await runWithChannelIdentity(ctx, tool, parsed.data as Record<string, unknown>);
    await wrote(ctx, tool, parsed.data);
    const text = typeof output === "string" ? output : output.text;
    if (ctx.runId && tool.write && await one(ctx.app.db, "select id from runs where id=?", ctx.runId)) {
      await addRunEvent(ctx.app, ctx.runId, "tool-write", { name, args: parsed.data, result: String(text).slice(0, 400) });
    }
    const moved = STEERS_CODE.has(name) ? await followFrom(ctx, (parsed.data as { run_id?: string }).run_id) : tool.write ? await followWork(ctx, parsed.data as Record<string, unknown>) : "";
    const linked = await afterToolCall(ctx.app, ctx.runId, ctx.userId, name, parsed.data as Record<string, unknown>, String(text));
    return { text: text + moved + linked + (await steering(ctx)), isError: false, ...(typeof output !== "string" && { image: output.image }) };
  } catch (error) {
    if (isHostBug(error)) await noteToolBug(ctx.app, name, error, ctx.runId);
    return { text: (error as Error).message + (await steering(ctx)), isError: true };
  }
}

async function branchSyncSteering(ctx: ToolContext) {
  const sync = ctx.runId && ctx.role === "coder" && ctx.tools?.has("sync_branch") ? await takeBranchSyncSteering(ctx.app, ctx.runId) : "";
  return sync ? `\n\n---\n${sync}` : "";
}

/** Messages that arrived for this turn's conversation while it runs (steer.ts). */
async function steering(ctx: ToolContext) {
  if (!ctx.runId || nobodyReads(ctx.runId)) return "";
  try {
    // …and what the owner said in a background run's scope meanwhile (awareness.ts), each message once.
    const hasSay = sayAllowed(ctx);
    const words = await (await import("../loops/chat/steer.ts")).takeSteering(ctx.app, ctx.runId, hasSay) ?? await takeCodeSteering(ctx.app, ctx.runId) ?? "";
    const news = ctx.shadow || ctx.view ? "" : await ownerNews(ctx.app, ctx.runId);
    return await branchSyncSteering(ctx) + words + news + (hasSay ? await takeSayNudge(ctx.app, ctx.runId) : "");
  } catch (e) {
    console.warn("[omem] 补充消息没能交给正在进行的一轮：", (e as Error).message);
    return "";
  }
}

setApprovalExecutor(async (app, ask, snapshot) => {
  const { ownerId: identityOwner, rest } = identityOwnerOf(snapshot);
  const { operationApproval, askedBy: _asker, toName: _recipient, ...s } = rest as Omit<ToolContext, "app" | "tools"> & { tools: string[] | null; operationApproval?: OperationRule; askedBy?: string; toName?: string };
  // Only a stored approval may predate the explicit caller. Recover it from the original run.
  const member = s.userId ?? (ask.runId ? await runUser(app, ask.runId) : null);
  const approver = operationApproval ? s.operationGrant?.approver : identityOwner ?? member;
  if (!ask.tool || !member || !approver || ask.userId !== approver || ask.answeredBy !== approver ||
      !activeUser(await findUser(app, approver)) || !activeUser(await findUser(app, member)) || ask.runId !== s.runId ||
      (ask.runId && await runUser(app, ask.runId) !== member && activeAssignment(ask.runId)?.beneficiaryId !== member))
    return { text: "审批人或运行成员已变化，工具审批已失效。", isError: true };
  const ctx: ToolContext = { ...s, app, userId: member, spaces: await scopeFor(app, member, s.spaces), tools: s.tools ? new Set(s.tools) : null,
    approved: !operationApproval || s.approved, approvedBy: approver, accountGrant: identityOwner ? ask.tool : undefined, larkApproved: s.larkApproved || (!!identityOwner && identityOwner === s.larkUserId) };
  // Approvals saved before Feishu identity was snapshotted belong to the original run user.
  if (toolChannelIdentity(ask.tool, ask.args ?? {}) === "user") ctx.larkUserId ??= member;
  if (!ask.approved) {
    await auditOperation(app, { kind: "tool", name: ask.tool, args: ask.args }, await operationWho(ctx), operationApproval, "approve", "refused", approver);
    return { text: "已拒绝", isError: false };
  }
  const out = await callTool(ctx, ask.tool, ask.args ?? {});
  if (ctx.runId && ctx.itemStepOperation && !ctx.itemStepOperation.recheck)
    await (await import("../loops/flows/takeover.ts")).noteStepOperationResult(app, ctx.runId, ctx.itemStepOperation.id, out);
  if (operationApproval || identityOwner || out.isError) return out;
  // The owner keeps approving this tool: ask once whether it may run and be reported instead (approval-ladder.ts).
  // Changing an outside ticket asks sooner; releasing and merging are never offered.
  const change = pluginChange(ask.tool);
  void import("../kernel/asks/approval-ladder.ts").then((m) => dbAfter(() => m.suggestPromotion(app, ask, (t) => !alwaysApprove.has(t) && !change?.ships, change ? 5 : undefined))).catch((e) => console.warn(`[omem] 审批阶梯：${(e as Error).message}`));
  return out;
});
