/**
 * Why a command failed, for any command a run executed through omem (report_command_trouble). The host does
 * not trust the agent's reading; it checks what it can check itself:
 *
 * - **no_login / expired / denied** need an execution omem saw end (command-record.ts): a credential plugin's
 *   command (its outcome reported by the wrapper) or any other command the command gate's wrapper ran and saw
 *   fail (`commandFailed`). A credential command goes to its plugin and the credential paths
 *   (credential-report.ts); a login omem manages itself (the owner's lark-cli) is asked for again the way omem
 *   already does; anything else is told to the owner as run trouble.
 * - **sandbox** is answered from the run's sandbox plan (sandbox-access.ts) and, for a network address, from the
 *   operation rules the egress proxy applies; where an existing setting would allow it, the owner is asked
 *   whether to change exactly that setting.
 * - **missing_tool** is answered from the run's PATH as the host sees it.
 *
 * Commands an agent backend's own shell runs outside any wrapper never reach omem: a login or permission
 * report about one is refused with "omem 没看到这条命令的执行".
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { saveConfig } from "../../../core/config.ts";
import { one, run } from "../../../core/db.ts";
import { commandLookup, entryHint, programLookup, relatedEntry, visibleCommands } from "./command-entry.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { createAsk, registerAskHandler } from "../../asks/asks.ts";
import { commandLine } from "./command-gate.ts";
import { loginTroubleHandlers } from "./channel-points.ts";
import { shownArgv } from "./command-args.ts";
import { baseName, clearFailure, executedCommands, failureHint, rememberExecuted, type ExecutedCommand } from "./command-record.ts";
import { borrowedAiLogin, commandWords, credentialCommand, reportable } from "../credentials/credential-outcome.ts";
import { commandRateLimited, commandSucceeded, learnedTrouble, rememberReport } from "../../../loops/improve/command-learning.ts";
import { checkedApplyUrl, KIND_TEXT, LOGIN_KINDS, reportCredentialTrouble } from "../credentials/credential-report.ts";
import { browserRefusalText, refusedBrowserUrl } from "../egress/egress-policy.ts";
import { runDenials } from "../egress/egress-run.ts";
import { currentRules, decide, digest, operationWho, saveOperationRules } from "./operation-policy.ts";
import { canonical, normalizeSandbox, shortPath, under } from "../sandbox/own-sandbox.ts";
import { reportTrouble, type TroubleArea } from "../run/run-trouble.ts";
import { addRunEvent } from "../run/runs.ts";
import { grantAt, pathAccess, sandboxView, writableRoots, type SandboxView } from "../sandbox/sandbox-access.ts";
import { canGrantPath, credentialPath, credentialWrite, grantProblem, offerSandboxGrant } from "../sandbox/sandbox-grants.ts";
import { beneficiaryFor } from "../../identity/run-subjects.ts";
import type { ToolContext } from "../../tools/context.ts";

export const TROUBLE_KINDS = ["no_login", "expired", "denied", "sandbox", "missing_tool"] as const;
export type TroubleReport = {
  command: string; args: string[]; kind: typeof TROUBLE_KINDS[number];
  /** sandbox: the path, network address or program that was blocked; missing_tool: the program not found (default: `command`). */
  target?: string;
  /** sandbox with a path: what was needed. */
  access?: "read" | "write";
  apply_url?: string; resource?: string; why: string;
};

const shown = (command: string, args: string[]) => commandLine(command, shownArgv(args));
/** What omem sees run, for the agent when it reports a command omem did not see. */
const COVERED = "omem 只看得到经它运行的命令：凭据插件登记的命令、命令规则管着的命令，以及在 omem 沙箱里运行的 git、aad 和常见的命令行登录工具（ssh、gh、glab、aws、az、gcloud、kubectl、docker、lark-cli）；Agent 自己的 shell 直接运行的其他命令它看不到";

const eligible = (ctx: ToolContext) => ctx.actor === "agent" && !!ctx.runId && ctx.role !== "guest" && !ctx.shadow && !ctx.view && !ctx.boardAccess && ctx.commandHomeUser !== null;

/**
 * A command the command gate's wrapper ran for this run ended with an exit code that is not 0 (POST
 * /api/command-gate/failed). Recorded for a report; the hint line under the output at most once per run and
 * program. A credential plugin's command is recorded where its outcome is judged instead. An output omem learned
 * from an earlier report (command-learning.ts) is handled as that report was, without one. Exit code 0 comes only
 * when the gate asked for it (`watchOk`, a report waiting for proof): it may prove that report.
 */
export async function commandFailed(ctx: ToolContext, b: { command: string; args: string[]; cwd: string; code: number; output: string }) {
  if (!eligible(ctx)) return {};
  if (credentialCommand(b.command, b.args) && (reportable(ctx) || borrowedAiLogin(ctx))) {
    // A wrapper with no underlying executable has no credential outcome to report.
    const entry = b.code === 127 && relatedEntry(b.command, commandLookup(ctx.commandSandbox), await visibleCommands(ctx));
    return entry ? { notice: entryHint(b.command, entry) } : {};
  }
  const holder = ctx.commandHomeUser ?? OWNER, seen = { plugin: "", program: baseName(b.command), argsHash: digest(b.args), holder, runId: ctx.runId! };
  if (b.code === 0) {
    clearFailure(ctx.runId!, b.command, b.args);
    await commandSucceeded(ctx.app, seen, () => true);
    return {};
  }
  const entry = rememberExecuted(ctx.runId!, { holder, command: b.command, args: b.args, cwd: b.cwd, code: b.code, output: b.output,
    plugin: null, sandbox: !!ctx.commandSandbox, remind: true, onBehalf: false });
  const learned = await learnedTrouble(ctx.app, { ...seen, code: b.code, output: b.output });
  if (learned) {
    const kind = (Object.keys(LOGIN_KINDS) as (keyof typeof LOGIN_KINDS)[]).find(k => LOGIN_KINDS[k] === learned.kind)!;
    const text = await hostLogin(ctx, ctx.runId!, { command: b.command, args: b.args, kind, why: learned.why, ...(learned.applyUrl ? { apply_url: learned.applyUrl } : {}) }, entry, true);
    return { notice: `${learned.notice}\n${text}` };
  }
  if (ctx.tools && !ctx.tools.has("report_command_trouble")) return {};
  const notice = failureHint(ctx.runId!, entry);
  return notice ? { notice } : {};
}

/** A command the gate lets run whose success would prove a report waiting for it (commandFailed with exit code 0). */
export async function watchSuccess(ctx: ToolContext, command: string, args: string[]) {
  if (!eligible(ctx)) return false;
  if (executedCommands(ctx.runId!, command, args).some(e => !e.plugin && !e.reported)) return true;
  return !!await one(ctx.app.db, "select 1 from command_trouble_reports where plugin='' and program=? and args_hash=? and holder=? limit 1",
    baseName(command), digest(args), ctx.commandHomeUser ?? OWNER);
}

function notSeen(runId: string) {
  const recent = executedCommands(runId).slice(0, 5).map(e => `- ${baseName(e.command)}（退出码 ${e.code}，execution_id=${e.executionId}）`);
  return `omem 没看到这条命令的执行：这一轮半小时内没有经 omem 以这组参数运行过它又失败，请核对命令名和执行编号。${COVERED}，没法核对，不会按报告处理` +
    (recent.length ? `。最近运行过的：\n${recent.join("\n")}` : "。");
}

export async function reportCommandTrouble(ctx: ToolContext, input: Omit<TroubleReport, "args"> & { args?: string[]; execution_id?: string }) {
  if (!eligible(ctx)) throw new HttpError(403, "只有 omem 自己的运行能报告它刚运行的命令为什么失败");
  const runId = ctx.runId!;
  if (!input.execution_id && !input.args) throw new HttpError(400, "请填输出里的 execution_id 或运行时的 args");
  const byId = input.execution_id ? executedCommands(runId, input.command).find(e => e.executionId === input.execution_id) : undefined;
  if (input.execution_id && !byId) throw new HttpError(404, "本轮没有这个程序的执行编号，或编号已过期");
  const a: TroubleReport = { ...input, args: input.args ?? byId!.args };
  const [last] = executedCommands(runId, a.command, a.args);
  if (byId && byId !== last) throw new HttpError(409, "执行编号与参数不符，或同一条命令已经重新运行，请以最新结果为准");
  if (last?.reported) throw new HttpError(409, "这次执行已经报告过了；原样再运行一次，omem 会按现在的情况处理");
  if (last && !last.reason && (last.plugin || !last.code))
    throw new HttpError(409, "这次执行成功了，不能报告成失败");
  // Run in a terminal that cannot run the protected commands (no run token there): not a sandbox, not a login.
  if (!last && ctx.tools?.has("run_protected_command")) {
    const { protectedCall, useToolInstead } = await import("../sandbox/protected-run.ts");
    const otherEntry = a.kind === "missing_tool" && (!a.target || a.target === a.command) &&
      relatedEntry(a.command, commandLookup(ctx.commandSandbox), await visibleCommands(ctx));
    if (!otherEntry && protectedCall(ctx, a.command, a.args)) return useToolInstead([a.command, ...a.args].join(" "));
  }
  if (a.kind === "sandbox") return sandboxReport(ctx, runId, a, last);
  if (a.kind === "missing_tool") return missingTool(ctx, runId, a, last);
  if (!last) throw new HttpError(404, notSeen(runId));
  if (commandRateLimited(last.output)) return "这次命令遇到服务限流，请稍后重试。没有更改登录或权限记录。";
  if (last.loginBlocked || last.code === 0 && last.reason === "failed" && !last.failedEnvelope)
    return "这次执行已有明确诊断，不能根据报告切换账号或改动登录状态。请按原始报错处理。";
  const report = { ...a, kind: a.kind };
  if (last.plugin) {
    const entry = credentialCommand(last.command, last.args);
    if (!entry || entry.method.kind !== last.plugin) throw new HttpError(409, "登记这条命令的凭据插件已经停用，omem 处理不了它的登录");
    return reportCredentialTrouble({ ...ctx, runId }, report, last, entry);
  }
  return hostLogin(ctx, runId, report, last);
}

/** How each common command-line tool logs in again, for the owner (none of these logins can be started by omem). */
const LOGIN_COMMANDS: Record<string, string> = {
  gh: "gh auth login", glab: "glab auth login", aws: "aws sso login 或 aws configure", az: "az login", gcloud: "gcloud auth login",
  docker: "docker login", "lark-cli": "lark-cli auth login", git: "检查 git 远端用的 ssh 密钥或凭据（git credential）", ssh: "检查 ~/.ssh 里的密钥", scp: "检查 ~/.ssh 里的密钥", sftp: "检查 ~/.ssh 里的密钥",
  kubectl: "按集群的方式更新 ~/.kube/config",
};

async function troubleFor(app: App, runId: string, area: TroubleArea, program: string, line: string, command: string, hint?: string) {
  await reportTrouble(app, runId, { area, signature: `${area}:${program}`, line: truncate(line, 300), command: truncate(command, 160), ...(hint ? { hint } : {}) });
}

/** no_login / expired / denied on a command no credential plugin owns; `learned`: recognized from an earlier report, not reported now. */
async function hostLogin(ctx: ToolContext, runId: string, a: TroubleReport & { kind: keyof typeof LOGIN_KINDS }, last: ExecutedCommand, learned = false) {
  const { app } = ctx;
  const reason = LOGIN_KINDS[a.kind], program = baseName(last.command), line = shown(last.command, last.args);
  const { applyUrl, dropped } = checkedApplyUrl(a, last.output, reason);
  last.reported = true;
  if (!learned) {
    await addRunEvent(app, runId, "status", { text: `Agent 报告 ${truncate(line, 160)} ${KIND_TEXT[reason]}：${a.why}`.slice(0, 600),
      commandTrouble: { program, holder: last.holder, reason, applyUrl, resource: a.resource ?? null } });
    // Only a login can be proved here (the same command succeeding later); a refusal has no other login to try.
    if (reason !== "denied") await rememberReport(app, { plugin: "", program, words: commandWords(last.args, 4).join(" "), kind: reason, argsHash: last.key,
      holder: last.holder, runId, output: last.output, why: a.why });
  }
  const out: string[] = [];
  if (reason !== "denied" && program === "lark-cli" && last.holder === OWNER) {
    // omem's own Feishu reads use the same login: ask for it again as they do (lark-auth.ts watchOwnerLogin).
    const done = await loginTroubleHandlers().find(handler => handler.command === program)?.loginGone(app, last.holder);
    if (done) return [`已按 lark-cli ${KIND_TEXT[reason]}处理：${done}`, dropped].filter(Boolean).join("\n");
  }
  if (reason === "denied") {
    await troubleFor(app, runId, "denied", program, `${a.why}${applyUrl ? `（申请链接：${applyUrl}）` : ""}`, line);
    out.push(`${program} 报没有权限。它不归凭据插件管，omem 没法换别人的登录重查或替他申请；已记给本人。`,
      applyUrl ? `申请链接：${applyUrl}，告诉对方去申请。` : "把没查到的和输出里说的申请办法告诉对方。");
  } else {
    const how = LOGIN_COMMANDS[program];
    await troubleFor(app, runId, "login", program, `${KIND_TEXT[reason]}：${a.why}${how ? `；重新登录：${how}` : ""}`, line);
    out.push(`omem 管不了 ${program} 的登录，没有替它发起登录；已记给本人${how ? `（重新登录：${how}，在${last.sandbox ? "这一轮所用账号的环境" : "运行 omem 的机器"}上做）` : ""}。`,
      "不要自己发起登录；先把这次没做成的告诉对方。");
  }
  if (dropped) out.push(dropped);
  return out.join("\n");
}

/** How omem installs the programs it knows (core/tools.ts OSDK_TOOLS, `omem setup`). */
const INSTALL: Record<string, string> = {
  aad: "omem setup desktop", ffmpeg: "omem setup ffmpeg", ffprobe: "omem setup ffmpeg", uv: "omem setup documents", uvx: "omem setup documents",
  "llama-server": "osdk install conda:llama.cpp",
};

const INSTALL_LINE = /\b(?:npm|pnpm|yarn|bun|pip3?|uv|brew|cargo|gem)\s+(?:global\s+add|pip\s+install|tool\s+install|install|add|i)\b[\w@./+=~^ -]{1,120}/g;
/** The install line a failed command printed for what it lacks ("Run: npm install -g sample-lib@2"): a package it loads, not a program on PATH. */
function printedInstall(output: string, wanted: string) {
  const names = (word: string) => [word, word.replace(/(?<=.)@[^/]*$/, "")].flatMap(w => [w, w.split("/").at(-1)]);
  for (const [line] of output.matchAll(INSTALL_LINE)) {
    const words = line.trim().split(/\s+/), at = words.findIndex(w => names(w).includes(wanted));
    if (at > 0) return words.slice(0, at + 1).join(" ");
  }
  return null;
}

async function missingTool(ctx: ToolContext, runId: string, a: TroubleReport, last?: ExecutedCommand) {
  const { app } = ctx;
  const program = (a.target ?? a.command).trim().split(/[\\/]/).pop() ?? "";
  if (!/^[A-Za-z0-9][\w.+-]{0,99}$/.test(program)) throw new HttpError(400, "missing_tool 的 target 写找不到的那个程序名（不带路径）");
  if (last) last.reported = true;
  const seen = last ? "" : "omem 没看到这条命令的执行；下面是 omem 按这一轮的 PATH 查的，不是按你的报告。\n";
  const protectedProgram = program === baseName(a.command) && credentialCommand(program, a.args);
  const find = protectedProgram ? commandLookup(ctx.commandSandbox) : programLookup(ctx.commandSandbox?.profile.env);
  const found = find(program);
  if (found === undefined) return seen + `执行器无法确认 ${program} 的实际入口。请核对服务的 PATH 和版本管理器，不要自行安装或换账号。`;
  const view = sandboxView(ctx.commandSandbox);
  if (found && view) {
    const got = pathAccess(view, found);
    if (got.access === "hidden" || got.access === "absent")
      return seen + await blockedPath(ctx, runId, view, { ...a, kind: "sandbox", target: found, access: "read" }, got, program);
  }
  await addRunEvent(app, runId, "status", { text: `Agent 报告找不到 ${program}：${a.why}`.slice(0, 600), commandTrouble: { program, reason: "missing_tool", found: found ?? null } });
  if (found) return seen + `omem 检查的 PATH 上有 ${program}（${shortPath(found)}）。实际执行的 shell 可能用了不同的 PATH。若换目录后才报错，保留原来的启动目录，在同一条命令里先 cd 到可写目录，再按原命令名重试。不要直接执行上面的路径。`;
  // A missing dependency of another program still needs fixing, even when the dependency has a sibling.
  const entry = program === baseName(a.command) && relatedEntry(program, find, await visibleCommands(ctx));
  if (entry) return seen + entryHint(program, entry);
  const install = INSTALL[program];
  const printed = !install && last ? printedInstall(last.output, program) : null;
  if (printed) {
    await troubleFor(app, runId, "missing-tool", program, `缺 ${program}；命令自己给的装法：${printed}（${a.why}）`, shown(last!.command, last!.args),
      "这条命令已经装好，缺的是它要用的一个包。用得上这项功能就在运行 omem 的机器上照下面的装法装；不需要就不用管。");
    return `${program} 是这条命令要用的包，不是 PATH 上的程序。命令自己给的装法是 \`${printed}\`；装不装由本人定，已告诉本人，不要自己装。这一轮先换不需要它的办法，或告诉对方缺这个包。`;
  }
  await troubleFor(app, runId, "missing-tool", program, `找不到 ${program}${install ? `；安装：${install}` : ""}（${a.why}）`, last ? shown(last.command, last.args) : program);
  return seen + `这台机器上这一轮的 PATH 里没有 ${program}。` +
    (install ? `omem 知道怎么装：在运行 omem 的机器上执行 \`${install}\`；已告诉本人。` : "omem 不知道怎么装它；已记给本人。") +
    "这一轮先换别的办法，或告诉对方缺这个程序。";
}

/** A host name from what the agent wrote (`host`, `host:port`, or a URL). */
function hostOf(target: string) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) { try { return new URL(target).hostname; } catch { return null; } }
  const m = /^\[?([a-z0-9.-]+|[0-9a-f:]+)\]?(?::\d+)?$/i.exec(target);
  return m && (m[1]!.includes(".") || m[1]!.includes(":") || m[1] === "localhost") ? m[1]!.toLowerCase() : null;
}

const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|::1|localhost)$/i;
/**
 * A loopback address refused with EPERM / EACCES (the command gate's wrapper reaching omem: "连不上 omem：connect
 * EPERM 127.0.0.1:<port>"): the backend's own command sandbox, which keeps its mode inside omem's for member and
 * borrowed-login runs (own-sandbox.ts runAccess), allows no network at all. Neither omem's sandbox nor its proxy
 * refuses a connection that way. The address, or null.
 */
function loopbackRefused(a: TroubleReport, last: ExecutedCommand | undefined, host: string | null) {
  const text = `${a.why}\n${a.target ?? ""}\n${last?.output ?? ""}`;
  if (!/\b(?:EPERM|EACCES)\b/.test(text)) return null;
  if (host && LOOPBACK.test(host)) return host;
  return /\bconnect (?:EPERM|EACCES) (127(?:\.\d{1,3}){3}|::1)\b/.exec(text)?.[1] ?? null;
}

/**
 * A browser of this run (aad, its browser.mjs): it runs in the desktop executor, every request through the
 * executor's proxy whatever the agent's own network is. Answered from what that proxy refused in this run;
 * Chrome's own error page (chrome-error://) stands for the host it refused last.
 */
async function browserHost(ctx: ToolContext, runId: string, target: string, host: string | null) {
  const errorPage = /^chrome-error:/i.test(target);
  const name = errorPage ? null : host;
  const denials = await runDenials(ctx.app, runId, { source: "executor" });
  const denial = name ? denials.find(d => d.name === name) : denials[0];
  const head = "这一轮的浏览器开在桌面执行器里，它的每个请求都经过这一轮的出网代理，和 Agent 自己的网络设置无关。";
  if (denial) return head + (errorPage ? `chrome-error:// 是 Chrome 自己的错误页；代理最近拒绝的是 ${denial.name}。` : "") +
    `代理确实拒绝了 ${denial.name}（${denial.reason}）。\n${await browserRefusalText(ctx.app, denial.member, denial.name, denial)}把这件事和该找谁告诉对方。`;
  if (!name) return head + "这一轮的代理没有拒绝过浏览器的请求；chrome-error:// 只是 Chrome 的错误页，报告里写原来要打开的网址或主机。omem 没有按沙箱问题处理。";
  const would = await refusedBrowserUrl(ctx, `https://${name.includes(":") ? `[${name}]` : name}/`);
  if (would) return head + "这一轮的代理还没拒绝过它，但按现在的规则会拒绝。\n" + would;
  return head + `这一轮的代理没有拒绝过 ${name}。挡住它的不是 omem：看看网址、证书、站点本身或网络；omem 没有按沙箱问题处理。`;
}

async function sandboxReport(ctx: ToolContext, runId: string, a: TroubleReport, last?: ExecutedCommand) {
  const { app } = ctx;
  const target = (a.target ?? "").trim();
  if (!target) throw new HttpError(400, "kind 为 sandbox 时 target 写被挡住的路径、网络地址或程序");
  if (last) last.reported = true;
  const seen = last ? "" : "omem 没看到这条命令的执行；下面是 omem 按这一轮的沙箱设置查的，不是按你的报告。\n";
  const program = baseName(a.command);
  const view = sandboxView(ctx.commandSandbox);
  await addRunEvent(app, runId, "status", { text: `Agent 报告 ${program} 被沙箱挡住：${target}；${a.why}`.slice(0, 600), commandTrouble: { program, reason: "sandbox", target } });
  const isPath = target.startsWith("/") || target.startsWith("~");
  if (isPath && (credentialPath(target) || credentialWrite(a.why) || credentialWrite(last?.output ?? ""))) {
    // An unverified report can only prevent a grant. Check a login only for a matching
    // failed command on the requester's own credential, never a borrowed one.
    const entry = last?.plugin && credentialCommand(last.command, last.args);
    let result = "";
    if (last && entry && entry.method.kind === last.plugin && entry.method.check && last.holder === beneficiaryFor(ctx)
      && last.code !== 0 && credentialWrite(last.output) && (!last.reason || last.reason === "failed")) {
      const { checkCredential } = await import("../credentials/credentials.ts");
      let checked: string | undefined;
      await checkCredential(app, last.holder, entry.method.kind, { timeoutMs: 3000, remind: false, onChecked: state => { checked = state; } }).catch(() => {});
      if (checked) result = checked === "logged-in" ? "凭据插件检查通过，请检查命令声明的可写状态目录。" : "凭据插件检查发现登录缺失或过期，请在账号页检查登录。";
    }
    const advice = result || "请在账号页检查登录，并核对凭据插件为这条命令声明的状态目录。";
    await troubleFor(app, runId, "sandbox", program, `${program} 访问凭据文件受阻。${advice}`, program);
    return seen + "凭据由凭据插件管理，不申请挂载文件或上级目录。不要自行发起登录或重跑命令。" + advice;
  }
  const host = isPath ? null : hostOf(target);
  const loopback = loopbackRefused(a, last, host);
  if (loopback) return seen + `连不上的是这台机器上的 omem（${loopback}），报的是 EPERM / EACCES：挡住它的是 Agent 后端自己的命令沙箱（它的工作区写入模式不让命令联网，连本机也不行），不是 omem 的沙箱或出网规则。` +
    "按后端的办法为这条命令申请提权（在后端沙箱外运行），批准后原样重试同一条命令；不要改命令、换地址，也不要绕开 omem 的命令入口。";
  const browser = program === "aad" || /^chrome-error:/i.test(target) || a.args.some(arg => /(?:^|[\\/])browser\.mjs$/.test(arg));
  if (!isPath && browser && ctx.commandSandbox) return seen + await browserHost(ctx, runId, target, host);
  if (!view) {
    await troubleFor(app, runId, "backend-sandbox", program, `${target}：${a.why}`, last ? shown(last.command, last.args) : program);
    return seen + "这一轮的命令不在 omem 的沙箱里，omem 没有挡它。挡住的多半是 Agent 后端自己的沙箱（通常只让写工作目录）：把要写的文件放进工作目录或 /tmp，或者先做别的；已记给本人。";
  }
  if (isPath) {
    const got = pathAccess(view, target);
    const need = a.access ?? "read";
    const allowed = need === "write" ? ["rw", "tmp", "layer"].includes(got.access) : !["hidden", "absent"].includes(got.access);
    if (allowed) {
      const expanded = target.startsWith("~") ? join(view.home, target.slice(1)) : target;
      const grant = grantAt(view, expanded);
      return seen + `omem 的沙箱允许${need === "write" ? "写" : "读"} ${target}（${describe(got)}${grant ? "，这是本人授权的目录" : ""}）。挡住它的不是 omem 的沙箱：看看路径存不存在、文件本身的权限，或者 Agent 后端自己的沙箱。omem 没有按沙箱问题处理。`;
    }
    return seen + await blockedPath(ctx, runId, view, a, got, program);
  }
  if (host) return seen + await blockedHost(ctx, runId, view, host, program);
  // A program name: whether the run's PATH has it and the sandbox shows it.
  return (await missingTool(ctx, runId, { ...a, kind: "missing_tool", target }, undefined)).replace(/^omem 没看到这条命令的执行[^\n]*\n/, seen);
}

function describe(got: ReturnType<typeof pathAccess>) {
  return got.access === "rw" ? `可写，挂载在 ${shortPath(got.by)}` : got.access === "tmp" ? "这一轮私有的 /tmp，可写；看不到主机自己的 /tmp"
    : got.access === "layer" ? "HOME 有本轮的写入层，写得进去但不落到真实目录" : got.access === "ro" ? `只读${got.by === "/" ? "" : `，挂载在 ${shortPath(got.by)}`}`
    : got.access === "absent" ? "沙箱里没有挂这个位置" : "沙箱里是隐藏的（空目录）";
}

async function blockedPath(ctx: ToolContext, runId: string, view: SandboxView, a: TroubleReport, got: ReturnType<typeof pathAccess>, program: string) {
  const { app } = ctx;
  const target = a.target!, need = a.access ?? "read";
  const head = `omem 的沙箱确实不让${need === "write" ? "写" : "读"} ${target}：${describe(got)}。这一轮可写的地方：${writableRoots(view)}。`;
  if (got.access === "hidden" && got.by === "login")
    return head + "这是登录信息所在的位置，omem 有意不让 Agent 看到；不要绕开。要用这份登录的命令经 omem 运行（凭据插件或命令规则管的命令）。";
  const expanded = target.startsWith("~") ? join(view.home, target.slice(1)) : target;
  const problem = grantProblem(target, a.why) ?? grantProblem(canonical(expanded));
  if (problem) return head + problem;
  if (got.access === "hidden" && view.hiddenBySetting.some(h => canonical(expanded).startsWith(canonical(h))))
    return head + "这是本人在沙箱设置里隐藏的位置（设置 → 安全 → 沙箱），本人定的，不要绕开；需要的话告诉本人。";
  // The one setting that opens a place to a run: the owner's own sandbox lists extra writable folders.
  // This path stays for folders inside the owner's HOME; everywhere else asks for a scoped grant below.
  if (view.kind === "own" && ctx.userId === OWNER) {
    const dir = directoryOf(canonical(expanded));
    let path: string | null = null;
    try { path = normalizeSandbox({ mode: "off", writable: [dir], hidden: [] }, canonical(homedir()), canonical(app.home)).writable[0] ?? null; } catch { /* not a folder that may be opened */ }
    // Only inside HOME: a system folder made writable for agents is not a change to offer in passing.
    if (path && got.access !== "hidden" && under(path, canonical(homedir())) &&
        (await canGrantPath(app, { rawPath: path, home: view.home, access: "rw", masked: view.masked })).ok) {
      const asked = await offerChange(app, runId, { kind: "writable", path, requested: canonical(expanded),
        subject: ctx.userId, spaceId: ctx.spaceId, profileId: ctx.agentProfile },
        `运行里的 ${program} 要${need === "write" ? "写" : "读"} ${shortPath(path)}，本人沙箱${got.access === "absent" ? "没有挂这个位置" : "只让读"}。要把它加进沙箱的可写目录吗？从下一轮起生效（设置 → 安全 → 沙箱里可以再改）。`);
      return head + `已问本人要不要把 ${shortPath(path)} 加进沙箱的可写目录${asked === "again" ? "（之前问过，还在等回答）" : ""}，同意后从下一轮起生效。这一轮先把文件写到可写的地方，或先做别的。`;
    }
  }
  // Every other grantable path (a member's account sandbox, or a HOME-outside path in the owner's):
  // ask the owner once and keep the answer as a scoped sandbox grant for the next run.
  const subject = ctx.userId;
  const offered = await offerSandboxGrant(app, {
    runId, subject, spaceId: ctx.spaceId, profileId: ctx.agentProfile, path: expanded, need, program, why: a.why,
    home: view.home, masked: view.masked,
  });
  if (offered === "asked" || offered === "again")
    return head + `已请本人决定要不要把这个目录开放给沙箱${offered === "again" ? "（之前问过，还在等回答）" : ""}；同意后下一轮起可用，这一轮先换别的办法或告诉对方。`;
  if (offered === "refused")
    return head + "本人之前对这个目录选过“不行”，七天内不会再问；这一轮先换别的办法或告诉对方。";
  await troubleFor(app, runId, "sandbox", program, `${need === "write" ? "写" : "读"} ${target} 被挡：${describe(got)}（${a.why}）`, program);
  return head + (view.kind === "account"
    ? "成员的账号沙箱只挂他的账号目录和工作区，这个位置不能授权；已记给本人。这一轮换个可写的地方，或告诉对方。"
    : "没有现成的设置能放开它，这个位置也不能授权；已记给本人。这一轮换个可写的地方，或告诉对方。");
}

function directoryOf(path: string) {
  try { return statSync(path).isDirectory() ? path : dirname(path); } catch { return dirname(path); }
}

async function blockedHost(ctx: ToolContext, runId: string, view: SandboxView, host: string, program: string) {
  const { app } = ctx;
  if (!view.network) return `这一轮的网络不经过 omem 的出网控制（没开出网隔离），omem 的沙箱不挡任何地址。连不上 ${host} 多半是网络本身、代理或对方的问题；omem 没有按沙箱问题处理。`;
  const d = decide(app, { kind: "http", source: "agent", method: "GET", url: `https://${host}/` }, await operationWho(ctx));
  const egress = app.config.security.egress;
  const action = d.rule ? (d.action === "unavailable" ? egress.tunnelWhenUnsure : d.action) : egress.default;
  const by = d.rule ? `本人的出网规则「${d.rule.title || d.rule.id}」` : "默认的出网策略";
  if (action === "allow" || action === "log") return `${by}允许访问 ${host}。挡住它的不是 omem 的出网控制：看看地址、端口和网络本身；omem 没有按沙箱问题处理。`;
  if (action === "approve") return `${by}要求访问 ${host} 先经批准：请求发出时会发审批卡片，批准后原样重试；不要换地址或方式绕开。`;
  if (d.rule) return `${by}不允许访问 ${host}。这是本人定的，不要绕开；需要的话告诉本人。`;
  const asked = await offerChange(app, runId, { kind: "egress", host },
    `运行里的 ${program} 要访问 ${host}，默认的出网策略不允许。要加一条出网规则允许访问 ${host}（包括往它发送数据的请求）吗？（设置 → 安全 → 操作规则里可以再改）`);
  return `默认的出网策略不允许访问 ${host}。已问本人要不要加一条规则允许它${asked === "again" ? "（之前问过，还在等回答）" : ""}，同意后再试；这一轮先做别的，不要换地址或方式绕开。`;
}

type Change = { kind: "writable"; path: string; requested: string; subject: string; spaceId?: string | null; profileId?: string | null }
  | { kind: "egress"; host: string };
const HANDLER = "command-trouble-setting";

/** Ask the owner once whether to make exactly this change; "again" when the same question is still open. */
async function offerChange(app: App, runId: string, change: Change, question: string): Promise<"asked" | "again"> {
  const key = change.kind === "writable" ? `writable:${change.path}` : `egress:${change.host}`;
  if (await one(app.db, "select 1 from asks where status = 'pending' and json_extract(context, '$.handler') = ? and json_extract(context, '$.key') = ? limit 1", HANDLER, key)) return "again";
  await createAsk(app, { runId, conversationId: null, userId: OWNER, question,
    options: [{ label: change.kind === "writable" ? "加进可写目录" : "允许访问" }, { label: "不用" }], allowText: false,
    context: { handler: HANDLER, key, change, ...(change.kind === "writable" && {
      subject: change.subject, spaceId: change.spaceId, profileId: change.profileId,
    }) } });
  return "asked";
}

registerAskHandler(HANDLER, async (app, ask, context) => {
  const change = context.change as Change | undefined;
  if (!change || ask.choice !== 0) return;
  let result: string;
  if (change.kind === "writable") {
    const box = app.config.agents.ownSandbox;
    const decision = await canGrantPath(app, { rawPath: change.path, access: "rw", home: homedir() });
    if (!decision.ok || decision.path !== change.path || !change.requested || grantProblem(change.requested)
      || canonical(change.requested) !== change.requested || directoryOf(change.requested) !== change.path) {
      await run(app.db, "update asks set result = ? where id = ?", "没有开放目录。原申请的路径已变化或不符合授权条件。", ask.id);
      return;
    }
    const [path] = normalizeSandbox({ ...box, writable: [change.path], hidden: [] }, canonical(homedir()), canonical(app.home)).writable;
    if (!path) return;
    const writable = box.writable.includes(path) ? box.writable : [...box.writable, path];
    const next = { ...app.config, agents: { ...app.config.agents, ownSandbox: { ...box, writable } } };
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    const checked = await import("../sandbox/sandbox-check.ts").then(m => m.checkGrantChange(app, { askId: ask.id, runId: ask.runId })).catch(() => "failed");
    result = `已把 ${shortPath(path)} 加进本人沙箱的可写目录。` + (checked === "failed" ? "预检失败，请在设置 → 安全 → 运行的沙箱检查。" :
      checked === "ok" ? "沙箱预检通过，下一轮起生效。" : "下一轮运行启动时检查挂载。");
  } else {
    const id = `egress-allow/${change.host}`;
    if (!currentRules(app).some(r => r.id === id))
      await saveOperationRules(app, [...currentRules(app), { id, enabled: true, revision: 1, title: `允许访问 ${change.host}（运行里被默认出网策略挡住后本人同意）`, match: { kind: "http", host: change.host }, action: "allow" }]);
    result = `已加出网规则允许访问 ${change.host}；要改在 设置 → 安全 → 操作规则`;
  }
  await run(app.db, "update asks set result = ? where id = ?", result, ask.id);
});
