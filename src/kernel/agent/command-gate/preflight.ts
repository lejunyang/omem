import type { App } from "../../../core/app.ts";
import type { CommandRule, OperationRule } from "../../../core/config.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { digest, executableName, type OperationWho } from "../commands/operation-policy.ts";
import { shownArgv } from "../commands/command-args.ts";
import { commandLine, commandPolicy, type PolicyDecision } from "./policy.ts";
import { approvalRule, cwdKey, type CommandOp, type PreCommand } from "./requests.ts";

export type ApprovalCall = { command: string; args: string[]; cwd?: string };
export type FollowRequest = { after_minutes: number; summary: string; commands: ApprovalCall[] };
type Needed = { op: CommandOp; cwd: string | null; policy: PolicyDecision & { rule: OperationRule }; rule: CommandRule };

/** Both phases must pass the same policy check before the card can be posted. */
export async function reviewCalls(app: App, who: OperationWho, calls: ApprovalCall[], follow?: FollowRequest) {
  if (!calls.length || calls.length + (follow?.commands.length ?? 0) > 5) throw new HttpError(400, "本次和后续合计列 1 到 5 条命令");
  if (follow && (!follow.commands.length || !Number.isInteger(follow.after_minutes) || follow.after_minutes < 1 || follow.after_minutes > 7 * 1440))
    throw new HttpError(400, "后续需列出命令，间隔为 1 分钟到 7 天");
  const needed: Needed[] = [], later: Needed[] = [], skipped: string[] = [];
  for (const [phase, list] of [[needed, calls], [later, follow?.commands ?? []]] as const) {
    for (const call of list) {
      const executable = executableName(call.command.trim().split(/[\\/]/).pop() ?? "");
      if (!executable) throw new HttpError(400, "每条命令都要写程序名");
      const cwd = call.cwd?.trim() ? cwdKey(call.cwd) : null;
      const op: CommandOp = { kind: "command", executable, argv: call.args, cwd: cwd ?? "." };
      const line = truncate(commandLine(executable, shownArgv(call.args)), 200);
      const policy = await commandPolicy(app, op, who);
      if (policy.action === "deny") throw new HttpError(403, `omem 的命令规则「${policy.rule?.title || policy.rule?.id}」不允许执行 ${line}，没有发审批卡片。`);
      if (!policy.rule || policy.action !== "approve") {
        if (phase === later) throw new HttpError(400, "后续只列需要审批的命令。无需审批的操作请在到期复核后处理");
        skipped.push(line);
        continue;
      }
      if (policy.dynamic && !cwd) throw new HttpError(400, "这条命令需要按完整参数和目录逐次批准，请写明执行目录");
      if (phase.some(n => n.op.executable === executable && digest(n.op.argv) === digest(call.args) && n.cwd === cwd)) continue;
      phase.push({ op, cwd, policy: policy as Needed["policy"], rule: approvalRule(policy.rule, executable) });
    }
  }
  if (follow && !needed.length) throw new HttpError(400, "本次没有需要审批的命令。请在到期复核后单独申请后续审批");
  const shown = (n: Needed): PreCommand => {
    const judgeReason = [n.policy.reason, n.policy.dynamic ? "只批准所列参数和目录一次；如用批准人的登录执行，批准不代表有目标资源的权限。" : ""].filter(Boolean).join("；");
    return { command: n.op.executable, shown: shownArgv(n.op.argv, follow ? Infinity : undefined), argsHash: digest(n.op.argv), cwd: n.cwd, ...(judgeReason && { judgeReason }) };
  };
  const commands = needed.map(shown);
  const followUp = follow && { afterMinutes: follow.after_minutes, summary: follow.summary,
    commands: later.map(n => ({ ...shown(n), policyHash: digest(n.policy) })) };
  if (followUp && [...commands, ...followUp.commands].reduce((n, p) => n + commandLine(p.command, p.shown).length + (p.cwd?.length ?? 0) + 1, 0) > 3000)
    throw new HttpError(400, "命令和目录过长，审批卡片无法完整展示，请分开申请");
  return { needed, later, skipped, commands, followUp };
}
