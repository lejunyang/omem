import type { CommandToolMount } from "../install/command-tool.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../../identity/permissions.ts";
import { commandLoan, loanMessage, managedLoan } from "../../modules/plugins/loans/commands.ts";
import type { ToolContext } from "../../tools/context.ts";
import { confirmCredential } from "./credential-confirm.ts";
import { commandLine } from "../command-gate/policy.ts";
import { shownArgv } from "../commands/command-args.ts";
import { dynamicReadPermission, knownAccess } from "./credential-access.ts";
import { availableLogin, usableCredential } from "./credentials.ts";
import { activeUser, findUser, nameForOthers, OWNER } from "../../../core/users.ts";
import { COMMAND_TIMEOUT_SEC } from "../../../core/util.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { localAccount } from "../accounts/accounts.ts";
import { collectedExecution, ISOLATED_CWD_NOTICE } from "../commands/command-executor.ts";
import { MissingCommandEntry, programLookup, relatedEntry, visibleCommands } from "../commands/command-entry.ts";
import { MissingProgram } from "../commands/program-path.ts";
import { gatePaths } from "../commands/command-gate.ts";
import { actingAs, beneficiaryFor } from "../../identity/run-subjects.ts";
import { callResource, commandWords, credentialOutcome } from "./credential-outcome.ts";
import { MemberInstallViewError, memberInstallView } from "./member-install-view.ts";
import { collectLentOutput } from "./lent-output.ts";
import { commandStateRels } from "./credential-registry.ts";
import { commandLogin } from "./credential-hooks.ts";
import { credentialMemberEnv } from "./credentials.ts";
import { describeCall, noteOperationFactHit } from "../commands/operation-facts.ts";
import { decide, digest, operationWho } from "../commands/operation-policy.ts";
import { ownRun } from "../run/own-run.ts";
import { addRunEvent } from "../run/runs.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import { type Entry, collect, commandEnv, launchLent, withNotice, type Ran, THROWAWAY_NOTICE, type Caller as RunCaller } from "./process.ts";

export const OWNER_COMMAND_SETUP_FAILED = "这条命令没有启动：omem 未能准备所选账号的命令隔离环境。请检查凭据声明中的目录和文件类型。";
export type Caller = RunCaller & { commandTool?: CommandToolMount; userId: string; exactHolderApproval?: string; onOwnerSetupFailure?: () => void };

/** Apply the holder's rules to this command. A precheck never carries a launch approval. */
export async function holderAllows(ctx: Caller, entry: Entry, args: string[], holder: string, cwd = ctx.commandCwd, approved = false) {
  const rule = decide(ctx.app, { kind: "command", executable: entry.command.name, argv: args, cwd }, { ...await operationWho(ctx), member: holder });
  return rule.action === "allow" || rule.action === "log" || (rule.action === "approve" && approved);
}

/**
 * The requester's own login in a sandboxed run: the command runs in the run's executor, as it would when streamed
 * (command-executor.ts), so it sees this turn's /tmp and workspace. Never for someone else's login: a tool may read its
 * settings from a folder the agent can write, so those keep a throwaway directory.
 */
function inRunExecutor(ctx: Caller, holder: string) {
  return holder === ctx.userId && !!ctx.commandSandbox && ctx.actor === "agent" && !ctx.shadow && !ctx.view && !ctx.boardAccess &&
    ctx.role !== "guest" && !actingAs(ctx.runId) && !!sandboxSupport().bwrap;
}

/**
 * Run one declared command with `holder`'s login (the owner's machine login, or a member's account directory): the
 * requester's own in the run's executor when it has one (inRunExecutor), otherwise in a throwaway directory.
 * "unavailable": this machine cannot run it as that holder (no sandbox); undefined: starting it failed.
 */
export async function runWith(ctx: Caller, entry: Entry, args: string[], holder: string, eligible: () => boolean | Promise<boolean>,
  runSignal: AbortSignal, event?: { reason: string; text: string; audited?: string; ownerApproved?: boolean; holderApproved?: boolean; failed?: string }): Promise<Ran | "unavailable" | undefined> {
  const { app, runId } = ctx, { method, command } = entry, owner = holder === OWNER;
  if (!owner && !sandboxSupport().ok) return "unavailable";
  const signal = AbortSignal.any([runSignal, method.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000)]);
  // A second login for a query is private to the requester, including on re-entry after a report.
  if (!ctx.commandTool && command.requiresTool?.([...args])) return;
  const guest = ctx.role === "guest" || ctx.commandHomeUser === null;
  const borrowed = (guest || holder !== ctx.userId) && !actingAs(runId) && event?.audited !== "credentials.owner-write" && ctx.operation?.effect !== "write";
  let once = !!event?.holderApproved || holder === ctx.exactHolderApproval;
  const checkPolicy = async () => borrowed ? commandLoan(ctx, entry, args, ctx.operation) : "allow";
  const decision = await checkPolicy();
  if (decision === "deny") return;
  if (decision === "approve" && !once) {
    // The guest gate is the only place that may ask for a guest. Member fallback uses a one-shot card.
    if (guest || await confirmCredential(app, runId, ctx.userId, holder, method.kind,
      callResource(command, args, ctx.operation) ?? command.name, commandLine(command.name, shownArgv(args)),
      signal, undefined, eligible, { argsHash: digest([command.name, ...args]), unverified: false }) !== true) return;
    once = true;
  }
  const checkLaunch = async (cwd: string) => {
    if (!await eligible()) throw new Error("出借设置或运行已变化");
    // The requester's own login: the command gate already decided this command for him, an approval included.
    // Or the owner approved this very call on his own login (ownerWriteExecution), or the holder did on a card (approvedExecution).
    const approved = holder === ctx.userId || owner && !!event?.ownerApproved || !!event?.holderApproved || holder === ctx.exactHolderApproval;
    if (!await holderAllows(ctx, entry, args, holder, cwd, approved)) throw new Error("持有人的命令规则需要另行放行");
    if (borrowed && managedLoan(app, entry)) {
      const current = await checkPolicy();
      if (current === "deny" || current === "approve" && !once) throw new Error(loanMessage);
    }
  };
  const start = async (cwd: string) => {
    await checkLaunch(cwd);
    if (holder !== ctx.userId && !event?.ownerApproved && !event?.holderApproved) await noteOperationFactHit(app, runId, ctx.operation ?? null);
    // Guest profile calls already have a per-holder audit and run event at the gate.
    if (event && !(event.holderApproved && ctx.role === "guest")) {
      const detail = { runId, holder, command: command.name, argsHash: digest(args), resource: callResource(command, args, ctx.operation) ?? null, reason: event.reason };
      if (event.audited) await audit(app, ctx.userId, event.audited, method.kind, detail);
      await addRunEvent(app, runId, "status", { ...detail, text: event.text, ...(event.failed ? { failed: event.failed } : {}) });
    }
    // Audit and status listeners can outlive a grant. Reuse this call's approval without consuming another one.
    if (holder !== ctx.userId || guest) await checkLaunch(cwd);
  };
  if (ctx.commandTool && (borrowed || !inRunExecutor(ctx, holder))) return;
  if (inRunExecutor(ctx, holder)) {
    try {
      const call = { command: command.name, args, cwd: ctx.commandCwd ?? "" };
      const { child, shared } = await collectedExecution(ctx, call, command, method, signal, start, ctx.commandTool);
      const { execution, output } = await collect(child, signal);
      return { execution: shared ? execution : withNotice(execution, ISOLATED_CWD_NOTICE), output, aborted: signal.aborted };
    } catch (error) {
      if (error instanceof MemberInstallViewError || error instanceof MissingCommandEntry) throw error;
      return;
    }
  }
  const cwd = mkdtempSync(join(tmpdir(), "omem-credential-"));
  try {
    if (!await eligible()) return;
    const login = await commandLogin(app, holder, method, command, args, signal);
    const account = owner ? undefined : { ...await localAccount(app, holder, method.kind), masked: [], env: { ...credentialMemberEnv(app, holder, method), ...login },
      borrowed: { state: commandStateRels(command), dirs: [], installView: memberInstallView(app, holder, command, args) } };
    const profile = { ...catalogProfile({ id: method.kind, name: method.name, command: command.name }), ownAccount: account };
    let ownBox;
    if (owner && app.config.agents.ownSandbox.mode !== "off") {
      try { ownBox = (await ownRun(app, profile, cwd, false, undefined, { kind: null, credentialState: command })).box; }
      catch {
        // An Omem-managed command launch, not an error from the CLI, the model or its own sandbox.
        // Never include a plugin exception, path, args or environment in run history.
        if (!signal.aborted) {
          ctx.onOwnerSetupFailure?.();
          await addRunEvent(app, runId, "status", { stage: "credential-command-setup", text: OWNER_COMMAND_SETUP_FAILED });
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
      if (paths.length || skipped) await addRunEvent(app, runId, "status", {
        text: `代跑命令交回 ${paths.length} 个文件（${bytes} 字节）`,
        lentOutput: { files: paths.length, bytes, skipped },
      });
    }
    return { execution: withNotice(execution, notice), output, aborted };
  } catch (error) {
    if (error instanceof MemberInstallViewError) throw error;
    // A missing executable on the original caller's launch is not a failed login.
    // Never replace the original result with a diagnostic from a different holder.
    if (holder === ctx.userId && error instanceof MissingProgram) {
      const sibling = relatedEntry(command.name, programLookup(commandEnv(owner, gatePaths(app.home).guarded)), await visibleCommands(ctx));
      if (sibling) throw new MissingCommandEntry(command.name, sibling);
    }
    return;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

/** Separate the attempt recorded at launch from the actual command result. No raw arguments,
 * output, links or claims about whether the response contained the requested business data. */
export async function readLoanOutcome(ctx: Caller, entry: Entry, args: string[], holder: string, ran: Ran,
  route: "resource" | "fallback" | "unknown", retryOf?: string) {
  const { app, runId } = ctx, { command, method } = entry;
  const code = ran.execution.code;
  const outcome: Awaited<ReturnType<typeof credentialOutcome>> = ran.aborted ? {} :
    await credentialOutcome(app, holder, runId, { command: command.name, args, cwd: ctx.commandCwd, ...ran.execution, output: ran.output, retryOf, expectedMethod: method }, route === "fallback" && !retryOf);
  const result = ran.aborted ? "aborted" : outcome.reason ?? "ok";
  const state = { ok: "命令执行成功", denied: "资源仍无权访问", expired: "登录已过期", unauthenticated: "未通过认证",
    aborted: "命令中断", failed: "命令执行失败" }[result];
  await addRunEvent(app, runId, "status", { stage: "credential-loan-result", text: `借用登录运行 ${command.name}，${state}（退出码 ${code}）。`,
    loan: { route, result, code, kind: method.kind, holder, command: command.name, argsHash: digest(args) } });
  return outcome;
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
  if ((guest || holder !== requester) && operation?.effect !== "write") {
    const loan = await commandLoan(ctx, entry, args, operation, true);
    if (loan === "deny" || loan === "approve" && guestLoan) return { decision: "deny" as const, message: loanMessage };
  }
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

export const OUTCOME_TEXT: Record<string, string> = { denied: "没有这个资源的权限", expired: "登录已过期", unauthenticated: "需要重新登录" };
