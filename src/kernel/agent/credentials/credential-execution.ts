import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../../identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser, nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { COMMAND_TIMEOUT_SEC } from "../../../core/util.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { localAccount } from "../accounts/accounts.ts";
import { commandLine } from "../commands/command-gate.ts";
import { collectedExecution, ISOLATED_CWD_NOTICE } from "../commands/command-executor.ts";
import { actingAs } from "../../../loops/rules/acting.ts";
import { confirmCredential, confirmOwnerWrite } from "./credential-confirm.ts";
import { authorizeDynamicRead } from "./dynamic-loan.ts";
import { dynamicReadPermission, holderCanRead, recheckDenied, recentApplicationUrl, applicationUrl, checkAccess, knownAccess, lendingHolders, recordAccess } from "./credential-access.ts";
import { baseName, executedCommands, rememberExecuted } from "../commands/command-record.ts";
import { commandRateLimited, learnOwnerFallback, normalizeOutput, outputApplyUrl } from "../../../loops/improve/command-learning.ts";
import { borrowedAiLogin, clearDeniedWrite, callResource, commandResource, commandWords, credentialCommand, credentialOutcome, deniedWrite, reportable, takeOwnerLent, troubleLogin, type CommandTrouble } from "./credential-outcome.ts";
import { routeCredentialCall, type CredentialCallFacts } from "./credential-route.ts";
import { MemberInstallViewError, memberInstallView } from "./member-install-view.ts";
import { collectLentOutput } from "./lent-output.ts";
import { commandStateRels, credentialMethods } from "./credential-registry.ts";
export { commandLoginNote } from "./login-note.ts";
import { availableLogin, canStartLogin, checkCredential, expireCommandCredential, credentialHold, credentialMemberEnv, commandLogin, credentialRefreshPending, inviteCredential, startCredentialLogin, usableCredential } from "./credentials.ts";
import { credentialReadOnly, describeCall, noteOperationFactHit, type DescribedOperation } from "../commands/operation-facts.ts";
import { shownArgv } from "../commands/command-args.ts";
import { waitForCredential } from "./credential-wait.ts";
import { decide, digest, operationWho } from "../commands/operation-policy.ts";
import { ownRun } from "../run/own-run.ts";
import { addRunEvent, getRun } from "../run/runs.ts";
import { sandboxFailure } from "../run/run-trouble.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import type { ToolContext } from "../../tools/context.ts";
import { beneficiaryFor } from "../../identity/run-subjects.ts";
import { type Execution, type Entry, collect, launchLent, withNotice, type Ran, THROWAWAY_NOTICE, type Caller as RunCaller } from "./process.ts";

const OWNER_COMMAND_SETUP_FAILED = "这条命令没有启动：omem 未能准备所选账号的命令隔离环境。请检查凭据声明中的目录和文件类型。";
type Caller = RunCaller & { userId: string; exactHolderApproval?: string; onOwnerSetupFailure?: () => void };

export { collect, evaluationExecution } from "./process.ts";
export { UNKNOWN_FALLBACK_LIMIT } from "./unknown-retries.ts";
import { UNKNOWN_FALLBACK_LIMIT, retries, retryKey, withoutNotices, type UnknownFailure } from "./unknown-retries.ts";

/**
 * The requester's own login in a sandboxed run: the command runs in the run's executor, as it would
 * when streamed (command-executor.ts), so it sees this turn's /tmp and workspace and runs where the
 * agent is. Never for someone else's login: a folder the agent can write is no place to run another
 * person's login from (a tool may read its settings from there), so those keep a throwaway directory.
 */
function inRunExecutor(ctx: Caller, holder: string) {
  return holder === ctx.userId && !!ctx.commandSandbox && ctx.actor === "agent" && !ctx.shadow && !ctx.view && !ctx.boardAccess &&
    ctx.role !== "guest" && !actingAs(ctx.runId) && !!sandboxSupport().bwrap;
}

/**
 * Run one declared command with `holder`'s login (the owner's machine login, or a member's
 * account directory): the requester's own in the run's executor when it has one (inRunExecutor),
 * otherwise in a throwaway directory. "unavailable": this machine cannot run it as that
 * holder (no sandbox); undefined: starting it failed.
 */
async function runWith(ctx: Caller, entry: Entry, args: string[], holder: string, eligible: () => boolean,
  runSignal: AbortSignal, event?: { reason: string; text: string; audited?: string; ownerApproved?: boolean; holderApproved?: boolean; failed?: string }): Promise<Ran | "unavailable" | undefined> {
  const { app, runId } = ctx, { method, command } = entry, owner = holder === OWNER;
  if (!owner && !sandboxSupport().ok) return "unavailable";
  const signal = AbortSignal.any([runSignal, method.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000)]);
  const start = (cwd: string) => {
    if (!eligible()) throw new Error("出借设置或运行已变化");
    const rule = decide(app, { kind: "command", executable: command.name, argv: args, cwd }, { ...operationWho(ctx), member: holder });
    // The requester's own login: the command gate already decided this command for him, an approval included.
    // Or the owner approved this very call on his own login (ownerWriteExecution), or the holder did on a card (approvedExecution).
    const approved = rule.action === "approve" && (holder === ctx.userId || owner && !!event?.ownerApproved || !!event?.holderApproved || holder === ctx.exactHolderApproval);
    if (rule.action !== "allow" && rule.action !== "log" && !approved) throw new Error("持有人的命令规则需要另行放行");
    if (holder !== ctx.userId && !event?.ownerApproved && !event?.holderApproved) noteOperationFactHit(app, runId, ctx.operation ?? null);
    // Guest profile calls already have a per-holder audit and run event at the gate.
    if (event && !(event.holderApproved && ctx.role === "guest")) {
      const detail = { runId, holder, command: command.name, argsHash: digest(args), resource: callResource(command, args, ctx.operation) ?? null, reason: event.reason };
      if (event.audited) audit(app, ctx.userId, event.audited, method.kind, detail);
      addRunEvent(app, runId, "status", { ...detail, text: event.text, ...(event.failed ? { failed: event.failed } : {}) });
    }
  };
  if (inRunExecutor(ctx, holder)) {
    try {
      const call = { command: command.name, args, cwd: ctx.commandCwd ?? "" };
      const { child, shared } = await collectedExecution(ctx, call, command, method, signal, start);
      const { execution, output } = await collect(child, signal);
      return { execution: shared ? execution : withNotice(execution, ISOLATED_CWD_NOTICE), output, aborted: signal.aborted };
    } catch (error) {
      if (error instanceof MemberInstallViewError) throw error;
      return;
    }
  }
  const cwd = mkdtempSync(join(tmpdir(), "omem-credential-"));
  try {
    if (!eligible()) return;
    const login = await commandLogin(app, holder, method, command, args, signal);
    const account = owner ? undefined : { ...localAccount(app, holder, method.kind), masked: [], env: { ...credentialMemberEnv(app, holder, method), ...login },
      borrowed: { state: commandStateRels(command), dirs: [], installView: memberInstallView(app, holder, command, args) } };
    const profile = { ...catalogProfile({ id: method.kind, name: method.name, command: command.name }), ownAccount: account };
    let ownBox;
    if (owner && app.config.agents.ownSandbox.mode !== "off") {
      try { ownBox = ownRun(app, profile, cwd, false, undefined, { kind: null, credentialState: command }).box; }
      catch {
        // An Omem-managed command launch, not an error from the CLI, the model or its own sandbox.
        // Never include a plugin exception, path, args or environment in run history.
        if (!signal.aborted) {
          ctx.onOwnerSetupFailure?.();
          addRunEvent(app, runId, "status", { stage: "credential-command-setup", text: OWNER_COMMAND_SETUP_FAILED });
        }
        return;
      }
    }
    if (owner && app.config.agents.ownSandbox.mode !== "off" && !ownBox) return "unavailable";
    const child = await launchLent(ctx, { profile, own: ownBox, command: command.name, args, cwd, owner, signal,
      commandLogin: owner && command.ownerCommandEnv ? login : undefined, check: () => start(cwd) });
    const { execution, output } = await collect(child, signal);
    const aborted = signal.aborted;
    let notice = THROWAWAY_NOTICE;
    if ((holder !== ctx.userId || owner && command.ownerCommandEnv) && !aborted) {
      const box = ctx.commandSandbox;
      const returned = await collectLentOutput(cwd, {
        runsDir: app.runsDir, runId, sandboxed: !!box, privateTmp: box?.workspace.privateTmp ?? box?.own?.plan.privateTmp,
      }, signal);
      const { paths, bytes, skipped } = returned;
      if (paths.length) {
        notice = "\n[omem] 这条命令在一次性的隔离目录里运行，交回的文件：\n" +
          paths.map(path => "[omem] " + JSON.stringify(path) + "\n").join("");
      }
      if (skipped) notice += `[omem] 有 ${skipped} 个文件未交回（超过限额或无法安全复制）。\n`;
      if (paths.length || skipped) addRunEvent(app, runId, "status", {
        text: `代跑命令交回 ${paths.length} 个文件（${bytes} 字节）`,
        lentOutput: { files: paths.length, bytes, skipped },
      });
    }
    return { execution: withNotice(execution, notice), output, aborted };
  } catch (error) {
    if (error instanceof MemberInstallViewError) throw error;
    return;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

/**
 * Settings → 安全 → 本人的登录兜底: a member's read-only command uses the member's own login first;
 * when that gives nothing usable (no login, expired, no permission) the member is asked to authorize
 * and the owner's login answers this command now, without waiting for them.
 */
export function ownerFallback(app: App, ctx: ToolContext, said = false) {
  const requester = beneficiaryFor(ctx);
  return (said || app.config.credentials.ownerFallback && app.config.credentials.lending === "auto") && requester !== OWNER &&
    ctx.actor === "agent" && !!ctx.runId && !actingAs(ctx.runId) && !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest" &&
    (ctx.commandHomeUser === requester || ctx.commandHomeUser === OWNER);
}

/**
 * The owner said in the conversation that a member's working turn may use their login (front-desk.ts
 * useOwnerLogin): that turn's read-only commands go to the owner's login directly, whatever the fallback
 * and lending settings say. Read on every call; nothing lasts beyond the run.
 */
export const ownerSaid = (app: App, runId: string, requester: string) => requester !== OWNER && !!getRun(app, runId).output.ownerLogin;

const REASON_TEXT = { none: "没有可用的", unauthenticated: "没登录", expired: "登录过期了", denied: "没有这个资源的权限" } as const;

function fallbackHolder(ctx: Caller, entry: Entry, live: () => boolean, said = false) {
  const { app, userId: requester, runId } = ctx, { method } = entry, holder = OWNER;
  return live() && !method.signal.aborted && activeUser(findUser(app, requester)) && ownerFallback(app, ctx, said && ownerSaid(app, runId, requester)) &&
    (said || sharesWith(credentialHold(app, holder, method.kind), requester)) &&
    app.config.agents.accountIsolation !== "require" && app.config.security.egress.mode !== "all-sandboxed" ? holder : undefined;
}
function ownerEligible(ctx: Caller, entry: Entry, live: () => boolean, said = false) {
  const holder = fallbackHolder(ctx, entry, live, said);
  return !!holder && availableLogin(ctx.app, holder, entry.method.kind);
}

/** Both execution paths use this check; a plugin's explicit failed/ok is never an unknown failure. */
async function retryUnrecognized(ctx: Caller, entry: Entry, args: string[], own: UnknownFailure, live: () => boolean) {
  if (!own.unrecognized || own.execution.code === 0 || actingAs(ctx.runId) || ctx.role === "guest" || getRun(ctx.app, ctx.runId).kind === "guest" ||
      findUser(ctx.app, ctx.userId)?.kind !== "person" || !ownerEligible(ctx, entry, live)) return false;
  const text = Buffer.from(own.execution.stderr, "base64").toString().slice(-8000) + "\n" + own.output.slice(-8000);
  if (commandRateLimited(text)) return false;
  if (/unknown\s+(?:option|command|flag)|usage\s*:|missing\s+required|required\s+option|invalid\s+argument|未知命令|未知选项|缺少参数/i.test(text)) return false;
  const resource = commandResource(entry.command, args);
  // Read-only by the static declaration can still be a call the plugin says must not run on someone else's login.
  const checked = await readOnlyCall(ctx, entry, args, ctx.commandCwd ?? "");
  if (checked.operation?.dynamic || (resource && knownAccess(ctx.app, entry.method.kind, resource, OWNER)?.allowed === 0) || !checked.read || checked.operation?.lendable === false) return false;
  const state = retries(ctx.app, ctx.runId);
  return !state.tried.has(retryKey(entry, args)) && state.tried.size < UNKNOWN_FALLBACK_LIMIT;
}

/** The wrapper has already run the member's command. Keep its streams for the gate's one retry. */
export async function prepareUnknownRetry(ctx: ToolContext & { runId: string }, entry: Entry, args: string[], own: UnknownFailure) {
  if (!await retryUnrecognized({ ...ctx, userId: beneficiaryFor(ctx) }, entry, args, own, () => true)) return false;
  const state = retries(ctx.app, ctx.runId), key = retryKey(entry, args);
  // Only a few reports can wait for the wrapper to reenter the gate; keep no unbounded output cache.
  if (state.pending.size >= UNKNOWN_FALLBACK_LIMIT && !state.pending.has(key)) return false;
  state.pending.set(key, own);
  return true;
}

async function unknownOwnerRun(ctx: Caller, entry: Entry, args: string[], display: string, own: UnknownFailure, live: () => boolean, runSignal: AbortSignal) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry;
  const original = executedCommands(runId, command.name, args).find(c => c.holder === requester);
  const eligible = () => !runSignal.aborted && ownerEligible(ctx, entry, live) &&
    (!commandResource(command, args) || knownAccess(app, method.kind, commandResource(command, args)!, OWNER)?.allowed !== 0);
  if (!await retryUnrecognized(ctx, entry, args, own, eligible)) return { execution: own.execution, original: true };
  const state = retries(app, runId), key = retryKey(entry, args);
  // Recheck after the asynchronous read-only hook: concurrent calls cannot reserve the same retry twice.
  if (state.tried.has(key) || state.tried.size >= UNKNOWN_FALLBACK_LIMIT) return { execution: own.execution, original: true };
  state.tried.add(key);
  const text = `${userName(app, requester)}自己的登录这条失败了，原因没认出来；这次用${nameForOthers(app, OWNER)}的${method.name}运行 ${display}。`;
  // The member's own failure stays on the run event (not the audit): a failure nobody recognized can be read later.
  const failed = withoutNotices(Buffer.from(own.execution.stderr, "base64").toString() + "\n" + own.output).trim().slice(-600);
  const ran = await runWith(ctx, entry, args, OWNER, eligible, runSignal,
    { reason: "发起人的只读命令失败，原因未识别，用本人的登录原样重跑", text, audited: "credentials.command", failed });
  if (!ran || ran === "unavailable" || ran.aborted || !eligible()) return { execution: own.execution, original: true };
  const outcome = await credentialOutcome(app, OWNER, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
  if (ran.execution.code !== 0 || outcome.reason) {
    // Subsequent agent reports describe the member's result we return, not the owner's failed probe.
    if (original) rememberExecuted(runId, original);
    return { execution: own.execution, original: true,
      ...(normalizeOutput(withoutNotices(ran.output)) !== normalizeOutput(withoutNotices(own.output)) && { notice: `${nameForOthers(app, OWNER)}的登录也没查到。` }) };
  }
  // The successful owner result is already available before checks or login reminders run. A sandbox that
  // could not start or run his command says nothing about his login: no example, no access record, no relogin.
  const boxed = sandboxFailure(Buffer.from(own.execution.stderr, "base64").toString() + "\n" + own.output);
  if (method.check && !boxed) {
    let checked: "missing" | "expired" | "logged-in" | undefined;
    try { await checkCredential(app, requester, method.kind, { remind: false, timeoutMs: 3000, onChecked: state => { checked = state; } }); }
    catch { checked = undefined; } // An unavailable check must not hide the owner's successful result.
    if (checked && !method.signal.aborted && live() && !runSignal.aborted) {
      const kind = checked === "missing" ? "unauthenticated" : checked === "expired" ? "expired" : "denied";
      const applyUrl = outputApplyUrl(own.output);
      const stderr = withoutNotices(Buffer.from(own.execution.stderr, "base64").toString());
      learnOwnerFallback(app, { plugin: method.kind, program: baseName(command.name), words: commandWords(args).join(" "), kind, argsHash: digest(args), holder: requester,
        runId, output: own.output, stderr, why: "", applyUrl });
      const resource = commandResource(command, args);
      if (kind === "denied" && resource) recordAccess(app, method.kind, resource, requester, false, runId, applyUrl ?? undefined);
      if (kind !== "denied") {
        await expireCommandCredential(app, requester, method, false);
        if (!credentialRefreshPending(requester, method, credentialHold(app, requester, method.kind)))
          inviteCredential(app, requester, method, kind, { command: display, applyUrl: null, covered: true,
            result: Buffer.from(ran.execution.stdout, "base64").toString().slice(-600) });
      }
    }
  }
  return { execution: ran.execution, notice: text };
}

/**
 * `prior`: his own login already ran this command and the agent read why it failed (report_command_trouble):
 * go on from there without running it on his login again.
 */
async function fallbackExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal, executor: boolean,
  prior?: CommandTrouble) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, { kind } = method;
  const said = ownerSaid(app, runId, requester);
  // In a run that borrows the owner's HOME the command would otherwise just run with the owner's login.
  // A sandboxed run cannot: its wrapper only runs credential commands through the executor, which
  // keeps the run's own identity, so the owner's login answers here as in an isolated run.
  const ownHome = ctx.commandHomeUser === requester, isolated = ownHome || executor;
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && ownerFallback(app, ctx, said && ownerSaid(app, runId, requester));
  const name = userName(app, requester);
  let last: Execution | undefined, reason: keyof typeof REASON_TEXT = prior?.reason ?? "none", applyUrl: string | null = prior?.applyUrl ?? null;
  // The login his command lacked: the command's own, or another credential of the plugin its outcome named.
  let login = prior ? troubleLogin(method, prior) : method;
  if (!said && !prior && usableCredential(app, requester, kind)) {
    const own = await runWith(ctx, entry, args, requester, eligible, runSignal,
      { reason: "发起人自己的登录", text: `使用${name}自己的${method.name}运行 ${display}。` });
    if (own && own !== "unavailable") {
      last = own.execution;
      if (own.aborted || !eligible()) return { execution: last };
      const result = await credentialOutcome(app, requester, runId, { command: command.name, args, code: last.code, output: own.output }, false);
      if (!result.reason || result.reason === "failed") {
        const failure = { execution: last, output: own.output, unrecognized: result.unrecognized };
        if (await retryUnrecognized(ctx, entry, args, failure, eligible)) return unknownOwnerRun(ctx, entry, args, display, failure, eligible, runSignal);
        return { execution: last, notice: result.notice };
      }
      reason = result.reason;
      applyUrl = result.applyUrl ?? null;
      login = result.login ?? method;
    } else {
      // The login is usable; no CLI result established either a missing login
      // or loss of entitlement. Do not request another login or silently
      // change identities because the executor could not start the command.
      const message = `发起人的${method.name}登录有效，但这条命令无法启动，请检查命令安装或沙箱环境。`;
      if (!runSignal.aborted && live()) addRunEvent(app, runId, "status", { stage: "credential-command-setup", text: message });
      return { decision: "deny" as const, message };
    }
  }
  const resource = await lendResource(ctx, entry, args);
  if (resource && reason === "denied" && !said)
    return lendExecution(ctx, entry, args, resource, display, live, runSignal, { denied: true, last, applyUrl });
  const owner = fallbackHolder(ctx, entry, eligible, said);
  const ownerReady = () => !!owner && ownerEligible(ctx, entry, eligible, said);
  if (ctx.operation?.dynamic && owner && ownerReady()) {
    const proof = await authorizeDynamicRead(app, entry, ctx.operation, { requester, runId, holder: owner, args },
      { signal: AbortSignal.any([runSignal, method.signal]), eligible: ownerReady, askUnknown: true });
    if (!proof.allowed) return last ? { execution: last, notice: proof.message } : { decision: "deny" as const, message: proof.message };
    if (proof.once) ctx = { ...ctx, exactHolderApproval: owner };
  }
  const ready = () => ownerReady() && (!ctx.operation?.dynamic && said || !resource || knownAccess(app, kind, resource, OWNER, ctx.operation?.dynamic)?.allowed !== 0);
  const usable = ready();
  if (said) {
    if (!usable || !eligible()) return { execution: last, notice: `${nameForOthers(app, OWNER)}说了这一轮用他的${method.name}，但他的登录在这里用不了。` };
    const text = `${nameForOthers(app, OWNER)}在会话里说了这一轮用他的${method.name}；这次用他的登录运行 ${display}。`;
    return ownerRun(ctx, entry, args, display, ready, runSignal, isolated || !!ctx.operation?.dynamic, last, reason, "本人在会话里说这一轮用他的登录", text);
  }
  const refreshing = reason !== "denied" && credentialRefreshPending(requester, login, credentialHold(app, requester, login.kind));
  if (!refreshing) inviteCredential(app, requester, login, reason, { command: display, applyUrl, covered: usable });
  const asked = refreshing ? "omem 正在自动续签" : reason === "denied" ? (applyUrl ? "已把申请链接发给他" : "") : `已提醒他授权${login.name}`;
  const lacks = `${name}${REASON_TEXT[reason]}${login.name}${reason === "none" ? "登录" : ""}${asked ? "，" + asked : ""}`;
  if (!usable || !eligible()) {
    const loan = resource && eligible() ? await lendExecution(ctx, entry, args, resource, display, live, runSignal,
      { denied: false, skip: OWNER, last, applyUrl }) : undefined;
    return loan && (loan.execution || loan.decision || loan.notice) ? loan
      : { execution: last, notice: `${lacks}。` };
  }
  const text = `${lacks}；这次用${nameForOthers(app, OWNER)}的${method.name}运行 ${display}。`;
  return ownerRun(ctx, entry, args, display, ready, runSignal, isolated || !!resource || !!ctx.operation?.dynamic, last, reason, "发起人的登录查不到，用本人的登录兜底", text,
    resource ? { resource, live, eligible } : undefined);
}

/** A member's read-only command on the owner's login: in the owner's environment the run has, or through omem. */
async function ownerRun(ctx: Caller, entry: Entry, args: string[], display: string, eligible: () => boolean, runSignal: AbortSignal,
  isolated: boolean, last: Execution | undefined, reason: keyof typeof REASON_TEXT, why: string, text: string,
  next?: { resource: string; live: () => boolean; eligible: () => boolean }) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, { kind } = method, name = userName(app, requester);
  if (!isolated && !command.ownerCommandEnv) {
    // The command runs right after this answer, in the owner's environment this run already has.
    if (eligible() && !runSignal.aborted) noteOperationFactHit(app, runId, ctx.operation ?? null);
    const detail = { runId, holder: OWNER, command: command.name, argsHash: digest(args), resource: callResource(command, args, ctx.operation) ?? null, reason: why };
    audit(app, requester, "credentials.command", kind, detail);
    addRunEvent(app, runId, "status", { ...detail, text });
    return { notice: text, ownerHome: true };
  }
  const ran = await runWith(ctx, entry, args, OWNER, eligible, runSignal, { reason: why, text, audited: "credentials.command" });
  if (!ran || ran === "unavailable") return { execution: last, notice: `无法在${nameForOthers(app, OWNER)}的环境中执行此命令` };
  if (ran.aborted) return { execution: ran.execution, notice: text };
  const outcome = await credentialOutcome(app, OWNER, runId, { command: command.name, args, code: ran.execution.code, output: ran.output });
  if (outcome.reason !== "denied" && outcome.reason !== "unauthenticated" && outcome.reason !== "expired")
    return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" ") };
  let url = outcome.applyUrl ?? null;
  if (next?.eligible()) {
    const loan = await lendExecution(ctx, entry, args, next.resource, display, next.live, runSignal,
      { denied: reason === "denied", skip: OWNER, limit: 1, applyUrl: url });
    if (loan.execution) return loan;
    url ??= recentApplicationUrl(app, kind, next.resource) ?? null;
  }
  if (outcome.reason !== "denied") return { execution: ran.execution, notice: text + `${nameForOthers(app, OWNER)}的登录也不可用。` };
  if (url) inviteCredential(app, requester, method, "denied", { command: display, applyUrl: url, covered: false, ownerDenied: true, loggedIn: reason === "denied" });
  return { execution: ran.execution, notice: `${text}${nameForOthers(app, OWNER)}的${method.name}也没有这个资源的权限` +
    (url ? `；已把申请链接发给${name}，他用自己的${method.name}登录后去申请` : "，资源服务没有给申请链接") + "。把没查到的和要申请什么告诉对方。" };
}

/**
 * The line a command gate card to the owner adds when that call, run again, would ask him to lend his login
 * (a member's write his own login was refused for): approving the card then also lends it (takeOwnerLent).
 */
export function ownerLendLine(app: App, ctx: ToolContext, command: string, args: string[], operation?: DescribedOperation | null): string | null {
  const requester = beneficiaryFor(ctx);
  const entry = requester === OWNER ? null : credentialCommand(command, args);
  if (!entry || operation?.lendable === false || operation?.effect === "read") return null;
  const { kind, name } = entry.method;
  if (!deniedWrite(requester, kind, args) || !ownerFallback(app, ctx) || !availableLogin(app, OWNER, kind)
    || app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed") return null;
  return `${userName(app, requester)}自己的${name}没有权限执行它：批准就用你的${name}执行这一次（记进审计），下次再要还会问你。`;
}

async function ownerWriteExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal, executor: boolean, approved: boolean) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, { kind } = method;
  const name = userName(app, requester), owner = nameForOthers(app, OWNER);
  const isolated = ctx.commandHomeUser === requester || executor || !!ctx.operation?.dynamic;
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && ownerFallback(app, ctx);
  if (!availableLogin(app, OWNER, kind) || app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed")
    return { decision: "deny" as const, message: `${name}没有权限执行这条写操作，${owner}的${method.name}在这里也用不了；请${name}自己申请权限` };
  // Already lent on the command gate's card for this very call: no second card.
  const yes = approved || await confirmOwnerWrite(app, runId, requester, method.name,
    commandLine(command.name, shownArgv(args)), AbortSignal.any([runSignal, method.signal]), ctx.operation);
  if (!eligible()) return { decision: "deny" as const, message: "运行或设置已变化，这条命令没有执行" };
  if (!yes) return { decision: "deny" as const, message: `${owner}没有批准用他的${method.name}执行，这条命令没有执行；请${name}自己申请权限，之后再用他自己的登录执行` };
  clearDeniedWrite(requester, kind, args);
  const reason = "发起人没有权限，本人批准用他的登录执行这一次写操作";
  const text = `${name}没有权限；${owner}批准，这次用他的${method.name}运行 ${display}。`;
  const detail = { runId, holder: OWNER, command: command.name, argsHash: digest(args), resource: callResource(command, args, ctx.operation) ?? null, reason };
  if (!isolated) {
    // The command runs right after this answer, in the owner's environment this run already has.
    audit(app, requester, "credentials.owner-write", kind, detail);
    addRunEvent(app, runId, "status", { ...detail, text });
    return { notice: text, ownerHome: true };
  }
  const ran = await runWith(ctx, entry, args, OWNER, eligible, runSignal, { reason, text, audited: "credentials.owner-write", ownerApproved: true });
  if (!ran || ran === "unavailable") return { decision: "deny" as const, message: `无法在${owner}的环境中执行这条命令` };
  const outcome = ran.aborted ? {} : await credentialOutcome(app, OWNER, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
  return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" ") };
}

/**
 * Run on the login chosen at the gate. Card approval covers this exact call regardless of sharing.
 * Guest queries using a shared login have no approval and are already audited at the gate.
 */
export async function approvedExecution(ctx: ToolContext, entry: Entry, args: string[], holder: string, live: () => boolean, runSignal: AbortSignal, cwd = "", guestLoan?: string) {
  const { app, runId } = ctx, { method, command } = entry, name = guestLoan ? "出借人" : nameForOthers(app, holder);
  if (!runId) return { decision: "deny" as const, message: "这条命令不在运行里，没有执行" };
  const requester = beneficiaryFor(ctx);
  const guest = ctx.role === "guest" || ctx.commandHomeUser === null;
  const operation = command.describe && (holder !== requester || guestLoan || guest)
    ? await describeCall(app, entry, { command: command.name, argv: args, cwd, member: requester, runId }) : null;
  if (operation?.lendable === false && (holder !== requester && !guestLoan || operation.dynamic)) return { decision: "deny" as const, message: "插件判定这次调用不能借用别人的登录，没有执行。" };
  if (operation?.dynamic && (guestLoan || operation.effect === "read")) {
    const proof = await dynamicReadPermission(app, entry, operation, { requester, runId, holder, args });
    if (proof === "denied" || (guest || guestLoan) && proof !== "granted")
      return { decision: "deny" as const, message: "未能用这份登录核实本次读取权限，这条命令没有执行。" };
  }
  const display = [command.name, ...commandWords(args)].join(" ");
  const eligible = () => live() && !method.signal.aborted && (holder === OWNER || activeUser(findUser(app, holder))) &&
    (!operation?.dynamic || !operation.resource || knownAccess(app, method.kind, operation.resource, holder, true)?.allowed !== 0) &&
    (holder === OWNER ? availableLogin(app, OWNER, method.kind) : usableCredential(app, holder, method.kind));
  const reason = guestLoan ?? `按 ${name} 在群里的批准，用 ${name} 的登录执行`;
  const ran = await runWith({ ...ctx, userId: requester, runId, commandCwd: cwd, operation }, entry, args, holder, eligible, runSignal,
    guestLoan ? undefined : { reason, text: `${reason} ${display}。`, audited: "credentials.command", ownerApproved: holder === OWNER, holderApproved: true });
  if (ran === "unavailable") return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这条命令没有执行` };
  if (!ran) return { decision: "deny" as const, message: `无法用${name}的${method.name}运行这条命令，没有执行` };
  if (ran.aborted) return { decision: "allow" as const, execution: ran.execution, notice: reason };
  const result: { reason?: string; applyUrl?: string | null; notice?: string } =
    await credentialOutcome(app, holder, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
  const failed = result.reason && OUTCOME_TEXT[result.reason];
  return { decision: "allow" as const, execution: ran.execution, notice: reason + (failed ? `；${name}的登录${failed}${result.applyUrl ? "，可前往 " + result.applyUrl : ""}` : "") +
    (result.reason === "failed" && result.notice ? "；" + result.notice : "") };
}

const OUTCOME_TEXT: Record<string, string> = { denied: "没有这个资源的权限", expired: "登录已过期", unauthenticated: "需要重新登录" };

/** A borrowed-AI run (borrowedAiLogin) without an executor whose requester has a usable login: the command runs with it, nothing else. */
async function requesterExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal) {
  const { app, runId, userId: requester } = ctx, { method, command } = entry, name = userName(app, requester);
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && borrowedAiLogin(ctx) &&
    usableCredential(app, requester, method.kind);
  const ran = await runWith(ctx, entry, args, requester, eligible, runSignal, { reason: "这一轮的 AI 借用本人的登录，命令用发起人自己的登录",
    text: `这一轮的 AI 借用${nameForOthers(app, OWNER)}的登录；${display} 用${name}自己的${method.name}运行。`, audited: "credentials.command" });
  if (ran === "unavailable") return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这条命令没有执行` };
  if (!ran) return { decision: "deny" as const, message: `无法用${name}自己的${method.name}运行这条命令` };
  if (ran.aborted) return { execution: ran.execution };
  const result = await credentialOutcome(app, requester, runId, { command: command.name, args, code: ran.execution.code, output: ran.output });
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
function askForLogin(ctx: Caller, entry: Entry, display: string) {
  const { app, runId, userId: requester } = ctx, { method } = entry, name = userName(app, requester);
  if (credentialRefreshPending(requester, method, credentialHold(app, requester, method.kind)))
    return `${name}的${method.name}正在自动续签，这条命令没有执行；不要让对方重新登录，稍后原样重试`;
  const waits = canStartLogin(app, requester, method) && waitForCredential(app, requester, method.kind, runId, requester);
  if (waits) {
    startCredentialLogin(app, requester, method.kind, `运行 ${display} 要用你自己的${method.name}，你还没有在 omem 里授权${method.name}。`)
      .catch(() => { /* Reported to them by the login itself. */ });
    return `${name}没有可用的${method.name}登录，这条命令没有执行。已把登录链接发给${name}，授权完成后这段对话会自动接着做；` +
      "不要自己发起登录，也不要为等授权设唤醒或轮询，先把这次没做成的告诉对方";
  }
  inviteCredential(app, requester, method, "none", { command: display, applyUrl: null, covered: false });
  return `${name}没有可用的${method.name}登录，这条命令没有执行，已提醒${name}授权`;
}

/**
 * A rule's run that switched to a member who agreed (rules/run-as.ts, act_as): a declared command runs
 * on that member's login in their account sandbox, whatever it does — they agreed to this rule using
 * their identity. Never falls back to the owner's login: without theirs it is refused and they are asked
 * to log in (the run goes on once they do, credential-wait.ts).
 */
export async function memberExecution(ctx: RunCaller, entry: Entry, args: string[], member: string, ruleId: string,
  live: () => boolean, runSignal: AbortSignal, stillConsented: () => boolean) {
  const { app, runId } = ctx, { method, command } = entry, name = userName(app, member);
  const display = [command.name, ...commandWords(args)].join(" ");
  if (!sandboxSupport().ok) return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这次跳过他` };
  if (!usableCredential(app, member, method.kind)) {
    if (credentialRefreshPending(member, method, credentialHold(app, member, method.kind)))
      return { decision: "deny" as const, message: `${name}的${method.name}正在自动续签；这次跳过他` };
    inviteCredential(app, member, method, "none", { command: display, applyUrl: null, covered: false });
    return { decision: "deny" as const, message: `${name}没有可用的${method.name}登录，已提醒他授权；这次跳过他` };
  }
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, member)) && stillConsented();
  const ran = await runWith({ ...ctx, userId: beneficiaryFor(ctx) }, entry, args, member, eligible, runSignal,
    { reason: `规则以${name}的身份运行（他已同意）`, text: `以${name}的${method.name}运行 ${display}。`, audited: "credentials.command" });
  if (!ran || ran === "unavailable") return { decision: "deny" as const, message: `无法在${name}的环境中执行这条命令` };
  let notice: string | undefined;
  if (!ran.aborted) {
    const result = await credentialOutcome(app, member, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, true, true);
    notice = result.notice;
  }
  audit(app, member, "rule.run-as.command", ruleId, { runId, command: command.name, argsHash: digest(args) });
  return { decision: "allow" as const, execution: ran.execution, notice };
}

/** Only a concrete resource with a live precheck can enter the shared path. */
function readResource(entry: Entry, args: string[], checked: Awaited<ReturnType<typeof readOnlyCall>>) {
  if (!entry.method.signal.aborted && entry.method.precheck && checked.read && checked.operation?.lendable !== false && (checked.declared || checked.operation))
    return callResource(entry.command, args, checked.operation);
}

export async function lendResource(ctx: ToolContext & { commandCwd?: string; operation?: DescribedOperation | null }, entry: Entry, args: string[], cwd = ctx.commandCwd ?? "") {
  return readResource(entry, args, await readOnlyCall(ctx, entry, args, cwd, false));
}

export async function readOnlyCall(ctx: ToolContext & { operation?: DescribedOperation | null }, entry: Entry, args: string[], cwd = "", legacy = beneficiaryFor(ctx) !== OWNER) {
  const call = { command: entry.command.name, argv: args, cwd, member: beneficiaryFor(ctx), runId: ctx.runId };
  const operation = ctx.operation === undefined ? await describeCall(ctx.app, entry, call) : ctx.operation;
  return { ...await credentialReadOnly(ctx.app, entry, call, operation, legacy), operation };
}

/**
 * The agent read why a credential command of this run failed (report_command_trouble, credential-report.ts) where
 * the plugin's outcomes recognized nothing. The host does what it does when the outcomes say so for that execution:
 * credentialOutcome with the agent's verdict (expire the login and start it or remind, record the denial with the
 * apply link, mark a member's denied write for the owner's approval), then, for a member's read on his own login,
 * the owner fallback (fallbackExecution, as if his login had just answered so) or, without it, the lending retry the
 * command wrapper would ask for (retryDenied). On someone else's login (a fallback or a loan) only the denial is
 * recorded for that holder and the apply link sent to the requester: a borrower's run never expires a lender's login.
 */
export async function reportedFailure(ctx: ToolContext & { runId: string }, entry: Entry, args: string[], trouble: CommandTrouble,
  executed: { holder: string; command: string; cwd?: string; code: number; output: string; remind: boolean; onBehalf: boolean; at: number }, live: () => boolean, runSignal: AbortSignal, accepted: () => void) {
  const { app, runId } = ctx, requester = beneficiaryFor(ctx), { method, command } = entry;
  const own = executed.holder === requester && !executed.onBehalf, member = requester !== OWNER && !actingAs(runId);
  const checked = await readOnlyCall(ctx, entry, args, executed.cwd);
  const readOnly = checked.read;
  const display = [command.name, ...(readOnly && checked.declared ? checked.declared.subcommand ?? [] : commandWords(args))].join(" ");
  const lendable = trouble.reason === "denied" && app.config.credentials.lending !== "off" && !!readResource(entry, args, checked) && !actingAs(runId);
  // A rule's run as a member who agreed (act_as) never falls back or lends: his own login's outcome only.
  const path = executed.onBehalf ? "none" : !own ? "others" : member && readOnly && checked.operation?.lendable !== false && ownerFallback(app, ctx, ownerSaid(app, runId, requester)) ? "fallback"
    : member && lendable && (reportable(ctx) || borrowedAiLogin(ctx)) ? "lend" : requester === OWNER && lendable ? "again" : "none";
  // The fallback reminds him itself (with the owner's answer in the same message), as when it runs his login.
  const outcome = await credentialOutcome(app, executed.holder, runId, { command: executed.command, args, code: executed.code, output: executed.output },
    path === "fallback" ? false : executed.remind, executed.onBehalf, trouble, executed.at);
  if (outcome.reason === "failed") return { outcome, holder: executed.holder };
  accepted();
  const caller: Caller = { ...ctx, userId: requester, runId, commandCwd: executed.cwd, operation: checked.operation };
  let follow: { execution?: Execution; notice?: string; message?: string } | undefined;
  if (path === "fallback") follow = await fallbackExecution(caller, entry, args, display, live, runSignal, true, trouble);
  else if (path === "lend") {
    // What the command wrapper asks for after a denial it was told about (retryDenied): lending only, never his login again.
    const loan = await credentialExecution(caller, entry, args, live, runSignal, false, executed.cwd, true);
    follow = loan && !("executor" in loan) ? loan : undefined;
  }
  else if (path === "again") follow = { notice: "需要继续查时，可原样再运行一次；omem 会按设置尝试借用有权限的登录。" };
  else if (path === "others" && trouble.reason === "denied" && trouble.applyUrl && requester !== OWNER)
    inviteCredential(app, requester, method, "denied", { command: display, applyUrl: trouble.applyUrl, covered: false,
      ownerDenied: executed.holder === OWNER, loggedIn: usableCredential(app, requester, method.kind) });
  return { outcome, follow, holder: executed.holder };
}

function collectCredentialFacts(ctx: Caller, entry: Entry, args: string[], checked: Awaited<ReturnType<typeof readOnlyCall>>,
  executor: boolean, retryDenied: boolean, retryUnknown: boolean): CredentialCallFacts {
  const { app, runId, userId: requester } = ctx, { method, command } = entry;
  const lendable = checked.operation?.lendable !== false;
  return {
    caller: ctx.role === "guest" ? "guest" : requester === OWNER ? "owner" : "member",
    readOnly: checked.read, lendable,
    resource: !retryUnknown && checked.read && lendable && method.precheck ? callResource(command, args, checked.operation) ?? "" : "",
    hasPrecheck: !!method.precheck, declaredRead: !!(checked.declared || checked.operation), pluginActive: !method.signal.aborted,
    ownerSaid: !retryUnknown && ownerSaid(app, runId, requester),
    borrowedAi: borrowedAiLogin(ctx), reportsOutcomes: reportable(ctx),
    deniedWrite: !retryUnknown && lendable && !(checked.operation?.dynamic && checked.read) && requester !== OWNER && deniedWrite(requester, method.kind, args),
    ownerApproval: "unchecked",
    fallbackContext: ownerFallback(app, ctx, true),
    ownerFallbackEnabled: app.config.credentials.ownerFallback, lending: app.config.credentials.lending,
    ownLogin: "unchecked", knownDenied: false,
    retryDenied, retryUnknown, executor, hasSandbox: !!ctx.commandSandbox,
  };
}

/** Called only after the command gate allows the original argv in this run. */
export async function credentialExecution(ctx: ToolContext, entry: Entry, args: string[], live: () => boolean, runSignal: AbortSignal, executor = false, cwd = "", retryDenied = false, retryUnknown = false) {
  const { app, runId } = ctx, requester = beneficiaryFor(ctx);
  const { method, command } = entry, { kind } = method;
  if (!runId || !live() || !activeUser(findUser(app, requester))) return;
  const checked = await readOnlyCall(ctx, entry, args, cwd);
  const caller: Caller = { ...ctx, userId: requester, runId, commandCwd: cwd, operation: checked.operation };
  const facts = collectCredentialFacts(caller, entry, args, checked, executor, retryDenied, retryUnknown);
  const fullDisplay = [command.name, ...commandWords(args)].join(" ");
  const display = checked.read && checked.declared ? [command.name, ...checked.declared.subcommand ?? []].join(" ") : fullDisplay;
  // A wrapper without an executor cannot receive credentials. Collect this read in the host
  // instead, using the same isolated directory and output handoff as a loan.
  if (facts.caller === "owner" && command.ownerCommandEnv && checked.read && facts.lendable && !executor && !ctx.commandSandbox &&
      !retryDenied && !retryUnknown && reportable(ctx) && ctx.commandHomeUser === requester && !actingAs(runId)) {
    let message = "无法用当前账号在隔离目录执行这条查询";
    const ran = await runWith({ ...caller, onOwnerSetupFailure: () => { message = OWNER_COMMAND_SETUP_FAILED; } }, entry, args, requester, live, runSignal);
    if (!ran || ran === "unavailable") return { decision: "deny" as const, message };
    if (ran.aborted) return { execution: ran.execution };
    const result = await credentialOutcome(app, requester, runId, { command: command.name, args, code: ran.execution.code, output: ran.output });
    return { execution: ran.execution, notice: result.notice };
  }
  let applyUrl: string | null | undefined;
  for (;;) {
    const route = routeCredentialCall(facts);
    switch (route.kind) {
      case "unhandled":
        return;
      case "retry-unknown": {
        const state = retries(app, runId), key = retryKey(entry, args), prior = state.pending.get(key);
        state.pending.delete(key);
        if (!prior) return { decision: "deny" as const, message: "没有这条命令待重查的结果" };
        return unknownOwnerRun(caller, entry, args, fullDisplay, prior, live, runSignal);
      }
      case "deny":
        return { decision: "deny" as const, message: route.reason === "lending-changed"
          ? "出借条件已变化，这次没有用别人的登录执行" : "这次没有用别人的登录执行" };
      case "take-owner-approval":
        facts.ownerApproval = takeOwnerLent(runId, args) ? "granted" : "missing";
        continue;
      case "owner-write":
        return ownerWriteExecution(caller, entry, args, fullDisplay, live, runSignal, executor, route.approved);
      case "check-login": {
        const scope = route.accessResource || (facts.ownerSaid && checked.operation?.dynamic ? checked.operation.resource : undefined);
        if (scope && (facts.lending !== "off" || facts.ownerSaid)) {
          const active = () => live() && !runSignal.aborted && !method.signal.aborted;
          const at = Number(getRun(app, runId).output.accessRecheckAt) || 0;
          const exact = checked.operation?.dynamic ? { name: command.name, args } : undefined;
          await recheckDenied(app, requester, runId, method, scope, requester, at, active, exact);
          const holder = fallbackHolder(caller, entry, active, facts.ownerSaid);
          if (holder) await recheckDenied(app, requester, runId, method, scope, holder, at,
            () => fallbackHolder(caller, entry, active, facts.ownerSaid) === holder, exact);
          if (!active()) return { decision: "deny" as const, message: "运行已停止" };
        }
        facts.ownLogin = availableLogin(app, requester, kind) ? "available" : "missing";
        const access = route.accessResource ? knownAccess(app, kind, route.accessResource, requester, checked.operation?.dynamic) : undefined;
        facts.knownDenied = access?.allowed === 0;
        applyUrl = access?.apply_url;
        continue;
      }
      case "lend-denied": {
        const missing = facts.ownLogin === "missing";
        if (missing) inviteMissingLogin(caller, entry, display);
        const loan = await lendExecution(caller, entry, args, route.resource, display, live, runSignal, { denied: true, applyUrl });
        if (!loan.execution && missing) rememberMissingLogin(caller, entry);
        return loan;
      }
      case "owner-fallback":
        return fallbackExecution(caller, entry, args, display, live, runSignal, executor);
      case "requester-executor":
        return { executor: true as const };
      case "requester-login":
        return requesterExecution(caller, entry, args, display, live, runSignal);
      case "lend-missing": {
        const loginNotice = inviteMissingLogin(caller, entry, display);
        const loan = await lendExecution(caller, entry, args, route.resource, display, live, runSignal, { denied: false });
        if (!loan.execution) rememberMissingLogin(caller, entry);
        if (loan.decision || loan.execution) return loan;
        const notice = [loan.notice, loginNotice].filter(Boolean).join("；");
        return facts.borrowedAi ? { decision: "deny" as const, message: notice } : { ...loan, notice };
      }
      case "ask-for-login":
        return { decision: "deny" as const, message: askForLogin(caller, entry, display) };
    }
  }
}

const sharesWith = (hold: ReturnType<typeof credentialHold>, requester: string) =>
  hold.sharing.scope === "all" || hold.sharing.scope === "members" && hold.sharing.members.includes(requester);

function inviteMissingLogin({ app, userId }: Caller, { method }: Entry, display: string) {
  const hold = credentialHold(app, userId, method.kind);
  if (credentialRefreshPending(userId, method, hold)) return `${method.name}正在自动续签`;
  inviteCredential(app, userId, method, hold.state === "expired" ? "expired" : "none", { command: display, applyUrl: null, covered: false });
  return `发起人没有可用的${method.name}登录，请先授权`;
}

function rememberMissingLogin({ app, userId, runId }: Caller, { method }: Entry) {
  if (!availableLogin(app, userId, method.kind) && canStartLogin(app, userId, method)) waitForCredential(app, userId, method.kind, runId, userId);
}

type Loan = { execution?: Execution; notice?: string; decision?: "deny"; message?: string };
type LendAttempt = { denied: boolean; last?: Execution; applyUrl?: string | null; skip?: string; limit?: number };

/** Prechecks a lending may run to find someone worth asking, besides the holders it then tries. */
const CARD_PRECHECKS = 4;
const lendings = new WeakMap<App, Map<string, Promise<boolean>>>();

/**
 * One lending per run, requester and resource at a time. Calls the agent made in parallel for the same
 * resource wait for the first: when it found nobody, they end with its answer instead of each asking
 * further people; when it lent, they go on (a task-wide yes then needs no second card).
 */
async function lendExecution(ctx: Caller, entry: Entry, args: string[], resource: string, display: string,
  live: () => boolean, runSignal: AbortSignal, attempt: LendAttempt): Promise<Loan> {
  const { app, runId, userId: requester } = ctx, { kind } = entry.method;
  const key = JSON.stringify([runId, requester, kind, resource]);
  const inflight = lendings.get(app) ?? new Map<string, Promise<boolean>>();
  lendings.set(app, inflight);
  for (let prior; (prior = inflight.get(key));) {
    const stopped = new Promise<"stopped">(resolve => runSignal.aborted ? resolve("stopped")
      : runSignal.addEventListener("abort", () => resolve("stopped"), { once: true }));
    const lent = await Promise.race([prior, stopped]);
    if (lent === "stopped") return { execution: attempt.last };
    if (lent) continue;
    const applyUrl = attempt.applyUrl ?? recentApplicationUrl(app, kind, resource);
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
  live: () => boolean, runSignal: AbortSignal, attempt: LendAttempt): Promise<Loan & { lent?: true }> {
  const { app, runId, userId: requester } = ctx;
  const { method, command } = entry, { kind } = method;
  const { denied, last } = attempt, mode = app.config.credentials.lending;
  if (mode === "off") return { execution: last };
  const signal = AbortSignal.any([runSignal, method.signal]);
  const current = () => live() && !signal.aborted && app.config.credentials.lending === mode && activeUser(findUser(app, requester));
  function candidate(id: string) {
    const user = findUser(app, id);
    if (!activeUser(user) || user.kind !== "person" || id === attempt.skip) return;
    if (id === OWNER ? app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed" : !sandboxSupport().ok) return;
    const access = knownAccess(app, kind, resource, id, ctx.operation?.dynamic)?.allowed;
    if (access === 0) return;
    const hold = credentialHold(app, id, kind), shared = sharesWith(hold, requester), ready = availableLogin(app, id, kind, hold);
    if (!shared && !denied && !(mode === "auto" && access === 1)) return;
    if (!ready && (access !== 1 || !canStartLogin(app, id, method))) return;
    return { id, shared, ready };
  }
  const holders = lendingHolders(app, requester, kind, resource, ctx.operation?.dynamic).flatMap(({ id }) => candidate(id) ?? []);
  // The enabled owner fallback keeps the owner's open login first, but an eligible denied read still needs precheck.
  if (ownerFallback(app, ctx)) holders.sort((a, b) => Number(b.id === OWNER && b.shared && b.ready) - Number(a.id === OWNER && a.shared && a.ready));
  let applyUrl = attempt.applyUrl, failure: Execution | undefined, confirmation = "", used = 0, notAsked = 0;
  const budget = { left: CARD_PRECHECKS };
  for (const holder of holders) {
    if (used >= (attempt.limit ?? 2)) break;
    const status = () => {
      if (!current()) return;
      const next = candidate(holder.id);
      if (next && (!holder.shared || next.shared)) return next;
    };
    const card = mode === "confirm" || !holder.shared || !holder.ready;
    const target = denied ? holder.id : requester, dynamic = ctx.operation?.dynamic;
    const eligible = () => !!status()?.ready && knownAccess(app, kind, resource, target, dynamic)?.allowed !== 0;
    if (!status()) continue;
    // For a private login, check the target using an already authorized checker before using or contacting that holder.
    const privateCheck = card && (!dynamic && denied || dynamic && !holder.shared);
    if (privateCheck && !await holderCanRead(ctx, entry, args, resource, holder.id, budget)) { notAsked++; continue; }
    used++;
    let exactApproval = false;
    if (dynamic && ctx.operation) {
      if (!eligible()) continue;
      if (target !== holder.id && holder.shared) {
        const reader = await dynamicReadPermission(app, entry, ctx.operation, { requester, runId, holder: target, checker: holder.id, args });
        if (reader !== "granted") continue;
      }
      const result = await authorizeDynamicRead(app, entry, ctx.operation, { requester, runId, holder: holder.id, args },
        { signal, eligible, card, preverified: !!privateCheck, askUnknown: holder.shared && ctx.role !== "guest" });
      if (!result.allowed) { confirmation = result.message ?? ""; continue; }
      exactApproval = result.once;
    } else if (card) {
      const answer = await confirmCredential(app, runId, requester, holder.id, kind, resource, commandLine(command.name, args), signal,
        holder.ready ? undefined : method, () => !!status());
      if (answer !== true) {
        confirmation = answer === "pending" ? `已有一张借用卡在等${nameForOthers(app, holder.id)}答复`
          : holder.ready ? "持有人没同意" : "持有人没同意或没完成登录";
        continue;
      }
    }
    if (!eligible()) continue;
    if (!dynamic || target !== holder.id && (!holder.shared || exactApproval)) {
      const permission = await checkAccess(app, requester, runId, method, holder.id, target, resource, { name: command.name, args: [...args] }, undefined, dynamic);
      if (permission?.allowed !== true || permission.verifiedRead !== true) {
        applyUrl ??= applicationUrl(permission?.applyUrl);
        continue;
      }
    }
    const reason = exactApproval ? "持有人只批准用自己的账号执行这一次查询" : denied ? "发起人没有这个资源的权限，资源服务已确认出借人有读取权" : "发起人缺少有效登录，资源服务已确认读取权";
    const holderName = requester === OWNER ? userName(app, holder.id) : nameForOthers(app, holder.id);
    const text = `${reason}；这次用${holderName}的${method.name}运行 ${display} 读取 ${resource}。`;
    const ran = await runWith(ctx, entry, args, holder.id, eligible, runSignal, { reason, text, audited: "credentials.command", holderApproved: exactApproval });
    if (!ran || ran === "unavailable") continue;
    if (ran.aborted) return { execution: ran.execution, notice: text };
    const outcome = await credentialOutcome(app, holder.id, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
    if (!outcome.reason || outcome.reason === "failed") return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" "), lent: true };
    applyUrl ??= outcome.applyUrl;
    failure = ran.execution;
  }
  applyUrl ??= recentApplicationUrl(app, kind, resource);
  if (current() && (denied || failure) && applyUrl)
    inviteCredential(app, requester, method, "denied", { command: display, applyUrl, covered: false });
  const link = applyUrl ? `，可前往 ${applyUrl} 申请权限` : "";
  const explanation = denied ? "发起人没有这个资源的权限，未能借到可用的登录" + (notAsked ? `（另有 ${notAsked} 位持有人没查到有这个权限，没有发卡问他们）` : "")
    : failure ? "出借人的登录也没能查到" : "";
  const why = [explanation, confirmation].filter(Boolean).join("；");
  if (last || failure) return { execution: last ?? failure, notice: why + link };
  if (denied || confirmation) return { decision: "deny", message: why + link };
  return { notice: applyUrl ? `可前往 ${applyUrl} 申请权限` : undefined };
}
