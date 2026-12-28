import { seqFlatMap } from "../../../core/seq.ts";
import { dbBegun, dbTurn } from "../../../core/db.ts";
import { audit } from "../../identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser, nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { commandGate, commandLine, type Decision } from "../commands/command-gate.ts";
import { actingAs } from "../../identity/run-subjects.ts";
import { confirmCredential, confirmOwnerWrite } from "./credential-confirm.ts";
import { commandStreamTail } from "./command-error.ts";
import { authorizeDynamicRead } from "./dynamic-loan.ts";
import { dynamicReadPermission, holderCanRead, recheckDenied, recentApplicationUrl, applicationUrl, checkAccess, knownAccess, lendingHolders, recordAccess } from "./credential-access.ts";
import { baseName, executedCommands } from "../commands/command-record.ts";
import { commandRateLimited, learnOwnerFallback, normalizeOutput, outputApplyUrl } from "../../../loops/improve/command-learning.ts";
import { uncertainArgs } from "./credential-args.ts";
import { applyHostAllowed, borrowedAiLogin, clearDeniedWrite, callResource, readResource, commandResource, commandWords, credentialCommand, credentialOutcome, deniedWrite, reportable, sameDynamicRead, writeLoanKey, troubleLogin, type CommandTrouble } from "./credential-outcome.ts";
import { routeCredentialCall, type CredentialCallFacts } from "./credential-route.ts";
export { commandLoginNote } from "./login-note.ts";
import { availableLogin, canStartLogin, checkCredential, expireCommandCredential, credentialHold, credentialRefreshPending, inviteCredential, ownerLends, ownerLoginServes, sharesWith, startCredentialLogin, usableCredential } from "./credentials.ts";
import { credentialReadOnly, describeCall, noteOperationFactHit, type DescribedOperation } from "../commands/operation-facts.ts";
import { shownArgv } from "../commands/command-args.ts";
import { waitForCredential } from "./credential-wait.ts";
import { digest } from "../commands/operation-policy.ts";
import { readsOnOwnerGit } from "../git/owner-git.ts";
import { addRunEvent, getRun } from "../run/runs.ts";
import { sandboxFailure } from "../run/run-trouble.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import type { ToolContext } from "../../tools/context.ts";
import { beneficiaryFor } from "../../identity/run-subjects.ts";
import { type Execution, type Entry, type Caller as RunCaller } from "./process.ts";
import { holderAllows, OWNER_COMMAND_SETUP_FAILED, readLoanOutcome, runWith, type Caller } from "./run-with-login.ts";

export { collect, evaluationExecution } from "./process.ts";
export { UNKNOWN_FALLBACK_LIMIT } from "./unknown-retries.ts";
import { UNKNOWN_FALLBACK_LIMIT, currentFailure, retries, retryKey, retrySlot, withoutNotices, type UnknownFailure } from "./unknown-retries.ts";

/** A member can use the owner's read-only fallback only in their own active agent run. */
export function ownerFallback(app: App, ctx: ToolContext, said = false) {
  const requester = beneficiaryFor(ctx);
  return (said || app.config.credentials.ownerFallback && app.config.credentials.lending === "auto") && requester !== OWNER &&
    ctx.actor === "agent" && !!ctx.runId && !actingAs(ctx.runId) && !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest" &&
    (ctx.commandHomeUser === requester || ctx.commandHomeUser === OWNER);
}

// An explicit instruction from the owner applies only to this run.
export const ownerSaid = async (app: App, runId: string, requester: string) => requester !== OWNER && !!(await getRun(app, runId)).output.ownerLogin;

const SHARED_READ = "按本人已开放的只读兜底尝试查询，读取权限由目标服务判断";
const REASON_TEXT = { none: "没有可用的", unauthenticated: "没登录", expired: "登录过期了", denied: "没有这个资源的权限" } as const;

async function fallbackHolder(ctx: Caller, entry: Entry, live: () => boolean | Promise<boolean>, said = false) {
  const { app, userId: requester, runId } = ctx, { method } = entry, holder = OWNER;
  return await live() && !method.signal.aborted && activeUser(await findUser(app, requester)) && ownerFallback(app, ctx, said && await ownerSaid(app, runId, requester)) &&
    (said || sharesWith(await credentialHold(app, holder, method.kind), requester)) &&
    app.config.agents.accountIsolation !== "require" && app.config.security.egress.mode !== "all-sandboxed" ? holder : undefined;
}
async function ownerEligible(ctx: Caller, entry: Entry, live: () => boolean | Promise<boolean>, said = false) {
  const holder = await fallbackHolder(ctx, entry, live, said);
  return !!holder && await availableLogin(ctx.app, holder, entry.method.kind);
}

// Refresh only after the command gate. verifiedFallback still needs proof for the exact command.
async function refreshLegacy(ctx: Caller, entry: Entry, args: string[], resource: string, live: () => boolean | Promise<boolean>, signal: AbortSignal) {
  const { app, runId, userId } = ctx, { method, command } = entry;
  if (!method.precheck || ctx.operation || !command.readOnlyCall) return;
  const holder = await fallbackHolder(ctx, entry, live);
  if (!holder || (await knownAccess(app, method.kind, resource, holder))?.allowed !== 0) return;
  const allowed = async () => !signal.aborted && await ownerEligible(ctx, entry, live) && await holderAllows(ctx, entry, args, holder);
  await recheckDenied(app, userId, runId, method, resource, holder, Number((await getRun(app, runId)).output.accessRecheckAt) || 0, allowed);
}
/** Both execution paths use this check; a plugin's explicit failed/ok is never an unknown failure. */
async function retryUnrecognized(ctx: Caller, entry: Entry, args: string[], own: UnknownFailure, live: () => boolean | Promise<boolean>, refresh?: (resource: string) => Promise<void>) {
  if (!own.executionId || own.execution.code === 0 || actingAs(ctx.runId) || ctx.role === "guest" || (await getRun(ctx.app, ctx.runId)).kind === "guest" ||
      (await findUser(ctx.app, ctx.userId))?.kind !== "person" || !await ownerEligible(ctx, entry, live)) return false;
  const stderr = withoutNotices(commandStreamTail(own.execution.stderr).slice(-8000));
  const text = stderr + "\n" + own.output.slice(-8000);
  if (commandRateLimited(text)) return false;
  if (/unknown\s+(?:option|command|flag)|usage\s*:|missing\s+required|required\s+option|invalid\s+argument|未知命令|未知选项|缺少参数/i.test(text)) return false;
  const resource = commandResource(entry.command, args);
  // Read-only by the static declaration can still be a call the plugin says must not run on someone else's login.
  const checked = await readOnlyCall(ctx, entry, args, ctx.commandCwd ?? "");
  if (checked.operation?.dynamic || !checked.read || checked.operation?.lendable === false) return false;
  const legacy = !checked.declared && !checked.operation && entry.command.readOnlyCall ? resource : undefined;
  const slot = await retrySlot(ctx.app, ctx.runId, ctx.userId, entry, args, own, legacy);
  if (!slot || slot.rechecking) return slot;
  if (legacy) await refresh?.(legacy);
  return !resource || (await knownAccess(ctx.app, entry.method.kind, resource, OWNER))?.allowed !== 0 ? slot : false;
}

/** The wrapper has already run the member's command. Keep its streams for the gate's one retry. */
export async function prepareUnknownRetry(ctx: ToolContext & { runId: string }, entry: Entry, args: string[], own: UnknownFailure) {
  const userId = beneficiaryFor(ctx), original = currentFailure(ctx.runId, userId, entry, args, own);
  if (!original || !await retryUnrecognized({ ...ctx, userId, commandCwd: original.cwd }, entry, args, own, () => true)) return false;
  const state = await retries(ctx.app, ctx.runId), key = retryKey(entry, args);
  // Only a few reports can wait for the wrapper to reenter the gate; keep no unbounded output cache.
  if (!currentFailure(ctx.runId, userId, entry, args, own) || state.pending.size >= UNKNOWN_FALLBACK_LIMIT && !state.pending.has(key)) return false;
  state.pending.set(key, own);
  return true;
}

const UNVERIFIED = "未核实兜底账号对本次查询的读取权限，保留原始报错。";
async function verifiedFallback(ctx: Caller, { method, command }: Entry, args: string[], holder: string, resource: string, eligible: () => Promise<boolean>, refused?: () => Promise<void>) {
  if (!await eligible()) return false;
  const permission = await checkAccess(ctx.app, ctx.userId, ctx.runId, method, holder, holder, resource, { name: command.name, args: [...args] });
  if (permission?.allowed === false || permission?.allowed === null) await refused?.();
  return permission?.allowed === true && permission.verifiedRead === true && await eligible();
}

async function unknownOwnerRun(ctx: Caller, entry: Entry, args: string[], display: string, own: UnknownFailure, live: () => boolean | Promise<boolean>, runSignal: AbortSignal) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry;
  const holder = await fallbackHolder(ctx, entry, live), resource = commandResource(command, args);
  const original = currentFailure(runId, requester, entry, args, own);
  if (!holder || !original || original.cwd !== (ctx.commandCwd ?? "")) return { execution: own.execution, original: true };
  const current = () => !runSignal.aborted && currentFailure(runId, requester, entry, args, own) === original;
  const active = async () => await live() && current();
  const eligible = async () => !runSignal.aborted && await ownerEligible(ctx, entry, live) && (!resource || (await knownAccess(app, method.kind, resource, holder))?.allowed !== 0) && current();
  const slot = await retryUnrecognized(ctx, entry, args, own, active);
  if (!slot || !slot.reserve()) return { execution: own.execution, original: true };
  if (slot.rechecking && resource) await refreshLegacy(ctx, entry, args, resource, active, runSignal);
  // An unknown exit must not bypass the resource check a recognized refusal would need.
  const refused = async () => {
    if (await ownerEligible(ctx, entry, live) && await holderAllows(ctx, entry, args, holder) && !runSignal.aborted) slot.refused();
  };
  if (resource && method.precheck && !await verifiedFallback(ctx, entry, args, holder, resource, eligible, refused))
    return { execution: own.execution, original: true, notice: UNVERIFIED };
  const denied = original.reason === "denied";
  const why = denied ? "没有这个资源的权限" : "这条失败了，原因没认出来";
  const text = `${await userName(app, requester)}自己的登录${why}，这次用${await nameForOthers(app, holder)}的${method.name}运行 ${display}。`;
  // The member's own failure stays on the run event (not the audit): a failure nobody recognized can be read later.
  const failed = withoutNotices(Buffer.from(own.execution.stderr, "base64").toString() + "\n" + own.output).trim().slice(-600);
  const ran = await runWith(ctx, entry, args, holder, eligible, runSignal,
    { reason: denied ? "发起人的只读命令无权访问，用本人的共享登录原样重跑" : "发起人的只读命令失败，原因未识别，用本人的登录原样重跑",
      text, audited: "credentials.command", ...(!denied && { failed }) });
  if (!ran || ran === "unavailable" || !ran.aborted && !await eligible()) return { execution: own.execution, original: true };
  const outcome = await readLoanOutcome(ctx, entry, args, holder, ran, denied ? "fallback" : "unknown", original.executionId);
  if (ran.aborted) return { execution: own.execution, original: true };
  if (outcome.reason) {
    return { execution: own.execution, original: true,
      ...(normalizeOutput(withoutNotices(ran.output)) !== normalizeOutput(withoutNotices(own.output)) && { notice: `${await nameForOthers(app, holder)}的登录也没查到。` }) };
  }
  // The successful owner result is already available before checks or login reminders run. A sandbox that
  // could not start or run his command says nothing about his login: no example, no access record, no relogin.
  const boxed = sandboxFailure(Buffer.from(own.execution.stderr, "base64").toString() + "\n" + own.output);
  if (!denied && method.check && !boxed) {
    let checked: "missing" | "expired" | "logged-in" | undefined;
    try { await checkCredential(app, requester, method.kind, { remind: false, timeoutMs: 3000, onChecked: state => { checked = state; } }); }
    catch { checked = undefined; } // An unavailable check must not hide the owner's successful result.
    // The owner's successful attempt is now in the history. Only the requester's latest
    // result can still establish what failed on their own login while the check was pending.
    const stillFailed = () => !original.reported && executedCommands(runId, command.name, args).find(c => c.holder === requester) === original;
    if (checked && !method.signal.aborted && await live() && !runSignal.aborted && stillFailed()) {
      const kind = checked === "missing" ? "unauthenticated" : checked === "expired" ? "expired" : "denied";
      const link = outputApplyUrl(own.output);
      const applyUrl = link && applyHostAllowed(command, link) ? link : null;
      const stderr = withoutNotices(Buffer.from(own.execution.stderr, "base64").toString());
      const learned = await learnOwnerFallback(app, { plugin: method.kind, program: baseName(command.name), words: commandWords(args).join(" "), kind, argsHash: digest(args), holder: requester,
        runId, output: own.output, stderr, why: "", applyUrl });
      // A working login and a successful retry alone cannot prove why the first command failed.
      if (kind === "denied" && learned && resource && stillFailed()) await recordAccess(app, method.kind, resource, requester, false, runId, applyUrl ?? undefined);
      if (kind !== "denied" && stillFailed()) await expireCommandCredential(app, requester, method, false);
    }
  }
  return { execution: ran.execution, notice: text };
}

/**
 * `prior`: his own login already ran this command and the agent read why it failed (report_command_trouble):
 * go on from there without running it on his login again.
 */
async function fallbackExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean | Promise<boolean>, runSignal: AbortSignal, executor: boolean,
  prior?: CommandTrouble) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, { kind } = method;
  const said = await ownerSaid(app, runId, requester);
  // In a run that borrows the owner's HOME the command would otherwise just run with the owner's login.
  // A sandboxed run cannot: its wrapper only runs credential commands through the executor, which
  // keeps the run's own identity, so the owner's login answers here as in an isolated run.
  const ownHome = ctx.commandHomeUser === requester, isolated = ownHome || executor;
  const eligible = async () => await live() && !method.signal.aborted && activeUser(await findUser(app, requester)) && ownerFallback(app, ctx, said && await ownerSaid(app, runId, requester));
  const refresh = (resource: string) => refreshLegacy(ctx, entry, args, resource, eligible, runSignal);
  const name = await userName(app, requester);
  let last: Execution | undefined, reason: keyof typeof REASON_TEXT = prior?.reason ?? "none", applyUrl: string | null = prior?.applyUrl ?? null;
  // The login his command lacked: the command's own, or another credential of the plugin its outcome named.
  let login = prior ? troubleLogin(method, prior) : method;
  if (!said && !prior && await usableCredential(app, requester, kind)) {
    const own = await runWith(ctx, entry, args, requester, eligible, runSignal,
      { reason: "发起人自己的登录", text: `使用${name}自己的${method.name}运行 ${display}。` });
    if (own && own !== "unavailable") {
      last = own.execution;
      if (own.aborted || !await eligible()) return { execution: last };
      const result = await credentialOutcome(app, requester, runId, { command: command.name, args, cwd: ctx.commandCwd, ...last, output: own.output }, false);
      if (!result.reason || result.reason === "failed") {
        const failure = { execution: last, output: own.output, executionId: result.executionId };
        if (await retryUnrecognized(ctx, entry, args, failure, eligible, refresh)) {
          const retry = await unknownOwnerRun(ctx, entry, args, display, failure, eligible, runSignal);
          if ("original" in retry && retry.original && ctx.tools?.has("report_command_trouble") && result.notice)
            return { ...retry, notice: [retry.notice, result.notice].filter(Boolean).join(" ") };
          return retry;
        }
        return { execution: last, notice: result.notice };
      }
      reason = result.reason;
      applyUrl = result.applyUrl ?? null;
      login = result.login ?? method;
    } else {
      // A command that could not start says nothing about his usable login: no new login, and nobody else's.
      const message = `发起人的${method.name}登录有效，但这条命令无法启动，请检查命令安装或沙箱环境。`;
      if (!runSignal.aborted && await live()) await addRunEvent(app, runId, "status", { stage: "credential-command-setup", text: message });
      return { decision: "deny" as const, message };
    }
  }
  const resource = await lendResource(ctx, entry, args);
  if (resource && reason === "denied" && !said)
    return lendExecution(ctx, entry, args, resource, display, live, runSignal, { denied: true, last, applyUrl });
  // A shared owner fallback cannot select other holders. Keep a known denial in
  // force even if the plugin only has the legacy read-only hook or no precheck.
  const target = !said && !ctx.operation?.dynamic ? commandResource(command, args) : undefined;
  const fallbackResource = reason === "denied" ? target : undefined;
  if (fallbackResource) await refresh(fallbackResource);
  const scope = ctx.operation?.dynamic ? ctx.operation.resource : resource ?? target;
  const owner = await fallbackHolder(ctx, entry, eligible, said);
  let shared = false;
  const ownerReady = async () => !!owner && await ownerEligible(ctx, entry, eligible, said && !shared);
  if (ctx.operation?.dynamic && owner && await ownerReady()) {
    const proof = await authorizeDynamicRead(app, entry, ctx.operation, { requester, runId, holder: owner, args },
      { signal: AbortSignal.any([runSignal, method.signal]), eligible: ownerReady, askUnknown: true,
        sharedFallback: async () => await fallbackHolder(ctx, entry, live) === owner });
    if (!proof.allowed) return last ? { execution: last, notice: proof.message } : { decision: "deny" as const, message: proof.message };
    shared = !!proof.shared;
    if (proof.once) ctx = { ...ctx, exactHolderApproval: owner };
  }
  const ready = async () => await ownerReady() && (!ctx.operation?.dynamic && said || !scope || (await knownAccess(app, kind, scope, OWNER, ctx.operation?.dynamic))?.allowed !== 0);
  const usable = await ready();
  if (said) {
    if (!usable || !await eligible()) return { execution: last, notice: `${await nameForOthers(app, OWNER)}说了这一轮用他的${method.name}，但他的登录在这里用不了。` };
    const text = `${await nameForOthers(app, OWNER)}在会话里说了这一轮用他的${method.name}；这次用他的登录运行 ${display}。`;
    return ownerRun(ctx, entry, args, display, ready, runSignal, isolated || !!ctx.operation?.dynamic, last, reason, "本人在会话里说这一轮用他的登录", text);
  }
  const refreshing = reason !== "denied" && credentialRefreshPending(requester, login, await credentialHold(app, requester, login.kind));
  // Asked only when the owner's login cannot answer: nobody has to log in for a result he already has.
  const invite = async () => {
    if (refreshing) return "omem 正在自动续签";
    await inviteCredential(app, requester, login, reason, { command: display, applyUrl });
    return reason === "denied" ? (applyUrl ? "已把申请链接发给他" : "") : `已提醒他授权${login.name}`;
  };
  const lacks = `${name}${REASON_TEXT[reason]}${login.name}${reason === "none" ? "登录" : ""}`;
  if (!usable || !await eligible()) {
    const asked = await invite();
    const loan = resource && await eligible() ? await lendExecution(ctx, entry, args, resource, display, live, runSignal,
      { denied: false, skip: OWNER, last, applyUrl }) : undefined;
    return loan && (loan.execution || loan.decision || loan.notice) ? loan
      : { execution: last, notice: `${lacks}${asked ? "，" + asked : ""}。` };
  }
  if (fallbackResource && method.precheck && (!owner || runSignal.aborted || !await verifiedFallback(ctx, entry, args, owner, fallbackResource, ready)))
    return { execution: last, notice: UNVERIFIED };
  const text = `${lacks}；这次用${await nameForOthers(app, OWNER)}的${method.name}运行 ${display}。`;
  return ownerRun(ctx, entry, args, display, ready, runSignal, isolated || !!resource || !!fallbackResource || !!ctx.operation?.dynamic, last, reason, shared ? SHARED_READ : "发起人的登录查不到，用本人的登录兜底", text,
    { invite, applyUrl, ...(resource && { loan: { resource, live, eligible } }) });
}
/** A member's read-only command on the owner's login: in the owner's environment the run has, or through omem.
 * `next`: what follows when that login does not answer: ask the member for his own, then try another holder. */
async function ownerRun(ctx: Caller, entry: Entry, args: string[], display: string, eligible: () => boolean | Promise<boolean>, runSignal: AbortSignal,
  isolated: boolean, last: Execution | undefined, reason: keyof typeof REASON_TEXT, why: string, text: string,
  next?: { invite: () => string | Promise<string>; applyUrl: string | null; loan?: { resource: string; live: () => boolean | Promise<boolean>; eligible: () => boolean | Promise<boolean> } }) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, { kind } = method, name = await userName(app, requester);
  if (!isolated && !command.ownerCommandEnv) {
    // The command runs right after this answer, in the owner's environment this run already has.
    if (!await eligible() || runSignal.aborted)
      return { decision: "deny" as const, message: "出借设置或运行状态已变化，未使用其他登录。" };
    await noteOperationFactHit(app, runId, ctx.operation ?? null);
    const detail = { runId, holder: OWNER, command: command.name, argsHash: digest(args), resource: callResource(command, args, ctx.operation) ?? null, reason: why };
    await audit(app, requester, "credentials.command", kind, detail);
    await addRunEvent(app, runId, "status", { ...detail, text });
    return { notice: text, ownerHome: true };
  }
  const ran = await runWith(ctx, entry, args, OWNER, eligible, runSignal, { reason: why, text, audited: "credentials.command" });
  const asked = async () => { const said = await next?.invite(); return said ? `（${said}）` : ""; };
  if (!ran || ran === "unavailable") return { execution: last, notice: `无法在${await nameForOthers(app, OWNER)}的环境中执行此命令${await asked()}` };
  const outcome = await readLoanOutcome(ctx, entry, args, OWNER, ran, "fallback");
  if (ran.aborted) return { execution: ran.execution, notice: text };
  if (outcome.reason !== "denied" && outcome.reason !== "unauthenticated" && outcome.reason !== "expired")
    return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" ") };
  // His own login is needed now, whoever else may lend theirs. An application link goes out once: below, when the owner was refused too.
  let told = reason === "denied" ? "" : await asked();
  let url = outcome.applyUrl ?? next?.applyUrl ?? null;
  const other = next?.loan;
  if (other && await other.eligible()) {
    const loan = await lendExecution(ctx, entry, args, other.resource, display, other.live, runSignal,
      { denied: reason === "denied", skip: OWNER, limit: 1, applyUrl: url });
    if (loan.execution) return loan;
    url ??= await recentApplicationUrl(app, kind, other.resource) ?? null;
  }
  if (outcome.reason !== "denied") {
    told ||= await asked();
    return { execution: ran.execution, notice: `${text}${await nameForOthers(app, OWNER)}的登录也不可用${told}。` };
  }
  if (url) await inviteCredential(app, requester, method, "denied", { command: display, applyUrl: url, ownerDenied: true, loggedIn: reason === "denied" });
  return { execution: ran.execution, notice: `${text}${await nameForOthers(app, OWNER)}的${method.name}也没有这个资源的权限` +
    (url ? `；已把申请链接发给${name}，他用自己的${method.name}登录后去申请` : "，资源服务没有给申请链接") + "。把没查到的和要申请什么告诉对方。" };
}

/**
 * The line a command gate card to the owner adds when that call, run again, would ask him to lend his login
 * (a member's write his own login was refused for): the gate passes along that one approval when it is consumed.
 */
export async function ownerLendLine(app: App, ctx: ToolContext, command: string, args: string[], operation?: DescribedOperation | null): Promise<string | null> {
  const requester = beneficiaryFor(ctx);
  const entry = requester === OWNER ? null : credentialCommand(command, args);
  if (!entry || operation?.lendable === false || operation?.effect === "read") return null;
  const { kind, name } = entry.method;
  if (!deniedWrite(requester, kind, command, args) || !ownerFallback(app, ctx) || !await ownerLoginServes(app, kind)) return null;
  return `${await userName(app, requester)}自己的${name}没有权限执行它：批准就用你的${name}执行这一次（记进审计），下次再要还会问你。`;
}

async function ownerWriteExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean | Promise<boolean>, runSignal: AbortSignal, executor: boolean, approved?: Decision["ownerWrite"]) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, { kind } = method;
  const name = await userName(app, requester), owner = await nameForOthers(app, OWNER);
  const isolated = ctx.commandHomeUser === requester || executor || !!ctx.operation?.dynamic;
  const eligible = async () => await live() && !method.signal.aborted && activeUser(await findUser(app, requester)) && ownerFallback(app, ctx) &&
    (!approved || Date.parse(approved.until) > Date.now());
  if (!await ownerLoginServes(app, kind))
    return { decision: "deny" as const, message: `${name}没有权限执行这条写操作，${owner}的${method.name}在这里也用不了；请${name}自己申请权限` };
  // Already lent on the command gate's card for this very call: no second card.
  const yes = !!approved || await confirmOwnerWrite(app, runId, requester, method.name,
    commandLine(command.name, shownArgv(args)), AbortSignal.any([runSignal, method.signal]), ctx.operation);
  if (!await eligible()) return { decision: "deny" as const, message: "运行或设置已变化，这条命令没有执行" };
  if (!yes) return { decision: "deny" as const, message: `${owner}没有批准用他的${method.name}执行，这条命令没有执行；请${name}自己申请权限，之后再用他自己的登录执行` };
  clearDeniedWrite(requester, kind, command.name, args);
  const reason = "发起人没有权限，本人批准用他的登录执行这一次写操作";
  const text = `${name}没有权限；${owner}批准，这次用他的${method.name}运行 ${display}。`;
  const detail = { runId, holder: OWNER, command: command.name, argsHash: digest(args), resource: callResource(command, args, ctx.operation) ?? null, reason };
  if (!isolated) {
    // The command runs right after this answer, in the owner's environment this run already has.
    await audit(app, requester, "credentials.owner-write", kind, detail);
    await addRunEvent(app, runId, "status", { ...detail, text });
    return { notice: text, ownerHome: true };
  }
  const ran = await runWith(ctx, entry, args, OWNER, eligible, runSignal, { reason, text, audited: "credentials.owner-write", ownerApproved: true });
  if (!ran || ran === "unavailable") return { decision: "deny" as const, message: `无法在${owner}的环境中执行这条命令` };
  const outcome = ran.aborted ? {} : await credentialOutcome(app, OWNER, runId, { command: command.name, args, cwd: ctx.commandCwd, ...ran.execution, output: ran.output }, false);
  return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" ") };
}

/**
 * Run on the login chosen at the gate. Card approval covers this exact call regardless of sharing.
 * Guest queries using a shared login have no approval and are already audited at the gate.
 */
export async function approvedExecution(ctx: ToolContext, entry: Entry, args: string[], holder: string, live: () => boolean | Promise<boolean>, runSignal: AbortSignal,
  cwd: string, { guestLoan, approvedBy }: { guestLoan?: string; approvedBy?: string }) {
  const { app, runId } = ctx, { method, command } = entry, name = guestLoan ? "出借人" : await nameForOthers(app, holder);
  if (!runId) return { decision: "deny" as const, message: "这条命令不在运行里，没有执行" };
  const requester = beneficiaryFor(ctx);
  const guest = ctx.role === "guest" || ctx.commandHomeUser === null;
  const approval = !guest && !guestLoan && approvedBy === holder ? { approvedBy } : {};
  const operation = command.describe && (holder !== requester || guestLoan || guest)
    ? await describeCall(app, entry, { command: command.name, argv: args, cwd, member: requester, runId, ...approval }, ctx) : null;
  if (operation?.lendable === false && (holder !== requester && !guestLoan || operation.dynamic))
    return { decision: "deny" as const, message: approvedBy ? "插件不允许用批准人的登录" : "插件判定这次调用不能借用别人的登录，没有执行。" };
  if (operation?.dynamic && (guestLoan || operation.effect === "read")) {
    const proof = await dynamicReadPermission(app, entry, operation, { requester, runId, holder, args });
    // guestLoan labels only a shared-login automatic query. With no such
    // label, the gate has consumed an exact grant from this holder; unknown
    // proof is allowed on that single attempt, but positive denial still wins.
    if (proof === "denied" || guestLoan && proof !== "granted" ||
        guest && operation.effect !== "read")
      return { decision: "deny" as const, message: "未能用这份登录核实本次读取权限，这条命令没有执行。" };
  }
  const display = [command.name, ...commandWords(args)].join(" ");
  const eligible = async () => await live() && !method.signal.aborted && (holder === OWNER || activeUser(await findUser(app, holder))) &&
    (!operation?.dynamic || !operation.resource || (await knownAccess(app, method.kind, operation.resource, holder, true))?.allowed !== 0) &&
    (holder === OWNER ? await availableLogin(app, OWNER, method.kind) : await usableCredential(app, holder, method.kind));
  const reason = guestLoan ?? `按 ${name} 在群里的批准，用 ${name} 的登录执行`;
  const ran = await runWith({ ...ctx, userId: requester, runId, commandCwd: cwd, operation }, entry, args, holder, eligible, runSignal,
    guestLoan ? undefined : { reason, text: `${reason} ${display}。`, audited: "credentials.command", ownerApproved: holder === OWNER, holderApproved: true });
  if (ran === "unavailable") return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这条命令没有执行` };
  if (!ran) return { decision: "deny" as const, message: `无法用${name}的${method.name}运行这条命令，没有执行` };
  if (ran.aborted) return { decision: "allow" as const, execution: ran.execution, notice: reason, failure: "命令中断，结果未确认" };
  const result: { reason?: string; applyUrl?: string | null; notice?: string } =
    await credentialOutcome(app, holder, runId, { command: command.name, args, cwd, ...ran.execution, output: ran.output, expectedMethod: method }, false);
  const failed = result.reason && OUTCOME_TEXT[result.reason];
  // The card is public to the chat. Never copy command output, login links or plugin diagnostics to it.
  const failure = !result.reason ? undefined : failed || (ran.execution.code !== 0 ? `退出码 ${ran.execution.code}` : "命令返回了错误");
  return { decision: "allow" as const, execution: ran.execution, failure, notice: reason + (failed ? `；${name}的登录${failed}${result.applyUrl ? "，可前往 " + result.applyUrl : ""}` : "") +
    (result.reason === "failed" && result.notice ? "；" + result.notice : "") };
}

const OUTCOME_TEXT: Record<string, string> = { denied: "没有这个资源的权限", expired: "登录已过期", unauthenticated: "需要重新登录" };

/** A borrowed-AI run (borrowedAiLogin) without an executor whose requester has a usable login: the command runs with it, nothing else. */
async function requesterExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean | Promise<boolean>, runSignal: AbortSignal) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, name = await userName(app, requester);
  const eligible = async () => await live() && !method.signal.aborted && activeUser(await findUser(app, requester)) && borrowedAiLogin(ctx) &&
    await usableCredential(app, requester, method.kind);
  const ran = await runWith(ctx, entry, args, requester, eligible, runSignal, { reason: "这一轮的 AI 借用本人的登录，命令用发起人自己的登录",
    text: `这一轮的 AI 借用${await nameForOthers(app, OWNER)}的登录；${display} 用${name}自己的${method.name}运行。`, audited: "credentials.command" });
  if (ran === "unavailable") return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这条命令没有执行` };
  if (!ran) return { decision: "deny" as const, message: `无法用${name}自己的${method.name}运行这条命令` };
  if (ran.aborted) return { execution: ran.execution };
  const result = await credentialOutcome(app, requester, runId, { command: command.name, args, cwd: ctx.commandCwd, ...ran.execution, output: ran.output });
  const resource = await lendResource(ctx, entry, args);
  if (resource && result.reason === "denied" && app.config.credentials.lending !== "off")
    return lendExecution(ctx, entry, args, resource, display, live, runSignal, { denied: true, last: ran.execution, applyUrl: result.applyUrl });
  const reason = result.reason && OUTCOME_TEXT[result.reason];
  const notice = reason ? reason + (result.applyUrl ? "，可前往 " + result.applyUrl : "") + "。" + (result.notice ?? "") : result.notice;
  return { execution: ran.execution, notice };
}

/**
 * A borrowed-AI run whose requester has no usable login: as when his own run's command reports "not
 * logged in" (credential-outcome.ts), omem starts his login and the conversation goes on once it works;
 * a run without a conversation only reminds him (once a day). The command does not run.
 */
async function askForLogin(ctx: Caller, entry: Entry, display: string) {
  const { app, runId, userId: requester } = ctx, { method } = entry, name = await userName(app, requester);
  if (credentialRefreshPending(requester, method, await credentialHold(app, requester, method.kind)))
    return `${name}的${method.name}正在自动续签，这条命令没有执行；不要让对方重新登录，稍后原样重试`;
  const waits = await canStartLogin(app, requester, method) && await waitForCredential(app, requester, method.kind, runId, requester);
  if (waits) {
    dbTurn(() => startCredentialLogin(app, requester, method.kind, `运行 ${display} 要用你自己的${method.name}，你还没有在 omem 里授权${method.name}。`))
      .catch(() => { /* Reported to them by the login itself. */ }); await dbBegun();
    return `${name}没有可用的${method.name}登录，这条命令没有执行。已把登录链接发给${name}，授权完成后这段对话会自动接着做；` +
      "不要自己发起登录，也不要为等授权设唤醒或轮询，先把这次没做成的告诉对方";
  }
  await inviteCredential(app, requester, method, "none", { command: display, applyUrl: null });
  return `${name}没有可用的${method.name}登录，这条命令没有执行，已提醒${name}授权`;
}

/**
 * A rule's run that switched to a member who agreed (rules/run-as.ts, act_as): a declared command runs
 * on that member's login in their account sandbox, whatever it does — they agreed to this rule using
 * their identity. Never falls back to the owner's login: without theirs it is refused and they are asked
 * to log in (the run goes on once they do, credential-wait.ts).
 */
export async function memberExecution(ctx: RunCaller, entry: Entry, args: string[], member: string, ruleId: string,
  live: () => boolean | Promise<boolean>, runSignal: AbortSignal, stillConsented: () => boolean | Promise<boolean>) {
  const { app, runId } = ctx, { method, command } = entry, name = await userName(app, member);
  const display = [command.name, ...commandWords(args)].join(" ");
  if (!sandboxSupport().ok) return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这次跳过他` };
  if (!await usableCredential(app, member, method.kind)) {
    if (credentialRefreshPending(member, method, await credentialHold(app, member, method.kind)))
      return { decision: "deny" as const, message: `${name}的${method.name}正在自动续签；这次跳过他` };
    await inviteCredential(app, member, method, "none", { command: display, applyUrl: null });
    return { decision: "deny" as const, message: `${name}没有可用的${method.name}登录，已提醒他授权；这次跳过他` };
  }
  const eligible = async () => await live() && !method.signal.aborted && activeUser(await findUser(app, member)) && await stillConsented();
  const ran = await runWith({ ...ctx, userId: beneficiaryFor(ctx) }, entry, args, member, eligible, runSignal,
    { reason: `规则以${name}的身份运行（他已同意）`, text: `以${name}的${method.name}运行 ${display}。`, audited: "credentials.command" });
  if (!ran || ran === "unavailable") return { decision: "deny" as const, message: `无法在${name}的环境中执行这条命令` };
  let notice: string | undefined;
  if (!ran.aborted) {
    const result = await credentialOutcome(app, member, runId, { command: command.name, args, cwd: ctx.commandCwd, ...ran.execution, output: ran.output }, true, true);
    notice = result.notice;
  }
  await audit(app, member, "rule.run-as.command", ruleId, { runId, command: command.name, argsHash: digest(args) });
  return { decision: "allow" as const, execution: ran.execution, notice };
}

export async function lendResource(ctx: ToolContext & { commandCwd?: string; operation?: DescribedOperation | null }, entry: Entry, args: string[], cwd = ctx.commandCwd ?? "") {
  return readResource(entry, args, await readOnlyCall(ctx, entry, args, cwd, false));
}

export async function readOnlyCall(ctx: ToolContext & { operation?: DescribedOperation | null }, entry: Entry, args: string[], cwd = "", legacy = beneficiaryFor(ctx) !== OWNER) {
  const call = { command: entry.command.name, argv: args, cwd, member: beneficiaryFor(ctx), runId: ctx.runId };
  const operation = ctx.operation === undefined ? await describeCall(ctx.app, entry, call, ctx) : ctx.operation;
  return { ...await credentialReadOnly(ctx.app, entry, call, operation, legacy), operation };
}

/**
 * The agent read why a credential command of this run failed (report_command_trouble, credential-report.ts) where
 * the plugin's outcomes recognized nothing. The host does what it does when the outcomes say so for that execution:
 * credentialOutcome with the agent's verdict (expire or start the login, record the denial with the apply link, mark a
 * member's denied write for the owner's approval), then, for a member's read on his own login, the owner fallback
 * (fallbackExecution) or, without it, the wrapper's lending retry (retryDenied). On someone else's login (a fallback or a loan) only the denial is
 * recorded for that holder and the apply link sent to the requester: a borrower's run never expires a lender's login.
 */
export async function reportedFailure(ctx: ToolContext & { runId: string }, entry: Entry, args: string[], trouble: CommandTrouble,
  executed: { holder: string; command: string; cwd?: string; code: number; output: string; remind: boolean; onBehalf: boolean; at: number }, live: () => boolean | Promise<boolean>, runSignal: AbortSignal, accepted: () => unknown) {
  const { app, runId } = ctx, requester = beneficiaryFor(ctx), { method, command } = entry;
  const own = executed.holder === requester && !executed.onBehalf, member = requester !== OWNER && !actingAs(runId);
  const checked = await readOnlyCall(ctx, entry, args, executed.cwd);
  if (trouble.dynamicDenial && !sameDynamicRead(trouble.dynamicDenial, method, checked.operation))
    return { outcome: { reason: "failed" as const, notice: "插件或查询范围已变化，未按报告处理。" }, holder: executed.holder };
  const readOnly = checked.read;
  const display = [command.name, ...(readOnly && checked.declared ? checked.declared.subcommand ?? [] : commandWords(args))].join(" ");
  const lendable = trouble.reason === "denied" && app.config.credentials.lending !== "off" && !!readResource(entry, args, checked) && !actingAs(runId);
  // A rule's run as a member who agreed (act_as) never falls back or lends: his own login's outcome only.
  const path = executed.onBehalf ? "none" : !own ? "others" : member && readOnly && checked.operation?.lendable !== false && ownerFallback(app, ctx, await ownerSaid(app, runId, requester)) ? "fallback"
    : !lendable ? "none" : requester === OWNER && app.config.credentials.lending !== "auto" ? "again"
    : reportable(ctx) || borrowedAiLogin(ctx) ? "lend" : "none";
  // The fallback reminds him itself (with the owner's answer in the same message), as when it runs his login.
  if (!await live()) return { outcome: { reason: "failed" as const, notice: "运行、规则或执行结果已变化，没有按报告处理。" }, holder: executed.holder };
  const outcome = await credentialOutcome(app, executed.holder, runId, { command: executed.command, args, cwd: executed.cwd, code: executed.code, output: executed.output },
    path === "fallback" ? false : executed.remind, executed.onBehalf, trouble, executed.at);
  if (outcome.reason === "failed") return { outcome, holder: executed.holder };
  await accepted();
  const caller: Caller = { ...ctx, userId: requester, runId, commandCwd: executed.cwd, operation: checked.operation };
  let follow: { execution?: Execution; notice?: string; message?: string } | undefined;
  // A report may arrive minutes later. It carries neither the original gate decision nor
  // a one-use approval. A fresh approval, if needed, belongs to a new command invocation.
  if (path === "fallback" || path === "lend") {
    const gate = await commandGate(app, ctx, { command: executed.command, args, cwd: executed.cwd ?? "", credentialExecution: true }, undefined, true);
    if (gate.decision !== "allow" || !await live())
      return { outcome, holder: executed.holder, follow: { notice: "当前命令规则或运行状态不允许自动重查，未换用其他登录。" } };
  }
  if (path === "fallback") follow = await fallbackExecution(caller, entry, args, display, live, runSignal, true, trouble);
  else if (path === "lend") {
    // What the command wrapper asks for after a denial it was told about (retryDenied): lending only, never his login again.
    const loan = await credentialExecution(caller, entry, args, live, runSignal, false, executed.cwd, true);
    follow = loan && !("executor" in loan) ? loan : undefined;
  }
  else if (path === "again") follow = { notice: AGAIN };
  else if (path === "others" && trouble.reason === "denied" && trouble.applyUrl && requester !== OWNER)
    await inviteCredential(app, requester, method, "denied", { command: display, applyUrl: trouble.applyUrl,
      ownerDenied: executed.holder === OWNER, loggedIn: await usableCredential(app, requester, method.kind) });
  return { outcome, follow, holder: executed.holder };
}

async function collectCredentialFacts(ctx: Caller, entry: Entry, args: string[], checked: Awaited<ReturnType<typeof readOnlyCall>>,
  executor: boolean, retryDenied: boolean, retryUnknown: boolean): Promise<CredentialCallFacts> {
  const { app, runId, userId: requester } = ctx, { method, command } = entry;
  const lendable = checked.operation?.lendable !== false;
  return {
    caller: ctx.role === "guest" ? "guest" : requester === OWNER ? "owner" : "member",
    readOnly: checked.read, lendable,
    resource: !retryUnknown && checked.read && lendable && method.precheck ? callResource(command, args, checked.operation) ?? "" : "",
    hasPrecheck: !!method.precheck, declaredRead: !!(checked.declared || checked.operation), pluginActive: !method.signal.aborted,
    ownerSaid: !retryUnknown && await ownerSaid(app, runId, requester),
    borrowedAi: borrowedAiLogin(ctx), reportsOutcomes: reportable(ctx),
    deniedWrite: !retryUnknown && lendable && !(checked.operation?.dynamic && checked.read) && requester !== OWNER && deniedWrite(requester, method.kind, command.name, args),
    ownerApproval: false,
    fallbackContext: ownerFallback(app, ctx, true),
    ownerFallbackEnabled: app.config.credentials.ownerFallback, lending: app.config.credentials.lending,
    ownLogin: "unchecked", knownDenied: false,
    retryDenied, retryUnknown, executor, hasSandbox: !!ctx.commandSandbox,
  };
}

/** Called only after the command gate allows the original argv in this run. */
export async function credentialExecution(ctx: ToolContext, entry: Entry, args: string[], live: () => boolean | Promise<boolean>, runSignal: AbortSignal, executor = false, cwd = "", retryDenied = false, retryUnknown = false, ownerWrite?: Decision["ownerWrite"]) {
  const { app, runId } = ctx, requester = beneficiaryFor(ctx);
  const { method, command } = entry, { kind } = method;
  if (!runId || !await live() || !activeUser(await findUser(app, requester))) return;
  const checked = await readOnlyCall(ctx, entry, args, cwd);
  const caller: Caller = { ...ctx, userId: requester, runId, commandCwd: cwd, operation: checked.operation };
  const facts = await collectCredentialFacts(caller, entry, args, checked, executor, retryDenied, retryUnknown);
  if (ownerWrite) {
    if (ownerWrite.key !== writeLoanKey(runId, requester, kind, command.name, args, cwd) ||
        ownerWrite.registration !== method.signal || method.signal.aborted || !(Date.parse(ownerWrite.until) > Date.now()))
      return { decision: "deny" as const, message: "本次借用批准已失效，请重新执行" };
    facts.ownerApproval = true;
  }
  const fullDisplay = [command.name, ...commandWords(args)].join(" ");
  const display = checked.read && checked.declared ? [command.name, ...checked.declared.subcommand ?? []].join(" ") : fullDisplay;
  // A wrapper without an executor cannot receive credentials. Decide where to run an owner's read
  // only after checking their login and refreshing any previous denial, just as for an executor.
  const hostLogin = facts.caller === "owner" && command.ownerCommandEnv && checked.read && facts.lendable && !executor && !ctx.commandSandbox &&
    !retryDenied && !retryUnknown && reportable(ctx) && ctx.commandHomeUser === requester && !actingAs(runId);
  let applyUrl: string | null | undefined;
  for (;;) {
    const route = routeCredentialCall(facts);
    if (ownerWrite && route.kind !== "owner-write") return { decision: "deny" as const, message: "本次借用条件已变化，命令未执行" };
    switch (route.kind) {
      case "unhandled": {
        if (!hostLogin) return;
        if (facts.ownLogin === "missing") return { decision: "deny" as const, message: await askForLogin(caller, entry, display) };
        let message = "无法用当前账号在隔离目录执行这条查询";
        const ran = await runWith({ ...caller, onOwnerSetupFailure: () => { message = OWNER_COMMAND_SETUP_FAILED; } }, entry, args, requester, live, runSignal);
        if (!ran || ran === "unavailable") return { decision: "deny" as const, message };
        if (ran.aborted) return { execution: ran.execution };
        const result = await credentialOutcome(app, requester, runId, { command: command.name, args, cwd, ...ran.execution, output: ran.output });
        const resource = readResource(entry, args, checked);
        if (resource && result.reason === "denied" && facts.lending !== "off") {
          if (facts.lending === "auto")
            return lendExecution(caller, entry, args, resource, display, live, runSignal, { denied: true, sharedOnly: true, last: ran.execution, applyUrl: result.applyUrl });
          return { execution: ran.execution, notice: AGAIN };
        }
        return { execution: ran.execution, notice: result.notice };
      }
      case "retry-unknown": {
        const state = await retries(app, runId), key = retryKey(entry, args), prior = state.pending.get(key);
        state.pending.delete(key);
        if (!prior) return { decision: "deny" as const, message: "没有这条命令待重查的结果" };
        return unknownOwnerRun(caller, entry, args, fullDisplay, prior, live, runSignal);
      }
      case "deny":
        return { decision: "deny" as const, message: route.reason === "lending-changed"
          ? "出借条件已变化，这次没有用别人的登录执行" : "这次没有用别人的登录执行" };
      case "owner-write":
        return ownerWriteExecution(caller, entry, args, fullDisplay, live, runSignal, executor, route.approved ? ownerWrite : undefined);
      case "check-login": {
        const scope = route.accessResource || (facts.ownerSaid && checked.operation?.dynamic ? checked.operation.resource : undefined);
        if (scope && (facts.lending !== "off" || facts.ownerSaid)) {
          const active = async () => await live() && !runSignal.aborted && !method.signal.aborted;
          const at = Number((await getRun(app, runId)).output.accessRecheckAt) || 0;
          const exact = checked.operation?.dynamic ? { name: command.name, args } : undefined;
          await recheckDenied(app, requester, runId, method, scope, requester, at, active, exact);
          const holder = await fallbackHolder(caller, entry, active, facts.ownerSaid);
          if (holder) await recheckDenied(app, requester, runId, method, scope, holder, at,
            async () => await fallbackHolder(caller, entry, active, facts.ownerSaid) === holder, exact);
          if (!await active()) return { decision: "deny" as const, message: "运行已停止" };
        }
        facts.ownLogin = await availableLogin(app, requester, kind) || command.name === "git" && await readsOnOwnerGit(app, requester, args) ? "available" : "missing";
        const access = route.accessResource ? await knownAccess(app, kind, route.accessResource, requester, checked.operation?.dynamic) : undefined;
        facts.knownDenied = access?.allowed === 0;
        applyUrl = access?.apply_url;
        continue;
      }
      case "lend-denied": {
        const sharedOnly = facts.caller === "owner" && retryDenied;
        const attempt = { denied: true, applyUrl, sharedOnly };
        return !sharedOnly && facts.ownLogin === "missing" ? (await lendMissing(caller, entry, args, route.resource, display, live, runSignal, attempt)).loan
          : lendExecution(caller, entry, args, route.resource, display, live, runSignal, attempt);
      }
      case "owner-fallback":
        return fallbackExecution(caller, entry, args, display, live, runSignal, executor);
      case "requester-executor":
        return { executor: true as const };
      case "requester-login":
        return requesterExecution(caller, entry, args, display, live, runSignal);
      case "lend-missing": {
        const { loan, loginNotice } = await lendMissing(caller, entry, args, route.resource, display, live, runSignal, { denied: false });
        if (loan.decision || loan.execution) return loan;
        const notice = [loan.notice, loginNotice].filter(Boolean).join("；");
        return facts.borrowedAi || hostLogin ? { decision: "deny" as const, message: notice } : { ...loan, notice };
      }
      case "ask-for-login":
        return { decision: "deny" as const, message: checked.uncertain ? "没有借用登录。" + uncertainArgs + "。" : await askForLogin(caller, entry, display) };
    }
  }
}

async function inviteMissingLogin({ app, userId }: Caller, { method }: Entry, display: string) {
  const hold = await credentialHold(app, userId, method.kind);
  if (credentialRefreshPending(userId, method, hold)) return `${method.name}正在自动续签`;
  await inviteCredential(app, userId, method, hold.state === "expired" ? "expired" : "none", { command: display, applyUrl: null });
  return `发起人没有可用的${method.name}登录，请先授权`;
}

/** He has no login of his own: asked for one while a holder is asked, but not when the owner's, lent as it is, answers. */
async function lendMissing(ctx: Caller, entry: Entry, args: string[], resource: string, display: string,
  live: () => boolean | Promise<boolean>, runSignal: AbortSignal, attempt: LendAttempt) {
  let loginNotice = await ownerLends(ctx.app, ctx.userId, entry.method.kind) ? "" : await inviteMissingLogin(ctx, entry, display);
  const loan = await lendExecution(ctx, entry, args, resource, display, live, runSignal, attempt);
  if (!loan.execution) {
    loginNotice ||= await inviteMissingLogin(ctx, entry, display);
    await rememberMissingLogin(ctx, entry);
  }
  return { loan, loginNotice };
}

async function rememberMissingLogin({ app, userId, runId }: Caller, { method }: Entry) {
  if (!await availableLogin(app, userId, method.kind) && await canStartLogin(app, userId, method)) await waitForCredential(app, userId, method.kind, runId, userId);
}

type Loan = { execution?: Execution; notice?: string; decision?: "deny"; message?: string };
const AGAIN = "需要继续查时，可原样再运行一次，omem 会按设置尝试借用有权限的登录。";
type LendAttempt = { denied: boolean; sharedOnly?: boolean; last?: Execution; applyUrl?: string | null; skip?: string; limit?: number };

/** Prechecks a lending may run to find someone worth asking, besides the holders it then tries. */
const CARD_PRECHECKS = 4;
const lendings = new WeakMap<App, Map<string, Promise<boolean>>>();

/**
 * One lending per run, requester and resource at a time. Calls the agent made in parallel for the same
 * resource wait for the first: when it found nobody, they end with its answer instead of each asking
 * further people; when it lent, they go on (a task-wide yes then needs no second card).
 */
async function lendExecution(ctx: Caller, entry: Entry, args: string[], resource: string, display: string,
  live: () => boolean | Promise<boolean>, runSignal: AbortSignal, attempt: LendAttempt): Promise<Loan> {
  const { app, runId, userId: requester } = ctx, { kind } = entry.method;
  const key = JSON.stringify([runId, requester, kind, resource, !!attempt.sharedOnly]);
  const inflight = lendings.get(app) ?? new Map<string, Promise<boolean>>();
  lendings.set(app, inflight);
  for (let prior; (prior = inflight.get(key));) {
    const stopped = new Promise<"stopped">(resolve => runSignal.aborted ? resolve("stopped")
      : runSignal.addEventListener("abort", () => resolve("stopped"), { once: true }));
    const lent = await Promise.race([prior, stopped]);
    if (lent === "stopped") return { execution: attempt.last };
    if (lent) continue;
    const applyUrl = attempt.applyUrl ?? await recentApplicationUrl(app, kind, resource);
    const why = `这一轮刚为同一资源（${resource}）找过人借登录，没借到${applyUrl ? `，可前往 ${applyUrl} 申请权限` : ""}`;
    return attempt.last ? { execution: attempt.last, notice: why } : { decision: "deny", message: why };
  }
  let settle!: (lent: boolean) => void, lent = false;
  inflight.set(key, new Promise<boolean>(resolve => { settle = resolve; }));
  try {
    const { lent: ok, ...loan } = await lendOnce(ctx, entry, args, resource, display, live, runSignal, attempt);
    lent = !!ok;
    return loan;
  } finally {
    inflight.delete(key);
    settle(lent);
  }
}

/** No login and no permission share the candidate/consent/execution path, but verify different readers. */
async function lendOnce(ctx: Caller, entry: Entry, args: string[], resource: string, display: string,
  live: () => boolean | Promise<boolean>, runSignal: AbortSignal, attempt: LendAttempt): Promise<Loan & { lent?: true }> {
  const { app, runId, userId: requester } = ctx;
  const { method, command } = entry, { kind } = method;
  const { denied, last } = attempt, mode = app.config.credentials.lending;
  if (mode === "off") return { execution: last };
  const signal = AbortSignal.any([runSignal, method.signal]);
  const current = async () => await live() && !signal.aborted && app.config.credentials.lending === mode && activeUser(await findUser(app, requester));
  async function candidate(id: string) {
    const user = await findUser(app, id);
    if (!activeUser(user) || user.kind !== "person" || id === attempt.skip) return;
    if (id === OWNER ? app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed" : !sandboxSupport().ok) return;
    const access = (await knownAccess(app, kind, resource, id, ctx.operation?.dynamic))?.allowed;
    if (access === 0) return;
    const hold = await credentialHold(app, id, kind), shared = sharesWith(hold, requester);
    // On the owner's first refusal, try only ready, explicitly shared logins in auto mode.
    // Contacting a private holder still takes a separate invocation.
    if (attempt.sharedOnly && (!shared || mode !== "auto")) return;
    const ready = await availableLogin(app, id, kind, hold);
    if (attempt.sharedOnly && !ready) return;
    if (!shared && !denied && !(mode === "auto" && access === 1)) return;
    if (!ready && (access !== 1 || !await canStartLogin(app, id, method))) return;
    return { id, shared, ready };
  }
  const holders = await seqFlatMap(await lendingHolders(app, requester, kind, resource, ctx.operation?.dynamic), async ({ id }) => await candidate(id) ?? []);
  // The enabled owner fallback keeps the owner's open login first, but an eligible denied read still needs precheck.
  if (ownerFallback(app, ctx)) holders.sort((a, b) => Number(b.id === OWNER && b.shared && b.ready) - Number(a.id === OWNER && a.shared && a.ready));
  let applyUrl = attempt.applyUrl, failure: Execution | undefined, confirmation = "", used = 0, notAsked = 0;
  const budget = { left: CARD_PRECHECKS };
  for (const holder of holders) {
    if (used >= (attempt.limit ?? 2)) break;
    const status = async () => {
      if (!await current()) return;
      const next = await candidate(holder.id);
      if (next && (!holder.shared || next.shared)) return next;
    };
    const card = mode === "confirm" || !holder.shared || !holder.ready;
    const target = denied ? holder.id : requester, dynamic = ctx.operation?.dynamic;
    let exactApproval = false, sharedFallback = false;
    const direct = async () => await fallbackHolder(ctx, entry, live) === holder.id;
    const eligible = async () => !!(await status())?.ready && (!sharedFallback || await direct()) && (await knownAccess(app, kind, resource, target, dynamic))?.allowed !== 0;
    if (!await status()) continue;
    // For a private login, check the target using an already authorized checker before using or contacting that holder.
    const privateCheck = card && (!dynamic && denied || dynamic && !holder.shared);
    if (privateCheck && !await holderCanRead(ctx, entry, args, resource, holder.id, budget)) { notAsked++; continue; }
    used++;
    if (dynamic && ctx.operation) {
      if (!await eligible()) continue;
      if (target !== holder.id && holder.shared) {
        const reader = await dynamicReadPermission(app, entry, ctx.operation, { requester, runId, holder: target, checker: holder.id, args });
        if (reader !== "granted") continue;
      }
      const result = await authorizeDynamicRead(app, entry, ctx.operation, { requester, runId, holder: holder.id, args },
        { signal, eligible, card, sharedFallback: direct, preverified: !!privateCheck, askUnknown: !attempt.sharedOnly && holder.shared && ctx.role !== "guest" });
      if (!result.allowed) { confirmation = result.message ?? ""; continue; }
      exactApproval = result.once;
      sharedFallback = !!result.shared;
    } else if (card) {
      const answer = await confirmCredential(app, runId, requester, holder.id, kind, resource, commandLine(command.name, args), signal,
        holder.ready ? undefined : method, async () => !!await status());
      if (answer !== true) {
        confirmation = answer === "pending" ? `已有一张借用卡在等${await nameForOthers(app, holder.id)}答复`
          : holder.ready ? "持有人没同意" : "持有人没同意或没完成登录";
        continue;
      }
    }
    if (!await eligible()) continue;
    if (!dynamic || target !== holder.id && (!holder.shared || exactApproval)) {
      const permission = await checkAccess(app, requester, runId, method, holder.id, target, resource, { name: command.name, args: [...args] }, undefined, dynamic);
      if (permission?.allowed !== true || permission.verifiedRead !== true) {
        applyUrl ??= applicationUrl(permission?.applyUrl);
        continue;
      }
    }
    const reason = sharedFallback ? SHARED_READ : exactApproval ? "持有人只批准用自己的账号执行这一次查询"
      : denied ? "发起人没有这个资源的权限，资源服务已确认出借人有读取权" : "发起人缺少有效登录，资源服务已确认读取权";
    const holderName = requester === OWNER ? await userName(app, holder.id) : await nameForOthers(app, holder.id);
    const text = `${reason}；这次用${holderName}的${method.name}运行 ${display} 读取 ${resource}。`;
    const ran = await runWith(ctx, entry, args, holder.id, eligible, runSignal, { reason, text, audited: "credentials.command", holderApproved: exactApproval });
    if (!ran || ran === "unavailable") continue;
    const outcome = await readLoanOutcome(ctx, entry, args, holder.id, ran, "resource");
    if (ran.aborted) return { execution: ran.execution, notice: text };
    if (attempt.sharedOnly && outcome.reason === "failed") {
      const message = "共享登录重查也失败了，保留原始报错。";
      return last ? { execution: last, notice: message } : { decision: "deny", message };
    }
    if (!outcome.reason || outcome.reason === "failed") return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" "), lent: true };
    applyUrl ??= outcome.applyUrl;
    failure = ran.execution;
  }
  applyUrl ??= await recentApplicationUrl(app, kind, resource);
  if (attempt.sharedOnly) {
    const message = "没有能完成这次查询的共享登录。" + AGAIN;
    return last ? { execution: last, notice: message } : { decision: "deny", message };
  }
  if (await current() && (denied || failure) && applyUrl)
    await inviteCredential(app, requester, method, "denied", { command: display, applyUrl });
  const link = applyUrl ? `，可前往 ${applyUrl} 申请权限` : "";
  const explanation = denied ? "发起人没有这个资源的权限，未能借到可用的登录" + (notAsked ? `（另有 ${notAsked} 位持有人没查到有这个权限，没有发卡问他们）` : "")
    : failure ? "出借人的登录也没能查到" : "";
  const why = [explanation, confirmation].filter(Boolean).join("；");
  if (last || failure) return { execution: last ?? failure, notice: why + link };
  if (denied || confirmation) return { decision: "deny", message: why + link };
  return { notice: applyUrl ? `可前往 ${applyUrl} 申请权限` : undefined };
}
