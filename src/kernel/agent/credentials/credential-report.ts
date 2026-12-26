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
import { describeCall } from "../commands/operation-facts.ts";
import { applyHostAllowed, commandWords, credentialCommand, gitRemoteRead, pluginOutcome, sameDynamicRead, type CommandTrouble } from "./credential-outcome.ts";
import { reportedFailure } from "./credential-execution.ts";
import { baseName, executedCommands, type ExecutedCommand } from "../commands/command-record.ts";
import { rememberReport } from "../../../loops/improve/command-learning.ts";
import { addRunEvent, getRun } from "../run/runs.ts";
import type { ToolContext } from "../../tools/context.ts";
import { onToolTokenRevoked, toolContextForToken } from "../../tools/tokens.ts";

export const LOGIN_KINDS = { no_login: "unauthenticated", expired: "expired", denied: "denied" } as const;
export const KIND_TEXT = { unauthenticated: "没登录", expired: "登录过期", denied: "没有权限" } as const;
/** What the agent gets back of an output that answered: like a command's own output, but within a tool result. */
const RESULT_LIMIT = 30_000;

export type LoginReport = { command: string; args: string[]; kind: keyof typeof LOGIN_KINDS; apply_url?: string; resource?: string; why: string };

const decode = (b64: string) => Buffer.from(b64, "base64").toString("utf8");
const tail = (text: string, limit: number) => text.length <= limit ? text : `（前面省略 ${text.length - limit} 个字符）\n` + text.slice(-limit);

/** The apply link the agent gave, only when it is an http(s) link the command printed. */
export function checkedApplyUrl(a: { apply_url?: string }, output: string, reason: string) {
  if (!a.apply_url) return { applyUrl: null, dropped: "" };
  const url = applicationUrl(a.apply_url);
  const links = output.match(/https?:\/\/[^\s\\<>"'`\p{Cc}\p{Cf}（）【】\[\]，。；]+/giu);
  if (!url || !links?.some(link => link === url || link.replace(/[).,;]+$/, "") === url))
    return { applyUrl: null, dropped: "给的申请链接不在这次命令的输出里（或不是完整的 http(s) 链接），没有采用。" };
  if (reason !== "denied") return { applyUrl: null, dropped: "申请链接只在没有权限时采用。" };
  return { applyUrl: url, dropped: "" };
}

export async function reportCredentialTrouble(ctx: ToolContext & { runId: string }, a: LoginReport, last: ExecutedCommand,
  entry: NonNullable<ReturnType<typeof credentialCommand>>) {
  const { app, runId } = ctx;
  if (last.reason && last.reason !== "failed")
    throw new HttpError(409, `omem 已经按插件的判断处理了这次失败（${KIND_TEXT[last.reason]}），不用再报告`);
  const said = LOGIN_KINDS[a.kind];
  const review = last.dynamicDenial;
  if (review && review.registration !== entry.method.signal) throw new HttpError(409, "插件已变化，未按报告处理");
  if (review && (said !== "denied" || a.resource && a.resource !== review.resource))
    throw new HttpError(409, "这次动态查询只能报告原资源的权限拒绝");
  const requester = beneficiaryFor(ctx);
  // Someone else's login answered (a fallback or a loan): a borrower's run may say it was refused, not that the login is gone.
  const othersLogin = last.holder !== requester && !last.onBehalf;
  if (othersLogin && said !== "denied")
    throw new HttpError(409, `这次的输出来自${await nameForOthers(app, last.holder)}的登录，他的登录状态由 omem 自己检查，不用报告；把没查到的告诉对方`);
  let { applyUrl, dropped } = checkedApplyUrl(a, last.output, said);
  if (applyUrl && !applyHostAllowed(entry.command, applyUrl)) {
    applyUrl = null;
    dropped = "申请链接的域名不在插件允许的范围里，没有采用。";
  }
  last.reported = true;
  const words = [entry.command.name, ...commandWords(last.args, 4)].join(" ");
  // The plugin's own code reads the report first: its answer goes, the agent's only when it has none.
  const description = await describeCall(app, entry, { command: last.command, argv: last.args, cwd: last.cwd, member: requester, runId });
  if (review && !sameDynamicRead(review, entry.method, description))
    throw new HttpError(409, "插件或查询范围已变化，未按报告处理");
  const plugin = await pluginOutcome(app, entry, { holder: last.holder, runId, command: last.command, args: last.args, cwd: last.cwd, code: last.code, output: last.output },
    { kind: said, ...(applyUrl ? { applyUrl } : {}), ...(a.resource ? { resource: a.resource } : {}), why: a.why }, description);
  if (entry.method.signal.aborted || executedCommands(runId, last.command, last.args)[0] !== last)
    throw new HttpError(409, "插件或执行结果已变化，请以最新结果为准");
  if (!plugin && description?.dynamic || review && (plugin?.reason !== "denied" || plugin.resource && plugin.resource !== review.resource)) {
    await addRunEvent(app, runId, "status", { text: "本次查询的失败原因未经插件确认，保留原错误和登录状态，未借用其他账号。", commandTrouble: { executionId: last.executionId, kind: entry.method.kind, holder: last.holder, check: "unconfirmed" } });
    return "没有证据确认这次查询是登录或权限问题，保留原错误，不切换账号、不发登录提醒。";
  }
  if (plugin && (plugin.reason === "failed" || plugin.reason === "ok")) {
    const why = last.holder === requester ? plugin.why : undefined;
    await addRunEvent(app, runId, "status", { text: `Agent 报告 ${words} ${KIND_TEXT[said]}，${entry.method.name}的插件判断不是：${why ?? (plugin.reason === "ok" ? "这次执行成功了" : "别的失败")}`.slice(0, 600),
      commandTrouble: { executionId: last.executionId, kind: entry.method.kind, holder: last.holder, reason: said, plugin: plugin.reason } });
    return `${entry.method.name}的插件看了这次输出，判断${plugin.reason === "ok" ? "这次执行没有失败" : "不是没登录、登录过期或没权限"}${why ? "：" + why : ""}。omem 没有按“${KIND_TEXT[said]}”处理，照常处理这次失败。`;
  }
  const judged = plugin?.reason === "failed" || plugin?.reason === "ok" ? undefined : plugin?.reason;
  const reason: CommandTrouble["reason"] = judged ?? said;
  if (othersLogin && reason !== "denied")
    return `${entry.method.name}的插件判断是${KIND_TEXT[reason]}，但这次的输出来自${await nameForOthers(app, last.holder)}的登录，他的登录由 omem 自己检查；omem 没有处理。把没查到的告诉对方。`;
  const trouble: CommandTrouble = { reason, reportOf: last.executionId, applyUrl: reason === "denied" ? plugin?.applyUrl ?? applyUrl : null, ...(plugin?.resource ? { resource: plugin.resource } : {}),
    ...(review && { dynamicDenial: review }),
    ...(plugin?.credential ? { credential: plugin.credential } : {}), ...(plugin ? {} : { unconfirmed: true as const }) };
  // Going on is the run's own work: it stops when the run ends, and in any case within a command's time limit.
  const { operationRules, commandRules } = app.config.security;
  const stopped = new AbortController();
  const unsubscribe = ctx.token && onToolTokenRevoked(ctx.token, () => stopped.abort());
  const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000)]);
  // A second holder may be tried after the first. A newer result from the
  // original holder, on the other hand, supersedes the failure being reported.
  const live = async () => {
    const current = ctx.token ? await toolContextForToken(app, ctx.token) : ctx;
    return current?.runId === runId && current.commandTurn === ctx.commandTurn && !["done", "failed", "cancelled"].includes((await getRun(app, runId)).status) &&
      !signal.aborted && !entry.method.signal.aborted && operationRules === app.config.security.operationRules && commandRules === app.config.security.commandRules &&
      executedCommands(runId, last.command, last.args).find(e => e.holder === last.holder) === last;
  };
  const { outcome, follow, holder } = await reportedFailure({ ...ctx, runId }, entry, last.args, trouble, last, live, signal, async () => {
    await addRunEvent(app, runId, "status", { text: `Agent 报告 ${words} ${KIND_TEXT[said]}${judged && reason !== said ? `，插件判断是${KIND_TEXT[reason]}` : plugin ? "，插件确认" : ""}：${a.why}`.slice(0, 600),
      commandTrouble: { executionId: last.executionId, kind: entry.method.kind, holder: last.holder, reason, applyUrl: trouble.applyUrl, resource: plugin?.resource ?? a.resource ?? null, ...(plugin ? { plugin: plugin.reason } : {}) } });
    // The plugin had no opinion: what happens next (the same command on another login, a renewed login) may prove the
    // agent right, and then omem recognizes this output itself (command-learning.ts). Kept before going on, which may prove it.
    if (!plugin) await rememberReport(app, { plugin: entry.method.kind, program: baseName(last.command), words: commandWords(last.args, 4).join(" "), kind: reason, argsHash: last.key,
      holder: last.holder, runId, output: last.output, why: a.why, applyUrl: trouble.applyUrl });
  }).finally(unsubscribe || undefined);
  if (outcome.reason === "failed") {
    await addRunEvent(app, runId, "status", { text: `Agent 报告 ${words} ${KIND_TEXT[said]}，未按账号失效处理。`, commandTrouble: { executionId: last.executionId, kind: entry.method.kind, holder, reason, check: "unconfirmed" } });
    return outcome.notice!;
  }
  // The member's executor can reach the remote over a borrowed SSH connection.
  const account = holder === requester && gitRemoteRead(last.command, last.args) ? ""
    : `（这次用的是${holder === requester ? await userName(app, holder) + "自己" : await nameForOthers(app, holder)}的登录）`;
  const lines = [`已按${KIND_TEXT[reason]}处理${account}。`];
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
