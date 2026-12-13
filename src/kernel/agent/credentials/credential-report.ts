/**
 * report_command_trouble for a credential plugin's command (command-trouble.ts routes here): the agent read
 * that the command failed for no login, an expired login or no permission on the resource, where the
 * plugin recognized nothing when it ended. The host has checked the execution (this run ran exactly that a
 * moment ago, it failed, not yet reported). The plugin's own code (`outcome` hook) reads the report first and
 * may confirm, correct or reject it; then the host goes on exactly as when the plugin gives that reason at
 * the end of the execution (credential-execution.ts reportedFailure).
 */
import { COMMAND_TIMEOUT_SEC, HttpError } from "../../../core/util.ts";
import { nameForOthers, userName } from "../../../core/users.ts";
import { beneficiaryFor } from "../../identity/run-subjects.ts";
import { applicationUrl } from "./credential-access.ts";
import { commandWords, credentialCommand, pluginOutcome, type CommandTrouble } from "./credential-outcome.ts";
import { reportedFailure } from "./credential-execution.ts";
import { baseName, type ExecutedCommand } from "../commands/command-record.ts";
import { rememberReport } from "../../../loops/improve/command-learning.ts";
import { addRunEvent, getRun } from "../run/runs.ts";
import { credentialMethod } from "./credential-registry.ts";
import type { App } from "../../../core/app.ts";
import type { ToolContext } from "../../tools/context.ts";

export const LOGIN_KINDS = { no_login: "unauthenticated", expired: "expired", denied: "denied" } as const;
export const KIND_TEXT = { unauthenticated: "没登录", expired: "登录过期", denied: "没有权限" } as const;
/** What the agent gets back of an output that answered: like a command's own output, but within a tool result. */
const RESULT_LIMIT = 30_000;

export type LoginReport = { command: string; args: string[]; kind: keyof typeof LOGIN_KINDS; apply_url?: string; resource?: string; why: string };

const decode = (b64: string) => Buffer.from(b64, "base64").toString("utf8");
const tail = (text: string, limit: number) => text.length <= limit ? text : `（前面省略 ${text.length - limit} 个字符）\n` + text.slice(-limit);

/**
 * The plugin's login check run now for `holder`: who it says is signed in when the login is valid, else null
 * (no check declared, the check failed, or it was not run just now).
 */
async function loginStillValid(app: App, holder: string, kind: string) {
  const { checkCredential, credentialHold } = await import("./credentials.ts");
  if (!credentialMethod(kind)?.check) return null;
  const before = credentialHold(app, holder, kind).checkedAt;
  const after = await checkCredential(app, holder, kind).catch(() => null);
  if (!after || after.state !== "logged-in" || !after.checkedAt || after.checkedAt === before) return null;
  return after.user ? `登录的是 ${after.user}` : "插件认为登录有效";
}

/** The apply link the agent gave, only when it is an http(s) link the command printed. */
export function checkedApplyUrl(a: { apply_url?: string }, output: string, reason: string) {
  if (!a.apply_url) return { applyUrl: null, dropped: "" };
  const url = applicationUrl(a.apply_url);
  if (!url || !output.includes(a.apply_url)) return { applyUrl: null, dropped: "给的申请链接不在这次命令的输出里（或不是 http(s) 链接），没有采用。" };
  if (reason !== "denied") return { applyUrl: null, dropped: "申请链接只在没有权限时采用。" };
  return { applyUrl: url, dropped: "" };
}

export async function reportCredentialTrouble(ctx: ToolContext & { runId: string }, a: LoginReport, last: ExecutedCommand,
  entry: NonNullable<ReturnType<typeof credentialCommand>>) {
  const { app, runId } = ctx;
  if (last.reason && last.reason !== "failed")
    throw new HttpError(409, `omem 已经按插件的判断处理了这次失败（${KIND_TEXT[last.reason]}），不用再报告`);
  const said = LOGIN_KINDS[a.kind];
  const requester = beneficiaryFor(ctx);
  // Someone else's login answered (a fallback or a loan): a borrower's run may say it was refused, not that the login is gone.
  const othersLogin = last.holder !== requester && !last.onBehalf;
  if (othersLogin && said !== "denied")
    throw new HttpError(409, `这次的输出来自${nameForOthers(app, last.holder)}的登录，他的登录状态由 omem 自己检查，不用报告；把没查到的告诉对方`);
  const { applyUrl, dropped } = checkedApplyUrl(a, last.output, said);
  last.reported = true;
  const words = [entry.command.name, ...commandWords(a.args, 4)].join(" ");
  // The plugin's own code reads the report first: its answer goes, the agent's only when it has none.
  const plugin = await pluginOutcome(app, entry, { holder: last.holder, runId, command: last.command, args: last.args, cwd: last.cwd, code: last.code, output: last.output },
    { kind: said, ...(applyUrl ? { applyUrl } : {}), ...(a.resource ? { resource: a.resource } : {}), why: a.why });
  if (plugin && (plugin.reason === "failed" || plugin.reason === "ok")) {
    addRunEvent(app, runId, "status", { text: `Agent 报告 ${words} ${KIND_TEXT[said]}，${entry.method.name}的插件判断不是：${plugin.why ?? (plugin.reason === "ok" ? "这次执行成功了" : "别的失败")}`.slice(0, 600),
      commandTrouble: { kind: entry.method.kind, holder: last.holder, reason: said, plugin: plugin.reason } });
    return `${entry.method.name}的插件看了这次输出，判断${plugin.reason === "ok" ? "这次执行没有失败" : "不是没登录、登录过期或没权限"}${plugin.why ? "：" + plugin.why : ""}。omem 没有按“${KIND_TEXT[said]}”处理，照常处理这次失败。`;
  }
  const judged = plugin?.reason === "failed" || plugin?.reason === "ok" ? undefined : plugin?.reason;
  const reason: CommandTrouble["reason"] = judged ?? said;
  if (othersLogin && reason !== "denied")
    return `${entry.method.name}的插件判断是${KIND_TEXT[reason]}，但这次的输出来自${nameForOthers(app, last.holder)}的登录，他的登录由 omem 自己检查；omem 没有处理。把没查到的告诉对方。`;
  // Only the agent says the login is gone: the plugin's own login check settles it before omem expires a login
  // and asks someone to sign in again. A tool may keep a token of its own that lapsed while the login is fine.
  if (!plugin && reason !== "denied") {
    const loginFine = await loginStillValid(app, last.holder, entry.method.kind);
    if (loginFine) {
      addRunEvent(app, runId, "status", { text: `Agent 报告 ${words} ${KIND_TEXT[said]}，${entry.method.name}的登录检查通过（${loginFine}），没有按${KIND_TEXT[said]}处理：${a.why}`.slice(0, 600),
        commandTrouble: { kind: entry.method.kind, holder: last.holder, reason, check: "logged-in" } });
      return `${entry.method.name}的插件刚检查过${last.holder === requester ? "" : nameForOthers(app, last.holder) + "的"}登录，是有效的（${loginFine}）：这次失败不是${KIND_TEXT[said]}，omem 没有让对方重新登录。` +
        "看输出里具体报的是什么：这个命令自己缓存的令牌、要单独开通的资源权限、参数或服务端错误。不要让对方重新登录，也不要再按登录问题报告这次失败；查不下去就把输出原话和缺什么告诉对方。";
    }
  }
  const trouble: CommandTrouble = { reason, applyUrl: reason === "denied" ? plugin?.applyUrl ?? applyUrl : null, ...(plugin?.resource ? { resource: plugin.resource } : {}),
    ...(plugin?.credential ? { credential: plugin.credential } : {}) };
  addRunEvent(app, runId, "status", { text: `Agent 报告 ${words} ${KIND_TEXT[said]}${judged && reason !== said ? `，插件判断是${KIND_TEXT[reason]}` : plugin ? "，插件确认" : ""}：${a.why}`.slice(0, 600),
    commandTrouble: { kind: entry.method.kind, holder: last.holder, reason, applyUrl: trouble.applyUrl, resource: plugin?.resource ?? a.resource ?? null, ...(plugin ? { plugin: plugin.reason } : {}) } });
  // The plugin had no opinion: what happens next (the same command on another login, a renewed login) may prove the
  // agent right, and then omem recognizes this output itself (command-learning.ts). Kept before going on, which may prove it.
  if (!plugin) rememberReport(app, { plugin: entry.method.kind, program: baseName(last.command), words: commandWords(a.args, 4).join(" "), kind: reason, argsHash: last.key,
    holder: last.holder, runId, output: last.output, why: a.why, applyUrl: trouble.applyUrl });
  // Going on is the run's own work: it stops when the run ends, and in any case within a command's time limit.
  const live = () => !["done", "failed", "cancelled"].includes(getRun(app, runId).status);
  const { outcome, follow, holder } = await reportedFailure({ ...ctx, runId }, entry, a.args, trouble, last, live, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000));
  const lines = [`已按${KIND_TEXT[reason]}处理（${holder === requester ? "这次用的是" + userName(app, holder) + "自己的登录" : "这次用的是" + nameForOthers(app, holder) + "的登录"}）。`];
  if (judged && reason !== said) lines.unshift(`${entry.method.name}的插件看了这次输出，判断是${KIND_TEXT[reason]}（你报告的是${KIND_TEXT[said]}），按插件的判断处理。`);
  if (dropped) lines.push(dropped);
  if (outcome.applyUrl) lines.push(`申请链接：${outcome.applyUrl}`);
  if (outcome.notice) lines.push(outcome.notice);
  if (follow?.notice) lines.push(follow.notice);
  if (follow?.message) lines.push(follow.message);
  if (follow?.execution) {
    const { code, stdout, stderr } = follow.execution;
    lines.push(`重查的结果（退出码 ${code}）：`, "stdout:", tail(decode(stdout), RESULT_LIMIT), "stderr:", tail(decode(stderr), RESULT_LIMIT / 3));
  } else if (!follow) lines.push("这条命令没有自动重查。");
  return lines.join("\n");
}
