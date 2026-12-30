import type { App } from "../../../core/app.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, now } from "../../../core/util.ts";
import { audit } from "../../identity/permissions.ts";
import { getRun, runUser, type Run } from "../run/runs.ts";
import { commandLine } from "./policy.ts";
import { chainOf, safeJson, type GateContext } from "./requests.ts";

/** Use the same destination as the approval decision and wake(after), never a profile supplied by the agent. */
export async function followUpAgent(app: App, runId: string, userId: string) {
  const { kind, input } = await getRun(app, runId);
  if (input.conversationId || input.threadId) return undefined;
  if (kind !== "agent" || typeof input.spec !== "string" || !input.spec.trim() || await runUser(app, runId) !== userId)
    throw new HttpError(400, "后续审批需要当前会话，或能在原任务里唤醒自己的后台 Agent");
  return input.spec;
}

/** The matching card, timer and consuming turn are all host records. A note or an ask id is never a grant. */
async function plan(app: App, id: string, userId: string) {
  const row = await one<{ context: string; choice: number | null; answered_by: string; run_id: string }>(app.db,
    "select context, choice, answered_by, run_id from asks where id=? and status='answered' and approved=1", id);
  const c = safeJson(row?.context) as GateContext;
  const f = c.pre?.followUp;
  if (!row || c.handler !== "command-gate" || !f || c.pre?.guestSpec || c.member !== userId ||
      !c.pre?.approvers.some(p => p.userId === row.answered_by) || f.approved !== (row.choice === 1))
    throw new HttpError(403, "没有本次任务可用的后续审批");
  const save = async () => {
    if (!(await run(app.db, "update asks set context=? where id=? and context=?", JSON.stringify(c), id, row.context)).changes)
      throw new HttpError(409, "审批状态已变化，请核对原唤醒");
  };
  return { c, f, save, approver: row.answered_by, origin: row.run_id };
}

export async function bindFollowUp(app: App, input: { approvalId: string; userId: string; runId: string; at: string;
  target: { conversationId?: string; spec?: string; resumeRunId?: string } },
  schedule: (at: string) => Promise<Run>) {
  const { approvalId, userId, runId, target } = input;
  return withinTx(app.db, async () => {
    const { c, f, save, origin, approver } = await plan(app, approvalId, userId);
    if (f.wakeId) throw new HttpError(409, "该审批已经绑定唤醒 " + f.wakeId + "，不能再绑定");
    if ((origin !== runId && c.retryRunId !== runId) ||
        await runUser(app, runId) !== userId || await chainOf(app, runId) !== c.chain || !c.grantUntil || c.grantUntil <= now())
      throw new HttpError(403, "只能在本任务执行本次命令的那一轮绑定有效审批");
    const self = f.agentSpec
      ? !target.conversationId && target.spec === f.agentSpec && target.resumeRunId === runId && await followUpAgent(app, runId, userId) === f.agentSpec
      : !target.spec && !target.resumeRunId && target.conversationId && c.chain === "conv:" + target.conversationId;
    if (!self) throw new HttpError(403, "后续审批只允许原任务唤醒自己，不能转交");
    const current = c.pre!.commands;
    if (!current?.length || current.some(p => !p.used || p.executionFailed || p.executedByRun !== runId || !p.releasedAt))
      throw new HttpError(409, "请先执行并核对本次命令。若改走了其他审批，请另设普通唤醒，到期再申请审批");
    // The external system may report whole seconds, or finish just before the host records the result.
    const due = Math.max(...current.map(p => Date.parse(p.releasedAt!))) + f.afterMinutes * 60_000;
    const at = Math.max(Date.parse(input.at), due);
    const until = due + Math.min(c.expireHours, 1) * 3600_000;
    if (!(Date.parse(input.at) >= due - 60_000 && at < until))
      throw new HttpError(400, "时间与审批卡的间隔不符。延期或时间变化请另设普通唤醒，到期再申请审批");
    f.at = new Date(at).toISOString();
    const wake = await schedule(f.at);
    f.wakeId = wake.id;
    // The immediate commands are all spent. Only the follow-up can use this new deadline.
    if (f.approved) c.grantUntil = new Date(until).toISOString();
    await save();
    await audit(app, userId, "command.schedule", c.command, { askId: approvalId, runId, wakeId: wake.id, at: f.at, approver,
      approved: f.approved, until: f.approved ? c.grantUntil : null, result: f.approved ? "本次和后续一起批准" : "只批本次，到期另请确认" });
    return { ...wake, approval: { at: f.at, note: f.approved ? "已绑定后续审批，到期复核无变化才可原样执行。" : "只批了本次，到期复核后另请人工确认。" } };
  });
}

export async function deliverFollowUp(app: App, id: string, wakeId: string, userId: string,
  deliver: (note: string) => Promise<{ runId?: string; skipped?: string }>) {
  return withinTx(app.db, async () => {
    const { c, f, save, approver } = await plan(app, id, userId);
    if (f.wakeId !== wakeId || f.runId || !f.at || f.at > now()) return { skipped: "未到期或不是审批绑定的唤醒" };
    const approved = f.approved && c.grantUntil && c.grantUntil > now() && activeUser(await findUser(app, approver));
    const commands = f.commands.map(p => commandLine(p.command, p.shown) + (p.cwd ? "（目录 " + p.cwd + "）" : "")).join("\n");
    const by = c.pre!.approvers.find(p => p.userId === approver)!.name;
    const result = await deliver(approved
      ? `审批 ${id} 的后续命令已由${by}批准，仅本轮有效，最迟 ${c.grantUntil} 失效。先核对是否仍需执行、范围和权限是否变化。无变化才原样执行，每条一次。变更后另请审批。\n原卡复核说明：${f.summary}\n${commands}`
      : `审批 ${id} 只批准了本次或后续授权已失效。到期复核后如仍需操作，重新申请审批。`);
    if (result.runId) {
      if (approved && (await chainOf(app, result.runId) !== c.chain || await followUpAgent(app, result.runId, userId) !== f.agentSpec))
        throw new HttpError(409, "唤醒目标已变更，不能转交后续审批");
      f.runId = result.runId;
      if (!approved && f.approved && c.grantUntil && c.grantUntil > now()) c.grantUntil = now();
      await save();
      await audit(app, userId, "command.wake", f.commands[0].command, { askId: id, wakeId, runId: result.runId, approver, approved: !!approved,
        result: approved ? "仅本轮可用后续审批" : "后续操作需重新审批" });
    }
    return result;
  });
}
