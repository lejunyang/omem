/**
 * report_command_trouble: the agent read why a credential plugin's command failed (no login, login expired, no
 * permission on the resource) where the plugin's outcome patterns recognized nothing. The host checks facts, not
 * wording: this run really ran that exact command a moment ago and it failed (credential-outcome.ts keeps the last
 * few), the apply link is in what the command printed, one report per execution. Then it goes on exactly as when
 * the plugin's patterns give that reason (credential-execution.ts reportedFailure).
 */
import { COMMAND_TIMEOUT_SEC, HttpError } from "../core/util.ts";
import { nameForOthers, OWNER, userName } from "../core/users.ts";
import { applicationUrl } from "./credential-access.ts";
import { commandWords, credentialCommand, executedCommands, type CommandTrouble } from "./credential-outcome.ts";
import { reportedFailure } from "./credential-execution.ts";
import { commandLine } from "./command-gate.ts";
import { shownArgv } from "./command-args.ts";
import { addRunEvent, getRun } from "./runs.ts";
import type { ToolContext } from "./tools.ts";

export const TROUBLE_KINDS = { no_login: "unauthenticated", expired: "expired", denied: "denied" } as const;
const KIND_TEXT = { unauthenticated: "没登录", expired: "登录过期", denied: "没有权限" } as const;
/** What the agent gets back of an output that answered: like a command's own output, but within a tool result. */
const RESULT_LIMIT = 30_000;

type Report = { command: string; args: string[]; kind: keyof typeof TROUBLE_KINDS; apply_url?: string; resource?: string; why: string };

const decode = (b64: string) => Buffer.from(b64, "base64").toString("utf8");
const tail = (text: string, limit: number) => text.length <= limit ? text : `（前面省略 ${text.length - limit} 个字符）\n` + text.slice(-limit);
const shown = (command: string, args: string[]) => commandLine(command, shownArgv(args));

export async function reportCommandTrouble(ctx: ToolContext, a: Report) {
  const { app, runId } = ctx;
  if (ctx.actor !== "agent" || !runId || ctx.role === "guest" || ctx.shadow || ctx.view || ctx.boardAccess)
    throw new HttpError(403, "只有 omem 自己的运行能报告它刚运行的命令为什么失败");
  const entry = credentialCommand(a.command, a.args);
  if (!entry) throw new HttpError(400, `${a.command} 不是凭据插件登记的命令；只有这类命令的登录和权限由 omem 管`);
  const [last] = executedCommands(runId, a.command, a.args);
  if (!last) {
    const recent = executedCommands(runId).slice(0, 5).map(e => `- ${shown(e.command, e.args)}（退出码 ${e.code}）`);
    throw new HttpError(404, "这一轮最近没有以这组参数运行过这条命令（omem 只认半小时内、经 omem 运行的凭据命令）。命令和参数要和运行时一字不差" +
      (recent.length ? `；最近运行过的：\n${recent.join("\n")}` : "。"));
  }
  if (last.reported) throw new HttpError(409, "这次执行已经报告过了；原样再运行一次，omem 会按现在的情况处理");
  if (last.code === 0 && last.reason !== "denied") throw new HttpError(409, "这次执行成功了（退出码 0），不能报告成失败");
  if (last.reason && last.reason !== "failed")
    throw new HttpError(409, `omem 已经按插件的判断处理了这次失败（${KIND_TEXT[last.reason]}），不用再报告`);
  const reason = TROUBLE_KINDS[a.kind];
  const requester = ctx.userId ?? OWNER;
  // Someone else's login answered (a fallback or a loan): a borrower's run may say it was refused, not that the login is gone.
  if (last.holder !== requester && !last.onBehalf && reason !== "denied")
    throw new HttpError(409, `这次的输出来自${nameForOthers(app, last.holder)}的登录，他的登录状态由 omem 自己检查，不用报告；把没查到的告诉对方`);
  let applyUrl: string | null = null, dropped = "";
  if (a.apply_url) {
    applyUrl = applicationUrl(a.apply_url);
    if (!applyUrl || !last.output.includes(a.apply_url)) {
      applyUrl = null;
      dropped = "给的申请链接不在这次命令的输出里（或不是 http(s) 链接），没有采用。";
    }
  }
  if (reason !== "denied" && applyUrl) { applyUrl = null; dropped = "申请链接只在没有权限时采用。"; }
  last.reported = true;
  const trouble: CommandTrouble = { reason, applyUrl };
  const words = [entry.command.name, ...commandWords(a.args, 4)].join(" ");
  addRunEvent(app, runId, "status", { text: `Agent 报告 ${words} ${KIND_TEXT[reason]}：${a.why}`.slice(0, 600),
    commandTrouble: { kind: entry.method.kind, holder: last.holder, reason, applyUrl, resource: a.resource ?? null } });
  // Going on is the run's own work: it stops when the run ends, and in any case within a command's time limit.
  const live = () => !["done", "failed", "cancelled"].includes(getRun(app, runId).status);
  const { outcome, follow, holder } = await reportedFailure({ ...ctx, runId }, entry, a.args, trouble, last, live, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000));
  const lines = [`已按${KIND_TEXT[reason]}处理（${holder === requester ? "这次用的是" + userName(app, holder) + "自己的登录" : "这次用的是" + nameForOthers(app, holder) + "的登录"}）。`];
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
