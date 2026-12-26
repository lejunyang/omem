import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../../identity/permissions.ts";
import { OWNER } from "../../../core/users.ts";
import { COMMAND_TIMEOUT_SEC } from "../../../core/util.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { localAccount } from "../accounts/accounts.ts";
import { collectedExecution, ISOLATED_CWD_NOTICE } from "../commands/command-executor.ts";
import { MissingCommandEntry, programLookup, relatedEntry, visibleCommands } from "../commands/command-entry.ts";
import { MissingProgram } from "../commands/program-path.ts";
import { gatePaths } from "../commands/command-gate.ts";
import { actingAs } from "../../identity/run-subjects.ts";
import { callResource, credentialOutcome } from "./credential-outcome.ts";
import { MemberInstallViewError, memberInstallView } from "./member-install-view.ts";
import { collectLentOutput } from "./lent-output.ts";
import { commandStateRels } from "./credential-registry.ts";
import { commandLogin } from "./credential-hooks.ts";
import { credentialMemberEnv } from "./credentials.ts";
import { noteOperationFactHit } from "../commands/operation-facts.ts";
import { decide, digest, operationWho } from "../commands/operation-policy.ts";
import { ownRun } from "../run/own-run.ts";
import { addRunEvent } from "../run/runs.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import { type Entry, collect, commandEnv, launchLent, withNotice, type Ran, THROWAWAY_NOTICE, type Caller as RunCaller } from "./process.ts";

export const OWNER_COMMAND_SETUP_FAILED = "这条命令没有启动：omem 未能准备所选账号的命令隔离环境。请检查凭据声明中的目录和文件类型。";
export type Caller = RunCaller & { userId: string; exactHolderApproval?: string; onOwnerSetupFailure?: () => void };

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
  const checkLaunch = async (cwd: string) => {
    if (!await eligible()) throw new Error("出借设置或运行已变化");
    // The requester's own login: the command gate already decided this command for him, an approval included.
    // Or the owner approved this very call on his own login (ownerWriteExecution), or the holder did on a card (approvedExecution).
    const approved = holder === ctx.userId || owner && !!event?.ownerApproved || !!event?.holderApproved || holder === ctx.exactHolderApproval;
    if (!await holderAllows(ctx, entry, args, holder, cwd, approved)) throw new Error("持有人的命令规则需要另行放行");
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
    if (holder !== ctx.userId) await checkLaunch(cwd);
  };
  if (inRunExecutor(ctx, holder)) {
    try {
      const call = { command: command.name, args, cwd: ctx.commandCwd ?? "" };
      const { child, shared } = await collectedExecution(ctx, call, command, method, signal, start);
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
