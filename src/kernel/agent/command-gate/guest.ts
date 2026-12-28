import { commandLoan, loanMessage, managedLoan } from "../../modules/plugins/loans/commands.ts";
import { seqEvery, seqFilter } from "../../../core/seq.ts";
import { randomUUID } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { activeUser, listUsers, nameForOthers } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { cancelAsk, getAsk } from "../../asks/asks.ts";
import { audit } from "../../identity/permissions.ts";
import type { ToolContext } from "../../tools/context.ts";
import { approvalOwnerId, commandApprovals } from "../commands/channel-points.ts";
import { shownArgv } from "../commands/command-args.ts";
import type { ApprovalCall } from "../commands/command-gate.ts";
import { credentialReadOnly, describeCall, noteOperationFactHit } from "../commands/operation-facts.ts";
import { digest, executableName, type Operation, type OperationWho } from "../commands/operation-policy.ts";
import { dynamicReadPermission, knownAccess, selectReadLogin } from "../credentials/credential-access.ts";
import { credentialCommand } from "../credentials/credential-outcome.ts";
import { availableLogin } from "../credentials/credentials.ts";
import { matchesGuestArgs } from "../prompt/guest-policy.ts";
import { requireGuestSpec } from "../prompt/specs.ts";
import { addRunEvent, getRun } from "../run/runs.ts";
import { commandPolicy } from "./policy.ts";
import { contextOf, createPreAsk, cwdKey, latestPre, markPre, usePreCommand, answerOf,
  type CommandOp, type Decision, type GateContext, type PreRequest } from "./requests.ts";

type Guest = Awaited<ReturnType<typeof guestRun>>;
type Command = Extract<Operation, { kind: "command" }>;
const unavailable = "访客模式下这条命令不可用";
const queriesOnly = "这份访客档案只放行查询，这条命令是写操作，或判不出是不是只读";
const waiting = "这次没有执行，请告诉访客要等有权限的同事处理。";

async function guestRun(ctx: ToolContext, who: OperationWho) {
  const { app } = ctx;
  const runId = who.runId!, guestSpec = who.guestSpec!;
  const { chatId, senderId, senderName, bot, trial } = (await getRun(app, runId)).input as {
    chatId: string; senderId: string; senderName: string; bot?: string; trial?: unknown;
  };
  const { guest } = requireGuestSpec(app, guestSpec);
  // A guest thread can be shared by several askers. Only this run can consume its cards.
  return { ctx, app, who, runId, guestSpec, chatId, senderId, senderName, bot: bot ?? null, guest, trial: !!trial, chain: "guest-spec:" + runId };
}

async function result(g: Guest, op: Command, decision: "allow" | "deny", reason: string, holder?: string, askId?: string): Promise<Decision> {
  const { app, runId, guestSpec, chatId, senderId, senderName } = g;
  const command = op.executable;
  const detail = { runId, guestSpec, chatId, senderId, asker: senderName, command, argsHash: digest(op.argv ?? []), decision, reason, holder, askId };
  await audit(app, holder ?? g.who.member, "credentials.command", credentialCommand(command, op.argv)?.method.kind ?? command, detail);
  await addRunEvent(app, runId, "status", { ...detail, text: `访客档案 ${guestSpec} ${decision === "allow" ? "放行" : "拒绝"} ${command}，${reason}` });
  if (decision === "deny") return { decision, message: reason };
  if (holder === g.who.member) return { decision };
  return askId ? { decision, holder } : { decision, holder, guestLoan: reason };
}

/** Both a direct command and an advance request need a plugin declaration for this invocation. */
async function review(g: Guest, op: Command) {
  const { app, guest, who, runId } = g;
  const command = executableName(op.executable), argv = op.argv;
  const entry = credentialCommand(command, argv);
  const allowed = argv ? guest.allow?.filter(a => executableName(a.command) === command && matchesGuestArgs(argv, a)) : undefined;
  if (!entry || !argv || !op.cwd || !allowed?.length) return { denied: unavailable };
  const call = { command, argv, cwd: op.cwd, member: who.member, runId };
  const description = await describeCall(app, entry, call, managedLoan(app, entry) ? g.ctx : undefined);
  if (description?.dynamic && description.lendable === false) return { denied: unavailable };
  if (description?.dynamic && (description.effect !== "read" || description.inputs || description.unread)) return { denied: queriesOnly };
  const policy = await commandPolicy(app, op, who, description);
  if (policy.action === "deny") return { denied: policy.plugin ? "凭据插件拒绝了这条命令" : "操作规则拒绝了这条命令" };
  // A matched guest rule already checked the exact leading options. Never override the plugin's grammar.
  const lead = !entry.command.lead && allowed.length === 1 && allowed[0]!.lead;
  const checked = lead ? { ...entry, command: { ...entry.command, lead } } : entry;
  const { read } = await credentialReadOnly(app, checked, call, description);
  if (!read && allowed.every(a => a.readOnly)) return { denied: queriesOnly };
  const loan = read ? await commandLoan(g.ctx, entry, argv, description, true) : "allow";
  if (loan === "deny") return { denied: loanMessage };
  const needsApproval = !read || loan === "approve" || !!description?.dynamic && policy.action === "approve";
  if (needsApproval && g.trial) return { denied: "试答里只跑查询，不发审批卡" };
  return { op: { kind: "command" as const, executable: command, argv, cwd: op.cwd }, entry, description, read: !needsApproval,
    managed: read && managedLoan(app, entry), kind: entry.method.kind, waitSeconds: policy.rule?.approval?.waitSeconds ?? 90, reason: loan === "approve" ? "插件的借用规则要求逐次批准" : policy.reason };
}
type Reviewed = Exclude<Awaited<ReturnType<typeof review>>, { denied: string }>;
type Request = { calls: ApprovalCall[]; title: string; summary: string; target: { chatId?: string; replyTo?: string; inThread?: boolean } };
type ReviewedPermission = "granted" | "denied" | "unknown";
const notVerified = "没有确认该登录对这个查询目标的读取权限，没有替访客执行";
async function readPermission(g: Guest, checked: Reviewed, holder: string): Promise<ReviewedPermission> {
  if (!checked.description?.dynamic) return "granted";
  if (!await availableLogin(g.app, holder, checked.kind)) return "unknown";
  return dynamicReadPermission(g.app, checked.entry, checked.description, {
    requester: g.who.member, holder, runId: g.runId, args: checked.op.argv,
  });
}


async function openCard(g: Guest, calls: (Reviewed & { cwd: string | null })[], request?: Request) {
  const { app, guestSpec, runId, chatId, who } = g;
  const channel = commandApprovals()!;
  const hasLogins = (id: string) => seqEvery(calls, async c => await availableLogin(app, id, c.kind) &&
    (!c.description?.dynamic || !c.description.resource || (await knownAccess(app, c.kind, c.description.resource, id, true))?.allowed !== 0));
  const group = g.guest.approver === "members";
  const bot = group ? g.bot : null;
  const people: PreRequest["approvers"] = [];
  if (await hasLogins(who.member)) {
    const open = approvalOwnerId(app);
    const ids = bot && bot !== "main" ? await channel.approverIds(app, who.member, "本人", bot)
      : { lark: open ?? "", larkIds: open ? [open] : [] };
    people.push({ userId: who.member, name: await nameForOthers(app, who.member), ...ids });
  }
  if (group) {
    const members = await seqFilter(await listUsers(app), async u => u.id !== who.member && u.kind === "person" && activeUser(u) && await hasLogins(u.id));
    people.push(...await channel.guestApprovers(app, chatId, bot, members.map(u => u.id)));
  }
  if (!people.length) return;
  const commands = calls.map(({ op, cwd, reason }) => ({
    command: op.executable, shown: shownArgv(op.argv), argsHash: digest(op.argv), cwd, judgeReason: reason,
  }));
  const first = commands[0], seconds = Math.min(...calls.map(c => c.waitSeconds));
  const names = people.map(p => p.name).join("、");
  const context: GateContext = {
    handler: "command-gate", key: "pre:" + randomUUID(), chain: g.chain, command: first.command, args: [], shown: first.shown,
    cwd: first.cwd ?? "", rule: -1, reuse: "once", expireHours: seconds / 3600, note: "", reason: "",
    approverName: names, approverWhy: "访客档案指定的审批人", lark: !group && people[0].lark ? { id: people[0].lark, idType: "open_id" } : null,
    ownerLark: null, expiresAt: new Date(Date.now() + seconds * 1000).toISOString(), judge: calls[0].kind, member: who.member,
    kind: "command", ruleId: "guest-spec/" + guestSpec, revision: 1, argsHash: first.argsHash, runKey: "", ownerChoices: false,
    pre: { guestSpec, approvers: people, chatId, bot, commands, title: request?.title ?? "访客命令审批",
      summary: `访客档案 ${guestSpec} 替${g.senderName}申请运行命令。批准后用批准人的登录执行。${calls.some(c => c.description?.dynamic) ? "查询权限未得到充分核验，请确认仅本次使用你的登录。" : ""}\n${request?.summary ?? ""}`.trim() },
  };
  const ask = await createPreAsk(app, runId, who.member, context);
  if (group) await channel.sendPre(app, { askId: ask.id, context, runId, chatId, target: request?.target ?? { chatId }, bot,
    mentions: [], allowed: [...new Set(people.flatMap(p => p.larkIds))] });
  else await channel.send(app, ask.id, context, runId);
  await addRunEvent(app, runId, "status", { text: `访客档案 ${guestSpec} 申请运行 ${commands.map(c => c.command).join("、")}，等${names}批准`, askId: ask.id });
  return { id: ask.id, index: 0 };
}

export async function requestGuestApproval(ctx: ToolContext, who: OperationWho, request: Request) {
  const g = await guestRun(ctx, who);
  const needed: (Reviewed & { cwd: string | null })[] = [];
  for (const call of request.calls) {
    const cwd = call.cwd ? cwdKey(call.cwd) : null;
    const op: CommandOp = { kind: "command", executable: call.command, argv: call.args, cwd: cwd ?? "." };
    const checked = await review(g, op);
    if (checked.denied !== undefined) {
      await result(g, op, "deny", checked.denied);
      throw new HttpError(403, checked.denied);
    }
    if (checked.read && !checked.description?.dynamic) continue;
    if (checked.description?.dynamic) {
      const holder = await selectReadLogin(g.app, who.member, checked.kind) ?? who.member;
      const permission = await readPermission(g, checked, holder);
      if (permission === "denied") throw new HttpError(403, notVerified);
      if (permission === "granted" && checked.read) continue;
    }
    if (g.trial) throw new HttpError(403, "试答里不发审批卡");
    if (needed.some(c => c.op.executable === checked.op.executable && digest(c.op.argv) === digest(op.argv) && c.cwd === cwd)) continue;
    if ((checked.description?.dynamic || checked.managed) && !cwd) throw new HttpError(400, "这条命令需要按完整参数和目录逐次批准，请写明执行目录");
    needed.push({ ...checked, cwd });
  }
  if (!needed.length) return "这些只读命令不需要审批，直接执行即可。";
  const card = await openCard(g, needed, request);
  if (!card) {
    for (const c of needed) await result(g, c.op, "deny", waiting);
    throw new HttpError(403, waiting);
  }
  return "已发出审批卡片。请在本轮原样运行卡上的命令，宿主等待批准后用批准人的登录执行，每条只放行一次。";
}

export async function gateGuestCommand(ctx: ToolContext, who: OperationWho, op: Command,
  req: { stage?: "before-wrapper" | "wrapper"; holderExecution?: boolean; noApproval?: boolean }): Promise<Decision> {
  const { app } = ctx, g = await guestRun(ctx, who);
  // An ACP request for a direct executable skips the wrapper that supplies the approved login.
  if (!req.stage) return result(g, op, "deny", unavailable);
  const checked = await review(g, op);
  if (checked.denied !== undefined) return result(g, op, "deny", checked.denied);
  const before = req.stage === "before-wrapper";
  const { managed } = checked;
  if (managed && !before && !req.holderExecution) return result(g, op, "deny", unavailable);
  if (checked.read) {
    if (before) return { decision: "allow" };
    await noteOperationFactHit(app, g.runId, checked.description);
    const holder = req.holderExecution && checked.description?.lendable !== false
      ? await selectReadLogin(app, who.member, checked.kind) ?? who.member : who.member;
    const permission = await readPermission(g, checked, holder);
    if (permission === "granted") {
      if (checked.description?.dynamic && !req.holderExecution) return result(g, op, "deny", notVerified);
      const reason = holder !== who.member ? "替访客用成员开放的登录运行只读命令" : "替访客用本人的登录运行只读命令";
      const allowed = await result(g, op, "allow", reason, holder);
      return checked.description?.dynamic || managed ? { ...allowed, holder, guestLoan: reason } : allowed;
    }
    if (permission === "denied") return result(g, op, "deny", notVerified);
    if (g.trial || !req.holderExecution) return result(g, op, "deny", notVerified);
  }
  if (!checked.read && checked.description?.dynamic && !before) {
    const holder = await selectReadLogin(app, who.member, checked.kind) ?? who.member;
    if (await readPermission(g, checked, holder) === "denied") return result(g, op, "deny", notVerified);
  }
  if (req.noApproval) return result(g, op, "deny", waiting);
  const found = await latestPre(app, g.chain, who.member, checked.op, managed || !!checked.description?.dynamic) ?? await openCard(g, [{ ...checked, cwd: cwdKey(checked.op.cwd) }]);
  if (!found) return result(g, op, "deny", waiting);
  const { id, index } = found;
  const ask = await answerOf(app, id, Date.parse((await contextOf(app, id)).expiresAt) - Date.now());
  if (!ask) {
    await cancelAsk(app, id, "访客命令审批超时");
    await commandApprovals()!.close(app, await getAsk(app, id), await contextOf(app, id));
  }
  if (!ask?.approved) return result(g, op, "deny", ask?.status === "answered" ? "审批人拒绝了这条命令" : waiting, undefined, id);
  const by = ask.answeredBy!;
  if (by !== who.member && !before && !req.holderExecution) return result(g, op, "deny", "这里无法用批准人的登录执行", undefined, id);
  const policy = await commandPolicy(app, checked.op, { ...who, member: by }, checked.description);
  if (policy.action === "deny") return result(g, op, "deny", "操作规则或插件拒绝用批准人的登录执行", undefined, id);
  if (checked.description?.dynamic || managed) {
    const fresh = await describeCall(app, checked.entry, { command: checked.op.executable, argv: checked.op.argv,
      cwd: checked.op.cwd, member: who.member, runId: g.runId }, managed ? ctx : undefined);
    if (digest(fresh) !== digest(checked.description)) return result(g, op, "deny", "审批期间查询判定已变化", undefined, id);
  }
  if (checked.description?.dynamic && !before &&
      (!req.holderExecution || !await availableLogin(app, by, checked.kind) || await readPermission(g, checked, by) === "denied"))
    return result(g, op, "deny", notVerified, undefined, id);
  if (!await usePreCommand(app, id, index, ctx.commandTurn ?? null, before ? ctx.commandTurn : undefined))
    return result(g, op, "deny", "这次批准已使用", undefined, id);
  if (before) return { decision: "allow" };
  const reason = by === who.member ? "本人批准，用本人的登录执行" : `${await nameForOthers(app, by)}批准，用这位成员的登录执行`;
  await markPre(app, id, index, reason);
  await commandApprovals()!.close(app, ask, await contextOf(app, id));
  const approved = await result(g, op, "allow", reason, by, id);
  // The exact one-shot approval is also consumed when the holder is the
  // owner. Explicitly select their isolated login, rather than a direct run.
  return checked.description?.dynamic || managed ? { ...approved, holder: by } : approved;
}
