import { assignmentValid } from "../../identity/run-subjects.ts";
import { seqEvery, seqFilter, seqFind, seqMap } from "../../../core/seq.ts";
import { redactBody } from "../../../adapters/remote/recording/redact.ts";
import { credentialCommand, guestCredential, writeLoanKey } from "../credentials/credential-outcome.ts";
import { answerOperationFact, credentialReadOnly, describeCall, noteOperationFactHit, operationFactText } from "./operation-facts.ts";
import { dynamicReadPermission, knownAccess } from "../credentials/credential-access.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import { shownArgv } from "./command-args.ts";
import { auditOperation, currentRules, decide, digest, fingerprint, operationWho, saveOperationRules, type Operation } from "./operation-policy.ts";
import { randomUUID } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { operationRuleSchema, type CommandRule, type OperationRule } from "../../../core/config.ts";
import { all, one, run, withinTx, dbStart, dbAfter } from "../../../core/db.ts";
import { HttpError, now, truncate } from "../../../core/util.ts";
import { canReadRun } from "../../identity/permissions.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { activeUser, findUser, nameForOthers, OWNER } from "../../../core/users.ts";
import { audit } from "../../identity/permissions.ts";
import { addRunEvent, getRun } from "../run/runs.ts";
import { askNotice, cancelAsk, createAsk, getAsk, registerAskHandler, type Ask } from "../../asks/asks.ts";
import type { ToolContext } from "../../tools/context.ts";
import { approvalOwnerId, approverByName, commandApprovals, type CommandCardState } from "./channel-points.ts";
import { channelDirectId } from "../../identity/channel-ids/channel-points.ts";
import { commandLine, legacyArgs, safeReason, type Approver, entryMatches, type PolicyDecision, commandPolicy, guestReadsAllowed, findMember, fence, requestLine } from "../command-gate/policy.ts";
import { chainOf, safeJson, type OperationGrant, type GateContext, type PreRequest, type PreMatch, type BrowserCheck, type Decision, signalDecision, listenForDecision, openCommandCardOnce, answerOf, record, useGrant, type CommandOp, preEligible, contextOf, approvalRule, preCommands, latestPre, usePreCommand, markPre, holderLogin, shownName, commandChoices, effectChoice, rememberJudged, settled, tellRun, createPreAsk, followTime } from "../command-gate/requests.ts";
import { commandLoan, loanMessage, managedLoan } from "../../modules/plugins/loans/commands.ts";
import { reviewCalls, type ApprovalCall, type FollowRequest } from "../command-gate/preflight.ts";
import { followUpAgent } from "../command-gate/follow-up.ts";
import { gateGuestCommand, requestGuestApproval } from "../command-gate/guest.ts";

export { GATE_EXIT, gateBurst, gatePaths, remoteOnlyGit, syncCommandGate, GATE_SCRIPT, commandGateDir, withGatePath } from "../command-gate/wrapper.ts";
export { matchCommandRule, commandLine, findMember, withEntry, approverChoices } from "../command-gate/policy.ts";
export { type BrowserCheck, type Decision, answerOf, signalDecision, releaseGuestCards } from "../command-gate/requests.ts";

/**
 * Command rules (docs/v2/kernel/command-gate.md): before an agent's process runs a protected command, a
 * wrapper of the same name in front of its PATH asks omem (`POST /api/command-gate`), which lets
 * it through, refuses it, or holds it for someone's approval on a card or the web page.
 *
 * Outside the Linux sandbox, interception relies on PATH. Sandboxed runs also cover installed
 * entry points with read-only mounts and use an authorized executor for credentialed commands.
 */

/** The owner's id where approval cards go (the channel's main bot), also while its module is off; undefined without one. */
const ownerLark = approvalOwnerId;
/** The escaping card text had, kept for the question the web and the cards show. */
const markupText = (s: string) => s.replace(/[&<>*_~`#:[\]()|]/g, (c) => `&#${c.codePointAt(0)};`);

async function resolveEntry(app: App, entry: string, why: string): Promise<Approver> {
  const owner = (reason: string): Approver => {
    const id = ownerLark(app);
    return { userId: OWNER, lark: id ? { id, idType: "open_id" } : null, name: "本人", why: reason };
  };
  if (entry === "owner") return owner(why);
  if (entry.startsWith("user:")) {
    const id = entry.slice(5);
    const u = await findUser(app, id);
    if (!u || u.disabledAt) return owner(`找不到用户 ${id}，改由本人批准`);
    if (id === OWNER) return owner(why);
    const open = await channelDirectId(app, "lark", id);
    return { userId: id, lark: open ? { id: open, idType: "open_id" } : null, name: u.name, why };
  }
  const who = entry.slice(5).trim();
  try {
    const p = await approverByName(app, who);
    if ("all" in p) return owner("审批人不能是所有人，改由本人批准");
    const { identityOwner } = await import("../../../core/users.ts");
    const user = await identityOwner(app, "lark", p.userId);
    return { userId: user && await findUser(app, user) && !(await findUser(app, user))!.disabledAt ? user : OWNER, lark: { id: p.userId, idType: p.userId.startsWith("ou_") ? "open_id" : "user_id" }, name: p.name || who, why };
  } catch (e) {
    return owner(`找不到飞书用户「${who}」（${truncate((e as Error).message, 80)}），改由本人批准`);
  }
}

async function approverFor(app: App, rule: CommandRule, nominated: string | undefined, caller: string): Promise<Approver> {
  if (rule.approver === "caller") {
    if (caller !== OWNER && !activeUser(await findUser(app, caller))) throw new HttpError(403, "运行调用者没有有效的成员身份");
    return resolveEntry(app, caller === OWNER ? "owner" : "user:" + caller, "这次运行的调用者");
  }
  if (rule.approver !== "run") return resolveEntry(app, rule.approver, "规则指定的审批人");
  if (!nominated?.trim()) return resolveEntry(app, "owner", "运行没有用 OMEM_APPROVER 提名审批人，改由本人批准");
  const entry = await seqFind(rule.approvers, (e) => entryMatches(app, e, nominated));
  if (!entry) return resolveEntry(app, "owner", `运行提名的「${truncate(nominated, 40)}」不在这条规则的审批人名单里，改由本人批准`);
  return resolveEntry(app, entry, `运行提名（OMEM_APPROVER=${truncate(nominated, 40)}）`);
}

/** A protected command an agent's process is about to run (POST /api/command-gate). */
export async function commandGate(app: App, ctx: ToolContext, req: { command: string; args: string[]; cwd: string; approver?: string; reason?: string; credentialExecution?: boolean }, session?: string, noApproval = false): Promise<Decision> {
  return gateOperation(app, ctx, { kind: "command", executable: req.command, argv: req.args, cwd: req.cwd }, { ...req, stage: "wrapper", holderExecution: !!req.credentialExecution, noApproval }, session);
}

/** Both ACP and PATH consult the current rule again before using an approval. */
export async function gateOperation(app: App, ctx: ToolContext, op: Operation, req: {browser?: BrowserCheck; approver?: string; reason?: string; stage?: "before-wrapper" | "wrapper"; /** An HTTP request's page, shown to the approver. */ page?: string;
  /** The wrapper lets omem run a declared command itself (on another holder's login). */ holderExecution?: boolean; noApproval?: boolean;
  /**
   * A request in a browser profile lent to this run (remote/lending.ts): judged as the profile's owner, whose rules
   * and approvers apply. `ask`: the owner lent it with each write asked, so a write no rule of theirs holds waits
   * for them on a card that also offers 这次运行里一律放行.
   */
  lend?: { lender: string; ask?: { ruleId: string; host: string; title: string } }} = {}, session?: string, egress?: { evaluate: () => ReturnType<typeof decide>; fallback: boolean; waitSeconds: number; fieldSummary?: string; signal?: AbortSignal }): Promise<Decision> {
  if (!await assignmentValid(ctx.runId)) return { decision: "deny", message: "规则使用账号的授权已失效" };
  const who = await operationWho(ctx);
  if (op.kind === "command" && who.guestSpec) return gateGuestCommand(ctx, who, op, req);
  const beneficiaryId = who.member;
  if (req.lend) who.member = req.lend.lender;
  const lendAsk = req.lend?.ask;
  const forLend = (d: PolicyDecision): PolicyDecision => !lendAsk || d.action === "deny" || (d.rule && d.action === "approve") ? d
    : { action: "approve", rule: { id: lendAsk.ruleId, enabled: true, revision: 1, title: lendAsk.title, action: "approve",
      match: { kind: "http", source: "browser", host: lendAsk.host }, approval: { approver: "caller", reuse: "once", waitSeconds: 90, expiresSeconds: 3600 } } };
  if (op.kind === "http" && op.source === "browser" && req.browser?.skill) who.skill = req.browser.skill;
  // The assistant answering a guest borrows the host login.
  const guest = op.kind === "command" && !egress ? await guestCredential(ctx, op.executable, op.argv) : undefined;
  const call = op.kind === "command" ? { command: op.executable, argv: op.argv ?? [], cwd: op.cwd ?? "", member: who.member, runId: ctx.runId } : null;
  const entry = call && !egress ? guest || credentialCommand(call.command, [...call.argv]) : undefined;
  const operation = entry && call ? await describeCall(app, entry, call, ctx) : null;
  if (ctx.observationOnly && op.kind === "command" &&
      (!entry || !call || !req.holderExecution || !(await credentialReadOnly(app, entry, call, operation)).read))
    return { decision: "deny", message: "临时观测只允许运行凭据插件能确认只读的命令" };
  const knownRead = guest && call && (guestReadsAllowed(app) || managedLoan(app, guest)) ? await credentialReadOnly(app, guest, call, operation) : null;
  const managedGuest = !!guest && !!knownRead?.read && managedLoan(app, guest);
  const loan = managedGuest && call ? await commandLoan(ctx, guest, call.argv, operation, true) : "allow";
  if (loan === "deny" || managedGuest && req.stage !== "before-wrapper" && !req.holderExecution)
    return { decision: "deny", message: loanMessage };
  if (guest && operation?.dynamic && operation.lendable === false)
    return { decision: "deny", message: "插件没有允许替访客借用登录执行这次调用" };
  if (guest && operation?.dynamic && operation.effect === "read" && !operation.resource)
    return { decision: "deny", message: "无法确认此次查询的具体资源，没有替访客借用登录" };
  if (guest && operation?.dynamic && operation.resource && (await knownAccess(app, guest.method.kind, operation.resource, who.member, true))?.allowed === 0)
    return { decision: "deny", message: "该账号没有这个查询目标的读取权限" };
  const guestRead = !!knownRead?.read && operation?.lendable !== false;
  const dynamicGuestRead = !!guest && operation?.dynamic === true && operation.effect === "read";
  let guestProof: "granted" | "denied" | "unknown" | undefined;
  // The owner said in this conversation that the turn may use their login (front-desk.ts useOwnerLogin).
  // Read once per call: a command already waiting on its card is released by that card instead.
  const ownerSaid = !!guest && !!ctx.runId && !!(await getRun(app, ctx.runId)).output.ownerLogin;
  const forGuest = (d: PolicyDecision): PolicyDecision => {
    if (!guest || d.action === "deny") return d;
    if (loan === "approve" && d.action !== "unavailable" && d.action !== "approve") return { action: "approve", rule: {
      id: "guest/loan/" + guest.method.kind + "/" + guest.command.name, enabled: true, revision: 1, action: "approve",
      match: { kind: "command", executable: guest.command.name }, title: "插件借用权限要求批准本次查询", approval: { approver: "owner", reuse: "once" } } };
    if (dynamicGuestRead && d.rule && d.action === "approve")
      return { ...d, rule: { ...d.rule, approval: { ...d.rule.approval, approver: "owner", reuse: "once" } } };
    if (dynamicGuestRead && req.stage === "before-wrapper") return d;
    if (dynamicGuestRead && guestProof !== "granted") {
      return { action: "approve", rule: { id: `guest/${guest.method.kind}/${guest.command.name}`, enabled: true, revision: 1,
        match: { kind: "command", executable: guest.command.name }, action: "approve",
        title: `未确认查询权限，是否用你的登录执行这一次 ${guest.command.name}`, approval: { approver: "owner", reuse: "once" } } };
    }
    if (d.rule && d.action === "approve")
      return d.rule.approval?.approver === "caller" ? { ...d, rule: { ...d.rule, approval: { ...d.rule.approval, approver: "owner" } } } : d;
    if (ownerSaid || guestRead && guestReadsAllowed(app)) return d;
    return { action: "approve", ...(operation?.dynamic && { dynamic: true as const }), rule: { id: `guest/${guest.method.kind}/${guest.command.name}`, enabled: true, revision: 1,
      match: { kind: "command", executable: guest.command.name }, action: "approve", title: `替不是 omem 用户的同事运行 ${guest.command.name}`, approval: { approver: "owner" } } };
  };
  const evaluate = async (): Promise<PolicyDecision> => {
    const fresh = entry && call && (operation?.dynamic || operation?.inputs) ? await describeCall(app, entry, call, ctx) : operation;
    if (operation?.dynamic ? digest(fresh) !== digest(operation) : operation?.inputs !== fresh?.inputs) return { action: "deny" };
    return forLend(forGuest(await (egress ? egress.evaluate() : commandPolicy(app, op, who, fresh))));
  };
  const judged: PolicyDecision = await (egress ? egress.evaluate() : commandPolicy(app, op, who, operation));
  if (req.browser && op.kind === "http") return browserDecision(app, ctx, op, judged, req.browser, req.page ?? "");
  if (judged.plugin) {
    const detail = { plugin: judged.plugin, action: judged.rule || judged.factAllowed ? judged.action : "abstain", reason: judged.reason, runId: ctx.runId };
    await audit(app, who.member, "command.judge", judged.plugin, detail);
    if (ctx.runId) await addRunEvent(app, ctx.runId, "status", { text: "插件判定：" + (judged.rule?.title ?? detail.action), ...detail });
  }
  if (dynamicGuestRead && guest && call && judged.action !== "deny" && req.stage !== "before-wrapper") {
    if (req.stage !== "wrapper" || !req.holderExecution)
      return { decision: "deny", message: "这次读取需用持有人的独立登录环境执行，请通过受保护命令入口运行。" };
    guestProof = await dynamicReadPermission(app, guest, operation,
      { holder: who.member, requester: who.member, runId: ctx.runId, args: call.argv });
    if (guestProof === "denied") return { decision: "deny", message: "该账号没有这个查询目标的读取权限" };
  }
  const decision = forLend(forGuest(judged));
  const policy = decision.rule;
  if (policy?.approval?.approver === "caller" && (ctx.role === "guest" || ctx.commandHomeUser === null))
    return { decision: "deny", message: "访客运行没有调用者审批权限" };
  await auditOperation(app, op, who, policy, decision.action, "策略判定");
  // Only probe a holder once their login has been shared for reads or explicitly approved for this call.
  let ownerWrite: Decision["ownerWrite"];
  const allow = async (exactHolderApproval = false): Promise<Decision> => {
    if (dynamicGuestRead && guest && operation && call && req.stage !== "before-wrapper") {
      // Re-describe and re-check in approvedExecution before actual execution.
      // Only a consumed grant by the holder can allow an unknown permission result.
      if (!exactHolderApproval && guestProof !== "granted")
        return { decision: "deny", message: "没有确认该账号的读取权限，也没有持有人对本次命令的批准。" };
      return { decision: "allow", holder: who.member,
        ...(!exactHolderApproval && { guestLoan: "已核实持有人对本次查询的读取权限，按访客设置执行。" }) };
    }
    if (managedGuest && req.stage !== "before-wrapper") return { decision: "allow", holder: who.member,
      ...(!exactHolderApproval && { guestLoan: "按访客设置借用登录执行查询" }) };
    if (guest && (guestRead || ownerSaid) && decision.action !== "deny" && decision.action !== "approve" && op.kind === "command") {
      const asker = ctx.runId ? (await one<{ name: string | null }>(app.db, "select json_extract(trigger, '$.by.name') as name from runs where id = ?", ctx.runId))?.name : undefined;
      const what = guestRead ? "只读命令" : "命令";
      const detail = { runId: ctx.runId, holder: OWNER, command: guest.command.name, argsHash: digest(op.argv),
        reason: `替不是 omem 用户的同事运行${what}，用本人的登录${guestRead ? "" : "（本人在会话里说了这一轮用自己的登录）"}` };
      await audit(app, OWNER, "credentials.command", guest.method.kind, { ...detail, asker: asker ?? null });
      if (ctx.runId) await addRunEvent(app, ctx.runId, "status", { ...detail, text: `替群里的同事${asker ? ` ${asker} ` : ""}运行${what} ${guest.command.name}，用的是${await nameForOthers(app, OWNER)}的${guest.method.name}。` });
    }
    return ownerWrite ? { decision: "allow", ownerWrite } : { decision: "allow" };
  };
  if (decision.action === "deny") return { decision: "deny", message: !policy && decision.reason ? decision.reason : `omem 的${op.kind === "command" ? "命令规则" : "操作规则"}「${policy?.title || policy?.id}」不允许 Agent 执行这项操作。` };
  // The shell line that starts this command may only now be writing the file it names (`cat > q.sql; tool --file q.sql`):
  // the wrapper judges it right before it runs, with the file there.
  if (req.stage === "before-wrapper" && operation?.unread && judged.plugin && !guest) return { decision: "allow" };
  if (req.noApproval && decision.action !== "allow" && decision.action !== "log") return { decision: "deny", message: "评测重答不执行需要审批或无法判定的命令" };
  if (!policy || decision.action !== "approve") {
    if (req.stage !== "before-wrapper" && (decision.factAllowed || guestRead && !ownerSaid)) await noteOperationFactHit(app, ctx.runId, operation);
    return allow();
  }
  if (op.kind === "command" && (!op.argv || !op.cwd)) return { decision: "deny", message: "缺少命令参数或工作目录，无法绑定授权" };
  await expireCommandAsks(app);
  // A request is named by its method, host and path: the query and the body stay out of cards and the audit trail.
  const command = op.kind === "command" ? op.executable : op.kind === "file" ? op.operation : op.kind === "http" ? requestLine(op) : op.kind;
  const args = op.kind === "command" ? (policy.approval?.reuse ? legacyArgs(op.argv!) : policy.match.kind === "command" ? policy.match.subcommand ?? [] : [])
    : op.kind === "file" ? [op.path.slice(0,300)] : [];
  const cwd = op.kind === "command" ? op.cwd! : op.kind === "http" ? truncate(req.page ?? "", 300) : "";
  const runId = ctx.runId;
  const actor = who.member;
  const index = currentRules(app).findIndex(r => r.id === policy.id);
  const rule = approvalRule(policy, command);
  if (operation?.dynamic || loan === "approve") rule.reuse = "once";
  if (egress) rule.waitSeconds = Math.min(rule.waitSeconds, egress.waitSeconds);
  const chain = runId ? await chainOf(app, runId) : session ?? randomUUID();
  const judgedScope = decision.plugin ? [decision.plugin, policy.approval?.approver, decision.reason, policy.title, ...(decision.askEffect && operation ? [operation.op] : [])] : [];
  const exact = fingerprint(op, policy);
  const target = loan === "approve" ? exact : decision.judgeKey ?? exact;
  const approvalTarget = decision.askEffect && operation ? exact : target;
  const key = digest([...(operation?.dynamic ? ["invocation-v2", operation.plugin, operation.op, operation.effect, operation.inputs ?? null] : []), who.member, policy.id, policy.revision, approvalTarget, ...judgedScope,
    ...(decision.plugin ? [] : [who.role, who.profile, who.space, who.backend])]);
  // The plugin read these calls whole and found no write in them: one approval may cover the run's others of the same kind.
  const group = decision.plugin && operation?.dynamic && operation.effect === "unknown" && !guest && !egress && runId ? operation.group : undefined;
  const runKey = group ? digest(["group-v1", decision.plugin, group, policy.id, policy.approval?.approver, who.member])
    : digest([who.member, policy.id, policy.revision, ...(decision.plugin ? [...judgedScope, target] : [])]);
  const loanKey = entry && runId && op.kind === "command" ? writeLoanKey(runId, who.member, entry.method.kind, command, op.argv!, cwd) : undefined;
  const takeGrant = async () => {
    const current = egress ? egress.evaluate() : decide(app, op, who);
    const latest = forLend(forGuest(current));
    if (operation?.dynamic) {
      const currentRestriction = decide(app, op, who, true);
      if (op.kind !== "command" || credentialCommand(command, op.argv)?.method.kind !== operation.plugin ||
          currentRestriction.action === "deny" || currentRestriction.action === "unavailable" ||
          (currentRestriction.rule ? (currentRestriction.rule.id !== policy.id || currentRestriction.rule.revision !== policy.revision) &&
              !((loan === "approve" || dynamicGuestRead) && policy.id.startsWith("guest/") && currentRestriction.action !== "approve")
            : !decision.plugin && !policy.id.startsWith("guest/"))) return false;
    } else if (decision.plugin ? current.rule || credentialCommand(command, op.kind === "command" ? op.argv : undefined)?.method.kind !== decision.plugin
      : latest.rule?.id !== policy.id || latest.rule.revision !== policy.revision || latest.action !== "approve") return false;
    if (egress?.fallback && await one(app.db, "select 1 from asks where json_extract(context,'$.key')=? and status='answered' and approved=1 and json_extract(context,'$.scope')='always' limit 1", key)) return true;
    const reusable = loan !== "approve" && (!operation?.dynamic || group) && runId && await one(app.db, `select 1 from asks where json_extract(context,'$.runKey') = ? and json_extract(context,'$.chain') = ? and
      json_extract(context,'$.scope') = 'run' and status='answered' and approved=1 and json_extract(context,'$.grantUntil') > ?
      and (run_id = ? or json_extract(context,'$.retryRunId') = ?)
      and exists(select 1 from runs where id=? and status='running') limit 1`, runKey, chain, now(), runId, runId, runId);
    if (reusable) return true;
    // A reserved grant can only finish at the wrapper during the prompt that reserved it.
    const wrapperTurn = req.stage === "wrapper" ? ctx.commandTurn ?? null : null;
    const grant = await one<{id:string; context:string; answered_by:string}>(app.db, `select id,context,answered_by from asks where json_extract(context,'$.key')=? and json_extract(context,'$.chain')=?
      and status='answered' and approved=1 and coalesce(json_extract(context,'$.scope'),'once')='once'
      and (run_id is ? or json_extract(context,'$.retryRunId')=? or json_extract(context,'$.reuse')='window')
      and json_extract(context,'$.grantUntil') > ? and coalesce(json_extract(context,'$.used'),0)=0
      and (json_extract(context,'$.wrapperTurn') is null or json_extract(context,'$.wrapperTurn') = ?)
      order by json_extract(context,'$.wrapperTurn') is not null desc, answered_at desc limit 1`, key,chain,runId,runId,now(),wrapperTurn);
    if (!grant || dynamicGuestRead && grant.answered_by !== who.member) return false;
    const saved = safeJson(grant.context) as GateContext;
    // A broad plugin key or a reusable command approval must never authorize another loan.
    if (saved.ownerLend && (!loanKey || saved.ownerLendKey !== loanKey || saved.reuse !== "once" ||
        grant.answered_by !== (await hostAccount(app)).userId || !saved.grantUntil || saved.grantUntil <= now())) return false;
    if (!await useGrant(app, grant.id, wrapperTurn, req.stage === "before-wrapper" ? ctx.commandTurn : undefined)) return false;
    if (saved.ownerLend && req.stage === "wrapper" && req.holderExecution && entry && loanKey)
      ownerWrite = { key: loanKey, until: saved.grantUntil!, registration: entry.method.signal };
    return true;
  };
  if (await takeGrant()) {
    await auditOperation(app, op, who, policy, "allow", "使用已有授权");
    return allow(true);
  }
  // An approval the agent asked for in advance on a card in the business chat (request_command_approval).
  let preNote: PreMatch & { text: string } | undefined;
  if (op.kind === "command" && !guest && !egress && preEligible(ctx)) {
    const pre = await usePreRequest(app, ctx, op as CommandOp, who, { rule, chain, index, policy: decision, exactDirectory: !!operation?.dynamic, stage: req.stage, holderExecution: !!req.holderExecution, nominated: req.approver });
    if (pre && "decision" in pre) return pre.decision;
    preNote = pre;
  }
  // The same command already waiting in this chain: wait on that card instead of sending another.
  const pending = async () => (await seqMap(await all<{ id: string }>(app.db, "select id from asks where status = 'pending' and json_extract(context, '$.handler') = 'command-gate' and json_extract(context, '$.key') = ? and json_extract(context, '$.chain') = ? and run_id is ? order by created_at desc limit 1", key, chain, runId), (r) => getAsk(app, r.id)))[0];
  let ask = await pending();
  let approverName: string, told: string, answered: Ask | null;
  let opening: ReturnType<typeof listenForDecision> | undefined;
  try {
    if (!ask) {
      const lending = !!lendAsk && policy.id === lendAsk.ruleId;
      const approver = lending ? await resolveEntry(app, who.member === OWNER ? "owner" : "user:" + who.member, "借出这份浏览器资料的主人")
        : await approverFor(app, rule, req.approver, who.member);
      if (egress?.signal?.aborted) return { decision: "deny", message: "出网入口已关闭" };
      approverName = approver.name;
      const asker = guest && runId ? (await one<{ name: string | null }>(app.db, "select json_extract(trigger, '$.by.name') as name from runs where id = ?", runId))?.name : undefined;
      const lend = op.kind === "command" && !guest && !egress && runId && approver.userId === OWNER
        ? await (await import("../credentials/credential-execution.ts")).ownerLendLine(app, ctx, command, op.argv!, operation) : null;
      const reason = safeReason(guest ? `替群里的同事${asker ? ` ${asker} ` : ""}运行，用的是你的登录${dynamicGuestRead && guestProof !== "granted" ? "；资源服务未能核实你的读取权限，只请求你批准完整参数对应的这一次查询" : ""}${req.reason ? `；${req.reason}` : ""}` : req.reason);
      ask = await openCommandCardOnce(app, runId, chain, key, async () => await pending() ??
        openAsk(app, { runId, key, chain, command, args, cwd, rule, index, approver, reason,
        grant: { beneficiaryId, judge: decision.plugin, judgeReason: decision.reason, keyed: !!(decision.plugin && decision.judgeKey && runId),
          ...(decision.plugin && decision.remember ? { remember: decision.remember, rememberChoice: decision.judgeKey && runId ? 2 : 1 } : {}),
          operation: operation ?? undefined,
          effectChoices: loan !== "approve" && approver.userId === OWNER && operation?.effect === "unknown"
            ? policy.id.startsWith("guest/") ? (operation.lendable === false ? undefined : "guest") : decision.askEffect ? "judge" : lend ? "owner-lend" : undefined : undefined,
          shown: op.kind === "command" ? shownArgv(op.argv!) : undefined, member: who.member, kind: op.kind, ruleId: policy.id, revision: policy.revision, runKey, egressFallback: egress?.fallback, fieldSummary: egress?.fieldSummary, argsHash: op.kind === "command" ? digest(op.argv) : undefined,
          ownerChoices: loan !== "approve" && !policy.id.startsWith("guest/") && approver.userId === OWNER && (!approver.lark || approver.lark.id === ownerLark(app)),
          runChoice: loan !== "approve" && policy.id.startsWith("guest/") && !!runId && approver.userId === OWNER && (!approver.lark || approver.lark.id === ownerLark(app)),
          ...(lending ? { lendChoice: true, ownerChoices: false } : {}),
          ...(preNote ? { preApproved: preNote.text } : {}),
          ...(lend ? { ownerLend: lend, ownerLendKey: loanKey, keyed: false, remember: undefined, ownerChoices: false, runChoice: false } : {}),
          ...(operation?.dynamic ? { keyed: false, remember: undefined, effectChoices: undefined, ownerChoices: false, runChoice: false, groupChoice: !!group && !lend } : {}) } },
        id => { opening = listenForDecision(app, id, egress?.signal); }));
      // The pre-request led to this card: it is used up, and its own card says the command went on to a second approval.
      if (preNote && await markPre(app, preNote, `执行时还要 ${approver.name === "本人" ? await nameForOthers(app, OWNER) : approver.name} 再批一次`, { use: true })) { await dbStart(() => refreshCard(app, preNote.id)); }
      if (!opening) approverName = (await contextOf(app, ask.id)).approverName;
      else await record(app, runId, actor, "command.ask", { command, args: op.kind === "command" ? shownArgv(op.argv!) : args, cwd, approver: approver.name, result: `等 ${approver.name} 批准（${approver.why}）`, rule: index, askId: ask.id });
      if (opening && rule.approver === "run" && approver.userId !== OWNER) {
        const { userId } = await hostAccount(app);
        const { notify } = await import("../../asks/notify.ts");
        if (!runId || await canReadRun(app, userId, runId)) await notify(app, { userId, title: `运行提名 ${approver.name} 审批命令`, body: truncate(commandLine(command, args), 300), link: runId ? `#/runs/${runId}` : "#/", urgency: "silent" });
      }
    } else approverName = (await contextOf(app, ask.id)).approverName;
    // What the agent reads may end up in an answer to other people: the owner by name there.
    told = approverName === "本人" ? await nameForOthers(app, OWNER) : approverName;
    answered = await answerOf(app, ask.id, rule.waitSeconds * 1000, egress?.signal, opening);
  } finally { opening?.close(); }
  if (answered?.status === "answered" && answered.approved) {
    // Taken by this request (a once-only approval is used up here).
    const latest = await evaluate();
    const same = digest(latest) === digest(decision);
    const allowed = (await contextOf(app, ask.id)).scope === "always" && !decision.plugin ? latest.rule : undefined;
    if ((same && await takeGrant()) || (allowed?.id === policy.id && allowed.revision === policy.revision + 1 && allowed.action === "allow")) {
      await record(app, runId, actor, "command.allow", { command, args, cwd, approver: approverName, result: `${approverName} 批准，放行`, rule: index, askId: ask.id });
      return allow(true);
    }
    return { decision: "deny", message: "授权已失效或已被消费" };
  }
  if (answered?.status === "cancelled") return { decision: "deny", message: "审批已取消，这次没有执行。" };
  if (egress && !answered) {
    await cancelAsk(app, ask.id, "出网审批超时");
    return { decision: "deny", message: "出网审批超时，请求已拒绝" };
  }
  if (answered?.status === "answered" && !answered.approved) {
    return { decision: "deny", message: `${told} 拒绝了这${op.kind === "http" ? "个请求" : "条命令"}${answered.answer ? `，理由：${answered.answer}` : ""}。不要改用其他路径或方式绕过；按理由调整做法，或把情况告诉提问的人。` };
  }
  await record(app, runId, actor, "command.pending", { command, args: op.kind === "command" ? shownArgv(op.argv!) : args, cwd, approver: approverName, result: `${rule.waitSeconds} 秒内没有批准，先返回`, rule: index, askId: ask.id });
  if (op.kind === "http") return { decision: "pending", askId: ask.id, message: `这个请求（${command}）需要 ${told} 批准，审批卡片已发出；这次没有发出去。批准后原样重做这一步，不要换别的页面、接口或方式绕过。` };
  return { decision: "pending", askId: ask.id, message: `这条命令需要 ${told} 批准，审批卡片已发出；批准后会唤醒你，届时原样重新执行这条命令。不要改用其他路径或方式绕过。` };
}

/**
 * The gate meets a call someone approved in advance on a card in the business chat. The approver is the
 * one this call needs (the run's caller for a `caller` rule): it goes through. Someone else who holds a
 * usable login of this command's kind: it runs on his login (his click on this exact call is his consent
 * for this one call), when this path lets omem run it. Otherwise it goes on to the usual card, which says
 * he already approved. A refusal refuses the call. Each call on the card runs once.
 */
async function usePreRequest(app: App, ctx: ToolContext, op: CommandOp, who: Awaited<ReturnType<typeof operationWho>>,
  c: { rule: CommandRule; chain: string; index: number; policy: PolicyDecision; exactDirectory: boolean; stage?: "before-wrapper" | "wrapper"; holderExecution: boolean; nominated?: string }): Promise<{ decision: Decision } | PreMatch & { text: string } | undefined> {
  const found = await latestPre(app, c.chain, who.member, op, c.exactDirectory, ctx.runId);
  if (!found) return;
  const { id, index, follow } = found;
  const ask = await answerOf(app, id, c.rule.waitSeconds * 1000) ?? await getAsk(app, id);
  if (ask.status === "pending") {
    return { decision: { decision: "pending", askId: id,
      message: `这条命令在等 ${(await contextOf(app, id)).approverName} 在群里的审批卡片上批准；批准后会唤醒你，届时原样执行。不要再发一张审批卡片，也不要改用其他路径或方式绕过。` } };
  }
  const p = await contextOf(app, id);
  const call = preCommands(p).find(x => x.index === index && x.follow === follow);
  if (follow && (ask.choice !== 1 || !ask.approved || call?.policyHash !== digest(c.policy) ||
      !ask.answeredBy || !activeUser(await findUser(app, ask.answeredBy)))) return;
  if (ask.status !== "answered" || !call || !p.grantUntil || p.grantUntil <= now() || call.used) return;
  const by = ask.answeredBy ?? "";
  const byName = await shownName(app, by);
  if (!ask.approved) return { decision: { decision: "deny",
    message: `${byName} 在群里拒绝了这条命令${ask.answer ? `，理由：${ask.answer}` : ""}。没有执行；不要改用其他路径或方式绕过，按理由调整做法，或把情况告诉提问的人。` } };
  const final = c.stage !== "before-wrapper";
  const consume = () => usePreCommand(app, found, c.stage === "wrapper" ? ctx.commandTurn ?? null : null, c.stage === "before-wrapper" ? ctx.commandTurn : undefined);
  const settle = async (outcome: string, result: string, failed = false) => {
    await withinTx(app.db, async () => {
      const executedByRun = p.pre?.followUp && !failed && !follow ? ctx.runId! : undefined;
      await markPre(app, found, outcome, { failed, executedByRun });
      await record(app, ctx.runId, who.member, failed ? "command.failed" : "command.allow", {
        command: call.command, args: call.shown, cwd: op.cwd, approver: byName, result, rule: p.rule, askId: id, argsHash: call.argsHash,
      });
    });
    await dbStart(() => refreshCard(app, id));
  };
  const designated = await approverFor(app, c.rule, c.nominated, who.member);
  if (by === designated.userId) {
    if (!await consume()) return;
    if (final) await settle(`已放行，用${await shownName(app, who.member)}的身份执行`, `${byName} 在群里批准，放行`);
    return { decision: { decision: "allow" } };
  }
  const entry = credentialCommand(op.executable, op.argv);
  let why: string | undefined;
  if (c.rule.approver !== "caller") why = `这条命令按规则要 ${designated.name === "本人" ? await shownName(app, OWNER) : designated.name} 批准`;
  else if (!entry) why = "这条命令不是凭据插件登记的命令，没法改用他的登录执行";
  else if (by !== OWNER && !activeUser(await findUser(app, by))) why = `${byName} 已不是有效的成员`;
  else if (!await holderLogin(app, by, entry.method.kind)) why = `${byName} 没有可用的${entry.method.name}登录`;
  else if (by !== OWNER && !sandboxSupport().ok) why = "这台机器不能在他的账号环境里运行命令（需要沙箱）";
  else if (!c.stage || (c.stage === "wrapper" && !c.holderExecution)) why = "这次的命令不经 omem 执行，没法改用他的登录";
  if (why) return { ...found, text: `${byName} 已在群里批准了这条命令；${why}，所以还要再批一次` };
  // His own rules and the plugin's verdict for him still apply: a refusal for him stays a refusal.
  const forHolder = await commandPolicy(app, op, { ...who, member: by });
  if (forHolder.action === "deny") {
    if (await usePreCommand(app, found, ctx.commandTurn ?? null))
      await settle("未执行，批准人的命令规则不允许", `${byName} 的命令规则拒绝了本次执行`, true);
    return { decision: { decision: "deny", message: `omem 的命令规则「${forHolder.rule?.title || forHolder.rule?.id}」不允许用${byName}的登录执行这条命令。` } };
  }
  // The wrapper asks again right after; it is the one that takes the approval and has omem run the call.
  if (!final) return { decision: { decision: "allow" } };
  if (!await consume()) return;
  // Consume before dispatch, but report success only after the command and outcome check finish.
  return { decision: { decision: "allow", holder: by, preApproval: {
    approvedBy: by,
    async finish(failure) {
      const outcome = failure ? `执行失败，${failure}` : `用${byName}的登录执行成功`;
      await settle(outcome, `${byName} 在群里批准，${outcome}`, !!failure);
    },
  } } };
}

const cardUpdates = new Map<string, Promise<void>>();
async function refreshCard(app: App, id: string) {
  // A slower patch for the first command must not erase a later command's result.
  const next = (cardUpdates.get(id) ?? Promise.resolve()).then(async () => closeCard(app, await getAsk(app, id), await contextOf(app, id))).catch(() => {});
  cardUpdates.set(id, next);
  await next;
  if (cardUpdates.get(id) === next) cardUpdates.delete(id);
}

/** Approvers as the card needs them: omem members with a Feishu id this bot can @ and match clicks against. */
async function resolveApprovers(app: App, names: string[], bot: string | null) {
  const channel = commandApprovals();
  if (!channel) throw new HttpError(503, "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务");
  const out: PreRequest["approvers"] = [];
  for (const raw of names) {
    const userId = await findMember(app, raw);
    if (!userId) throw new HttpError(400, `「${raw}」不是 omem 的成员：审批人要写 omem 成员的名字、邮箱或 id，不是成员的人不能批准`);
    const user = await findUser(app, userId);
    if (userId !== OWNER && !activeUser(user)) throw new HttpError(400, `「${raw}」在 omem 里不是有效的成员`);
    const name = await shownName(app, userId);
    const ids = await channel.approverIds(app, userId, name, bot);
    if (!out.some((p) => p.userId === userId)) out.push({ userId, name, ...ids });
  }
  return out;
}

/** One call the agent lists on a card; `cwd` omitted: any directory. */
export type { ApprovalCall };

/**
 * request_command_approval: the agent asks in advance for a few exact calls it will run in this run's chain
 * (a script's writes for one request, in order). The host checks each against the same rules and plugin
 * verdict the gate uses, then posts its own card into the business chat for the people named; only their
 * clicks, recorded by the host, count. One click approves the set; each call on it runs once.
 */
export async function requestCommandApproval(ctx: ToolContext, a: { calls: ApprovalCall[]; followUp?: FollowRequest; chatId: string;
  target: { chatId?: string; replyTo?: string; inThread?: boolean }; approvers: string[]; mentions?: string[]; title: string; summary: string; expireHours?: number }): Promise<string> {
  const { app } = ctx;
  const who = await operationWho(ctx);
  if (a.followUp && who.guestSpec) throw new HttpError(403, "访客不能申请定时唤醒的审批");
  if (who.guestSpec) return requestGuestApproval(ctx, who, a);
  const guestTurn = ctx.commandHomeUser === null && (ctx.role === "assistant" || (!!ctx.spec && !ctx.role)) && !ctx.view &&
    ctx.larkChats?.length === 1 && ctx.larkChats[0] === a.chatId && a.calls.length > 0 &&
    await seqEvery([...a.calls, ...(a.followUp?.commands ?? [])], async call => !!await guestCredential(ctx, call.command, call.args));
  if (!ctx.runId || (!guestTurn && !preEligible(ctx))) throw new HttpError(403, "访客只能由主助手在当前群申请凭据插件登记的命令，旁观运行不能申请审批");
  const runId = ctx.runId;
  const chain = await chainOf(app, runId);
  const { needed, later, skipped, commands, followUp: plan } = await reviewCalls(app, who, a.calls, a.followUp);
  const followUp = plan && { ...plan, agentSpec: await followUpAgent(app, runId, who.member) };
  const skippedNote = skipped.length ? `这些命令现在不需要审批，没有列上卡片，直接执行即可：${skipped.join("；")}。` : "";
  if (!needed.length) return `${skippedNote || "这些命令按现在的规则都不需要审批。"}没有发卡片。`;
  const bot = ctx.larkBot ?? null;
  const people = await resolveApprovers(app, a.approvers, bot);
  if (!people.length) throw new HttpError(400, "至少要一位审批人");
  const mentions = await seqMap(a.mentions?.length ? a.mentions : people.map((p) => p.userId), async (m) => {
    const id = await findMember(app, m);
    const hit = people.find((p) => p.userId === id);
    if (!hit) throw new HttpError(400, `「${m}」不在审批人里：mentions 只能写 approvers 里的人`);
    return hit;
  });
  const waiting = await seqFilter(await seqMap(needed, (n) => latestPre(app, chain, who.member, { ...n.op, cwd: n.cwd ?? "" }, n.policy.dynamic, runId, guestTurn)), async (w) => w && (await getAsk(app, w.id)).status === "pending");
  if (waiting.length && followUp) throw new HttpError(409, "本次命令已有待批卡片，未新增或更改后续审批。按原卡的决定处理");
  if (waiting.length === needed.length) return `这些命令已经有审批卡片在等 ${(await contextOf(app, waiting[0]!.id)).approverName} 批准，没有再发。批准后会唤醒你。${skippedNote}`;
  const hours = Math.min(a.expireHours ?? Infinity, ...[...needed, ...later].map((n) => n.rule.expireHours));
  const names = people.map((p) => p.name).join("、");
  const first = needed[0];
  const context: GateContext = {
    handler: "command-gate", key: "pre:" + randomUUID(), chain, command: first.op.executable, args: [], shown: commands[0].shown, cwd: first.cwd ?? "",
    rule: currentRules(app).findIndex((r) => r.id === first.policy.rule.id), reuse: "once", expireHours: hours, note: first.rule.note, reason: "",
    approverName: names, approverWhy: "审批卡片上列出的人", lark: { id: people[0].lark, idType: "open_id" }, ownerLark: null,
    expiresAt: new Date(Date.now() + hours * 3600_000).toISOString(),
    judge: first.policy.plugin, judgeReason: first.policy.reason, member: who.member, kind: "command", ruleId: first.policy.rule.id, revision: first.policy.rule.revision,
    argsHash: commands[0].argsHash, runKey: "", ownerChoices: false,
    pre: { ...(guestTurn && { guestTurn: true }), approvers: people, title: truncate(a.title, 60), summary: truncate((guestTurn ? "访客申请。" : "") + a.summary, 1000), chatId: a.chatId, bot, commands, followUp },
  };
  const ask = await createPreAsk(app, runId, people.find((p) => p.userId === who.member)?.userId ?? people[0].userId, context);
  const sent = await commandApprovals()!.sendPre(app, { askId: ask.id, context, runId, chatId: a.chatId, target: a.target, bot, mentions,
    allowed: [...new Set(people.flatMap((p) => p.larkIds))] });
  for (const p of preCommands(context)) await record(app, runId, who.member, "command.ask", { command: p.command, args: p.shown, argsHash: p.argsHash, cwd: p.cwd ?? "", approver: names, result: `等 ${names} 在群里批准（${p.follow ? "定时唤醒后" : "Agent 预先请求"}）`, rule: context.rule, askId: ask.id });
  setTimeout(() => void dbAfter(() => expireCommandAsks(app)).catch(() => {}), hours * 3600_000 + 1000).unref();
  // What each approver's click leads to, so the agent can tell the people in the chat.
  const designated = await approverFor(app, first.rule, undefined, who.member);
  const second = designated.name === "本人" ? await shownName(app, OWNER) : designated.name;
  const ownLogin = (user: string) => seqEvery([...needed, ...later], async (n) => {
    const entry = credentialCommand(n.op.executable, n.op.argv);
    return n.rule.approver === "caller" && !!entry && await holderLogin(app, user, entry.method.kind);
  });
  const route = async (p: PreRequest["approvers"][number]) => p.userId === designated.userId ? `${p.name} 批准后直接执行`
    : await ownLogin(p.userId) ? `${p.name} 批准后用他自己的登录执行` : `${p.name} 批准后执行时还要 ${second} 再批一次`;
  const where = commands.every((p) => p.cwd === null) ? "" : `；写了目录的要在那个目录执行`;
  return `已在群里发出审批卡片（${sent.messageId}），列了 ${commands.length} 条命令，等 ${names} 批准，${Math.round(hours * 10) / 10} 小时内有效。${(await seqMap(people, route)).join("；")}。` +
    (followUp ? `另列了 ${followUp.commands.length} 条后续命令。只执行本次命令，确认生效后用 wake(after=到期时刻, approval_id="${ask.id}", note=复核事项) 绑定一次唤醒。后续命令到期复核后再处理。拒绝则停止。${skippedNote}` :
    `${guestTurn ? "批准后宿主会单独唤醒助手" : "有人批准或拒绝后宿主会唤醒你"}：批准了就原样执行卡片上的命令（直接执行或由脚本执行都行，程序名和参数一字不差${where}），每条只放行一次；拒绝了就按理由处理。不要再自己发审批卡片。${skippedNote}`);
}

/** Someone on a pre-request's card answered: the decision is kept for the calls, and the run hears of it. */
async function preAnswered(app: App, ask: Ask, c: GateContext, by: string) {
  const follow = c.pre!.followUp;
  if (follow) follow.approved = !!ask.approved && ask.choice === 1;
  const calls = preCommands(c).filter(x => !x.follow || follow?.approved || !ask.approved);
  c.grantUntil = new Date(Date.now() + c.expireHours * 3600_000).toISOString();
  await run(app.db, "update asks set context=? where id=?", JSON.stringify(c), ask.id);
  await audit(app, ask.answeredBy ?? "", ask.approved ? "operation.approve" : "operation.reject", c.command, { kind: c.kind, ruleId: c.ruleId, revision: c.revision, member: c.member,
    runId: ask.runId, approver: ask.answeredBy, approverWhy: c.pre!.guestSpec ? c.approverWhy : "群里的审批卡片", result: ask.approved ? "批准" : "拒绝", argsHashes: calls.map((x) => x.argsHash), followUp: follow?.approved, chatId: c.pre!.chatId, pre: true });
  if (!c.pre!.guestSpec) for (const x of calls) await record(app, ask.runId, ask.answeredBy ?? "", ask.approved ? "command.approve" : "command.reject", { command: x.command, args: x.shown, cwd: x.cwd ?? "", approver: by,
    argsHash: x.argsHash, result: ask.approved ? `${by} 在群里批准` : `${by} 在群里拒绝${ask.answer ? `：${truncate(ask.answer, 200)}` : ""}`, rule: c.rule, askId: ask.id });
  const fresh = await getAsk(app, ask.id);
  await refreshCard(app, ask.id);
  if (signalDecision(fresh) || c.pre!.guestSpec || (c.pre!.guestTurn && !ask.approved)) return;
  const list = calls.filter(x => !x.follow).map((x) => `\`${truncate(commandLine(x.command, x.shown), 300)}\`${x.cwd ? `（目录 ${x.cwd}）` : ""}`).join("、");
  const these = follow ? "本次命令" : calls.length > 1 ? `这 ${calls.length} 条命令` : "这条命令";
  const next = ask.approved && follow ? `${follow.approved ? "后续也已批准，不能提前执行" : "只批了本次，到期后再申请审批"}。本次生效 ${followTime(follow.afterMinutes)}后到期。核实生效时间后，在本轮用 wake(after=到期时刻, approval_id="${ask.id}", note=复核事项) 唤醒本任务。` : "";
  await tellRun(app, fresh, c, ask.approved
    ? `${by} 在群里批准了命令 ${list}。原样执行${these}（直接执行或由脚本执行都行，程序名和参数一字不差），每条只放行一次；用谁的登录执行由 omem 按批准人决定。不要再发审批卡片。${next}`
    : `${by} 在群里拒绝了命令 ${list}${ask.answer ? `，理由：${ask.answer}` : ""}。没有执行；不要换方式绕过，按理由调整做法，或把情况告诉提问的人。`);
}

/** A held extension request resumes only with its own card and after checking today's rules. */
async function browserDecision(app: App, ctx: ToolContext, op: Extract<Operation, {kind: "http"}>, policy: PolicyDecision,
  check: BrowserCheck, page: string): Promise<Decision> {
  const { rule, action } = policy;
  const url = new URL(op.url);
  const rules = currentRules(app);
  const rulesVersion = digest(rules.map(r => [r.id, r.revision]));
  // 原值留在浏览器：字段未知须单次审批，在场和记住规则都不能跳过它。
  const maskedRule = action === "unavailable" && !!op.redactedBodyPaths?.length && !op.bodyTruncated;
  const finish = (value: Decision): Decision => ({ ...value, ...(rule && { rule: rule.title ?? rule.id }), ...(rule?.scope?.skill && { skill: check.skill }) });
  if (action === "unavailable" && !maskedRule) return finish({ decision: "deny", reason: "rule", message: "正文已截断，无法核对这条请求体规则" });
  if (check.askId) {
    const row = await one<{ context: string; status: string; approved: number }>(app.db, "select context,status,approved from asks where id=?", check.askId);
    const grant = row && (safeJson(row.context) as GateContext);
    if (!grant?.browser || grant.member !== ctx.userId || grant.browser.requestKey !== check.requestKey || grant.expiresAt <= now()
        || row?.status === "cancelled" || (row?.status === "answered" && !row.approved))
      return finish({ decision: "deny", reason: "approval", message: "这个请求的审批已拒绝、失效或不匹配" });
    if (action === "deny") return finish({ decision: "deny", reason: "rule", message: rule?.title ?? "操作规则拒绝这个请求" });
    if (row!.status === "pending") return finish({ decision: "pending", reason: "approval", askId: check.askId });
    const remembered = rule?.id === grant.browser.allowRule.id && action === "allow";
    if ((!remembered && grant.browser.rulesVersion !== rulesVersion) || !await useGrant(app, check.askId, null))
      return finish({ decision: "deny", reason: "approval", message: "规则已变化或一次授权已使用" });
    return finish({ decision: "allow", reason: "approval" });
  }
  if (action === "deny") return finish({ decision: "deny", reason: "rule", message: rule?.title ?? "操作规则拒绝这个请求" });
  if (rule && action === "allow") return finish({ decision: "allow", reason: "rule" });
  if (!maskedRule && check.present && !(action === "approve" && rule?.whenPresent === "ask")) return finish({ decision: "allow", reason: "presence" });
  const command = requestLine(op);
  const index = rule ? rules.indexOf(rule) : -1;
  const approverRule: CommandRule = { command, args: "", note: rule?.title ?? rule?.id ?? "未配置放行规则",
    action: "approve", approver: rule?.approval?.approver ?? "caller", approvers: rule?.approval?.approvers ?? [],
    reuse: "once", waitSeconds: 1, expireHours: Math.min(check.expiresAt - Date.now(), (rule?.approval?.expiresSeconds ?? 86400) * 1000) / 3600_000 };
  const approver = await approverFor(app, approverRule, undefined, ctx.userId);
  const match = rule?.match.kind === "http" ? rule.match : undefined;
  const allowRule: OperationRule = {
    id: "browser/" + randomUUID(), revision: 1, enabled: true, title: command, action: "allow",
    scope: { ...rule?.scope, members: [ctx.userId], ...(check.skill ? { skill: check.skill } : {}) },
    match: { kind: "http", source: "browser", methods: [op.method], host: url.hostname,
      pathRegex: "^" + url.pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", body: match?.body },
  };
  const browser = { browserId: check.browserId, requestKey: check.requestKey, rulesVersion, method: op.method,
    host: url.host, path: url.pathname, rule: approverRule.note,
    body: redactBody(check.body ?? JSON.stringify(op.body))?.slice(0, 4000), reason: maskedRule ? "规则匹配字段已遮盖，需要本人批准" : rule ? "按操作规则审批" : "没见过的写接口", allowRule };
  const ask = await openAsk(app, { runId: ctx.runId, key: check.requestKey, chain: check.browserId, command, args: [], cwd: page,
    rule: approverRule, index, approver, reason: "", grant: { browser, member: ctx.userId, kind: "http", ruleId: rule?.id ?? "",
      revision: rule?.revision ?? 0, runKey: check.requestKey, ownerChoices: !maskedRule && approver.userId === OWNER && (!approver.lark || approver.lark.id === ownerLark(app))
        && rules.length < 200 && operationRuleSchema.safeParse(allowRule).success } });
  return finish({ decision: "pending", reason: rule ? "rule" : "default", askId: ask.id, message: "在等本人批准" });
}

async function openAsk(
  app: App,
  c: { grant: OperationGrant; runId: string | null; key: string; chain: string; command: string; args: string[]; cwd: string; rule: CommandRule; index: number; approver: Approver; reason: string },
  beforeSave?: (id: string) => void,
): Promise<Ask> {
  const expiresAt = new Date(Date.now() + (c.grant.egressFallback !== undefined ? c.rule.waitSeconds * 1000 : c.rule.expireHours * 3600_000)).toISOString();
  const context: GateContext = {
    ...c.grant,
    handler: "command-gate",
    key: c.key,
    chain: c.chain,
    command: c.command,
    args: c.args,
    cwd: c.cwd,
    rule: c.index,
    reuse: c.rule.reuse,
    expireHours: c.rule.expireHours,
    note: c.rule.note,
    reason: c.reason,
    approverName: c.approver.name,
    approverWhy: c.approver.why,
    lark: c.approver.lark,
    callerOnly: c.rule.approver === "caller",
    ownerLark: c.rule.approver === "caller" ? null : ownerLark(app) ?? null,
    expiresAt,
  };
  const line = commandLine(c.command, c.grant.shown ?? c.args);
  const http = c.grant.kind === "http";
  const question = [
    c.grant.ownerLend ? `**${c.grant.ownerLend}**` : "",
    `${c.grant.egressFallback !== undefined ? "沙箱进程要发出受保护的请求" : http ? "Agent 操作的网页要发出受保护的请求" : "Agent 要执行受保护的命令"}：\n\n\`\`\`\n${fence(c.grant.operation ? line : truncate(line, 2000))}\n\`\`\``,
    http ? (c.cwd ? `页面：${c.cwd}` : "") : `目录：${c.cwd || "（未知）"}`,
    c.grant.fieldSummary ? `规则检查的字段：${c.grant.fieldSummary}` : "",
    c.grant.argsHash && !c.grant.shown ? `参数摘要：${c.grant.argsHash.slice(0,16)}` : "",
    c.grant.operation ? markupText(operationFactText(c.grant.operation)) : "",
    c.grant.judgeReason ? `插件判定：${c.grant.judgeReason}` : "",
    c.grant.preApproved ? `已有人批准：${c.grant.preApproved}` : "",
    c.reason ? `原因（Agent 填写）：${c.reason}` : "",
    c.rule.note ? `规则说明：${c.rule.note}` : "",
    `审批人：${c.approver.name}（${c.approver.why}）`,
  ].filter(Boolean).join("\n\n");
  // The web shows it to the approver (the owner for someone without an omem account); Feishu gets the card below.
  const ask = await createAsk(app, { runId: c.runId, conversationId: null, userId: c.approver.userId, kind: "approval", question, options: commandChoices(context).map(({ label }) => ({ label })), tool: c.grant.kind, args: { command: c.command, args: c.grant.shown ?? c.args, cwd: c.cwd }, context, allowText: true }, beforeSave);
  const sending = (commandApprovals()?.send(app, ask.id, context, c.runId) ?? Promise.resolve()).catch(async (e: Error) => dbAfter(async () => {
    console.warn(`[omem] 命令审批卡片没发出去：${e.message}`);
    // Without its card the approver would not hear of it: a notification leading to the web instead.
    const { notify } = await import("../../asks/notify.ts");
    try { await notify(app, { askId: ask.id, userId: ask.userId, title: "有操作等你批准", body: askNotice(ask), link: `#/ui/${ask.id}` }); } catch { /* The web still lists it. */ }
  }));
  if (c.grant.egressFallback === undefined && !c.grant.browser) await sending;
  // Past its time nobody can approve it any more.
  setTimeout(() => void dbAfter(() => expireCommandAsks(app)).catch(() => {}), c.rule.expireHours * 3600_000 + 1000).unref();
  return ask;
}

/** The card once the ask is settled (answered on the web, on the card, or expired). */
async function closeCard(app: App, ask: Ask, c: GateContext) {
  await commandApprovals()?.close(app, ask, c);
}

/** A button on the approval card (the channel's card actions). Returns what the card shows now; the channel draws it. */
export async function decideCommandCard(app: App, payload: { askId?: string }, approve: boolean, by: string, choice?: number | string): Promise<CommandCardState> {
  const id = String(payload.askId ?? "");
  await expireCommandAsks(app);
  let ask = await getAsk(app, id);
  const c = await contextOf(app, id);
  if (ask.status === "pending") {
    const { answerAsk } = await import("../../asks/asks.ts");
    const index = typeof choice === "string" ? commandChoices(c).findIndex(o => o.action === choice)
      : choice === 2 && ask.options[1]?.label === "以后不再审批" ? 1 : choice;
    ask = await answerAsk(app, id, { approved: approve, by, choice: ask.options.length ? index : undefined, viaCommandCard: true });
  }
  return { context: c.pre ? await contextOf(app, id) : c, runId: ask.runId, state: await settled(app, ask) };
}

/** Pending approvals past their time: closed, the card says so, and whoever asked hears of it. */
export async function expireCommandAsks(app: App) {
  const due = await all<{ id: string }>(app.db, "select id from asks where status = 'pending' and json_extract(context, '$.handler') = 'command-gate' and json_extract(context, '$.expiresAt') < ?", now());
  for (const r of due) {
    await cancelAsk(app, r.id);
    const ask = await getAsk(app, r.id);
    const c = safeJson((await one<{ context: string }>(app.db, "select context from asks where id = ?", r.id))?.context) as GateContext;
    await record(app, ask.runId, "omem", "command.expire", { command: c.command, args: c.shown ?? c.args, cwd: c.cwd, approver: c.approverName, result: "审批过期，没有放行", rule: c.rule, askId: r.id });
    await closeCard(app, ask, c).catch(() => {});
    if (c.pre?.guestSpec || c.pre?.guestTurn) signalDecision(ask);
    else if (!c.browser) await tellRun(app, ask, c, `命令 ${c.pre ? preCommands(c).map((p) => `\`${truncate(commandLine(p.command, p.shown), 300)}\``).join("、") : `\`${truncate(commandLine(c.command, c.args), 300)}\``} 的审批过期了（${c.approverName === "本人" ? await nameForOthers(app, OWNER) : c.approverName} 没有批准）。没有执行；还需要的话再提一次。`);
  }
  return due.length;
}

/** "这一轮的同类查询都通过" also answers the cards of the same kind this run already has open. */
async function settleGroup(app: App, ask: Ask, c: GateContext) {
  const { answerAsk } = await import("../../asks/asks.ts");
  const open = await all<{ id: string }>(app.db, `select id from asks where status='pending' and run_id=? and user_id=? and json_extract(context,'$.handler')='command-gate'
    and json_extract(context,'$.groupChoice')=1 and json_extract(context,'$.runKey')=? and json_extract(context,'$.chain')=?`, ask.runId!, ask.userId, c.runKey!, c.chain);
  for (const { id } of open) {
    await run(app.db, "update asks set context=json_set(context,'$.withAsk',?) where id=? and status='pending'", ask.id, id);
    await answerAsk(app, id, { approved: true, by: ask.answeredBy!, choice: 0 }).catch(() => { /* Expired or answered meanwhile. */ });
  }
}

registerAskHandler("command-gate", async (app, ask, context) => {
  const c = context as unknown as GateContext;
  const by = (await settled(app, ask)).by ?? ask.answeredBy ?? "";
  if (c.browser) {
    if (ask.approved && ask.choice === 1) {
      const rules = [...currentRules(app)];
      const at = c.ruleId ? rules.findIndex(r => r.id === c.ruleId) : -1;
      rules.splice(at < 0 ? rules.length : at, 0, c.browser.allowRule);
      await saveOperationRules(app, rules);
    }
    await audit(app, ask.answeredBy ?? OWNER, "browser.answer", c.command, { browserId: c.browser.browserId, runId: ask.runId,
      method: c.browser.method, host: c.browser.host, path: c.browser.path, askId: ask.id, approved: ask.approved, reason: "approval" });
    await closeCard(app, await getAsk(app, ask.id), c).catch(() => {});
    return;
  }
  if (c.pre) return preAnswered(app, ask, c, by);
  if (ask.approved && c.ruleId) {
    const remember = !!(c.judge && c.remember && ask.choice === c.rememberChoice);
    // This call goes through once; later ones pass because the plugin's own list now has them.
    const picked = commandChoices(c)[ask.choice ?? 0]?.action;
    const scope = remember || c.ownerLend ? "once" : picked === "always" ? "always" : picked === "run" ? "run" : "once";
    if (remember) await rememberJudged(app, c, ask.answeredBy ?? "", ask.runId).catch(e => record(app, ask.runId, ask.answeredBy ?? "", "command.remember", { command: c.command, args: c.shown ?? c.args, cwd: c.cwd, approver: by, result: `没记住“以后不再审批”：${(e as Error).message}`, rule: c.rule, askId: ask.id }));
    if (scope === "always" && !c.egressFallback) {
      const rules = currentRules(app);
      if (rules.some(r => r.id === c.ruleId && r.revision === c.revision))
        await saveOperationRules(app, rules.map(r => r.id === c.ruleId ? { ...r, action: "allow" } : r));
    }
    const reuse = !c.ownerLend && ask.answeredBy === OWNER && ask.choice === null ? c.reuse : "once";
    const hours = c.ownerLend ? Math.min(c.expireHours, 0.5) : c.expireHours;
    await run(app.db, "update asks set context=json_set(context,'$.scope',?,'$.grantUntil',?,'$.reuse',?) where id=?", scope,new Date(Date.now() + hours * 3600_000).toISOString(),reuse,ask.id);
    await audit(app, ask.answeredBy!, "operation.approve", c.command, {kind:c.kind, ruleId:c.ruleId, revision:c.revision, member:c.member, runId:ask.runId, approver:ask.answeredBy, approverWhy:c.approverWhy, scope, result:"批准",argsHash:c.argsHash});
  }
  await record(app, ask.runId, ask.answeredBy ?? "", ask.approved ? "command.approve" : "command.reject", { command: c.command, args: c.shown ?? c.args, cwd: c.cwd, approver: by, result: ask.approved ? `${by} 批准` : `${by} 拒绝${ask.answer ? `：${truncate(ask.answer, 200)}` : ""}`, rule: c.rule, askId: ask.id });
  const fresh = await getAsk(app, ask.id);
  await closeCard(app, fresh, c).catch(() => {});
  if (ask.approved && c.groupChoice && (await contextOf(app, ask.id)).scope === "run") await settleGroup(app, ask, c);
  if (signalDecision(fresh)) return;
  // Answered together with another card of its kind: that one tells the run.
  if (c.withAsk) return;
  if (c.egressFallback !== undefined) return;
  const line = `\`${truncate(commandLine(c.command, c.shown ?? c.args), 300)}\``;
  await tellRun(
    app,
    fresh,
    c,
    ask.approved
      ? `${by} 已批准命令 ${line}（目录 ${c.cwd || "未知"}）。请在同一目录原样重新执行这条命令${ask.choice == null && ask.answeredBy === OWNER && c.reuse === "window" ? `；${c.expireHours} 小时内同样的命令不用再批` : ""}。`
      : `${by} 拒绝了命令 ${line}${ask.answer ? `，理由：${ask.answer}` : ""}。没有执行；不要换方式绕过，按理由调整做法，或把情况告诉提问的人。`,
  );
}, async (app, ask, context, by, answer, viaCommandCard) => {
  const c = context as GateContext;
  if (c.ownerLend && by !== ask.userId) throw new HttpError(403, "只有登录持有人能批准借出");
  if (c.callerOnly && by !== ask.userId) throw new HttpError(403, "只有这次运行的调用者能批准");
  if (c.expiresAt <= now()) throw new Error("审批卡片已过期");
  if (c.pre) {
    if (!c.pre.approvers.some((p) => p.userId === by)) throw new HttpError(403, `只有卡片上列出的审批人（${c.approverName}）能批准或拒绝`);
    if (c.pre.guestSpec && by !== ask.userId && !viaCommandCard) throw new HttpError(403, "成员只能在群里的命令审批卡片上批准或拒绝");
    if ((answer.choice ?? 0) > 0 && !(c.pre.followUp && !c.pre.guestSpec && answer.choice === 1)) throw new HttpError(400, "这张卡片只能批准这一次");
    if (by !== OWNER && !activeUser(await findUser(app, by))) throw new HttpError(403, "审批人已不是有效的成员");
    return;
  }
  if (c.browser) {
    if ((answer.choice ?? 0) > 0 && (answer.choice !== 1 || by !== OWNER || !c.ownerChoices ||
        digest(currentRules(app).map(r => [r.id, r.revision])) !== c.browser.rulesVersion)) throw new HttpError(403, "规则已变化或没有记住授权的权限");
    return;
  }
  if (effectChoice(c, answer.choice)) {
    if (by !== OWNER || ask.userId !== OWNER) throw new HttpError(403, "只有本人能认定操作性质");
    return;
  }
  if (c.effectChoices === "guest" && answer.choice === 2) {
    if (by !== OWNER || !c.runChoice || !await one(app.db, "select 1 from runs where id=? and status='running'", ask.runId))
      throw new HttpError(403, "只有本人能批准本轮的同类操作，且运行必须有效");
    return;
  }
  if (c.judge && c.remember && answer.choice === c.rememberChoice) {
    if (by !== ask.userId && by !== OWNER) throw new HttpError(403, "只有审批人能设成以后不再审批");
    return;
  }
  if (c.judge && answer.choice === 1 && c.keyed) {
    if (by !== ask.userId || !await one(app.db, "select 1 from runs where id=? and status='running'", ask.runId))
      throw new Error("只有审批人能在有效运行中批准同一对象");
    return;
  }
  if (c.groupChoice && answer.choice === 1) {
    // The run may have stopped waiting: the one woken to retry uses this approval.
    if (by !== ask.userId) throw new HttpError(403, "只有审批人能让这一轮的同类查询都通过");
    return;
  }
  if (c.lendChoice && answer.choice === 1) {
    if (by !== ask.userId) throw new HttpError(403, "只有借出资料的主人能让这次运行一律放行");
    if (!await one(app.db, "select 1 from runs where id=? and status='running'", ask.runId)) throw new Error("运行已结束");
    return;
  }
  if ((answer.choice ?? 0) > 0) {
    const runOnly = !c.ownerChoices && !!c.runChoice && answer.choice === 1;
    if (by !== OWNER || !(c.ownerChoices || runOnly)) throw new Error("只有本人能扩大授权范围");
    if (!runOnly && !c.egressFallback && !currentRules(app).some(r => r.enabled && r.id === c.ruleId && r.revision === c.revision && r.action === "approve")) throw new Error("规则已变化");
    if (commandChoices(c)[answer.choice!]?.action === "run" && !await one(app.db, "select 1 from runs where id=? and status='running'", ask.runId)) throw new Error("运行已结束");
  }
}, undefined, async (app, ask, context) => {
  const c = context as GateContext;
  const effect = ask.approved && effectChoice(c, ask.choice);
  if (effect && c.operation) return answerOperationFact(app, c.operation, effect, ask.answeredBy!, ask.id, ask.runId);
});
