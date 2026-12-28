import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { git } from "../../../core/git.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { audit, canReadRun, delegationInSandbox, requirePerm } from "../../../kernel/identity/permissions.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { confirmAction, hostConsent } from "../../../kernel/tools/approval.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { inScope, space } from "../../../kernel/tools/scope.ts";
import { ownTurn } from "../../../kernel/tools/turn.ts";
import { commitAs, needsLentGit, requireOwnPush } from "../branch/delegation-remote.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { checkedOutAt, isBranchWork, tipOf } from "../branch/worktrees.ts";
import { codeApplyTargets } from "../run/apply.ts";

type Action = "apply_code_run" | "code_git_action" | "code_branch";
type Args = { run_id: string; space?: string; spaces?: string[]; action?: string; squash_message?: string; force?: boolean; keep_going?: boolean };

/** Resolve the original delegation, not just the latest round or the one repository named in a call. */
export async function deliveryWork(ctx: ToolContext, runId: string) {
  const { app, userId } = ctx;
  const round = await getRun(app, runId);
  const first = round.input.continueFrom ? await getRun(app, String(round.input.continueFrom)) : round;
  const member = !isToolOwner(userId);
  if (round.kind !== "code" || first.kind !== "code" || member &&
      (await runUser(app, round.id) !== userId || await runUser(app, first.id) !== userId || !await canReadRun(app, userId, first.id)))
    throw new HttpError(403, "只能操作自己的编码交办");
  const trees = (first.output.worktrees ?? []) as WorktreeRef[];
  const repos = [...new Set([...(first.input.repos as string[] ?? []), ...trees.map(t => t.space)])];
  if (!repos.length && first.spaceId) repos.push(first.spaceId);
  if (!repos.length) throw new HttpError(403, "没有获准的仓库");
  for (const id of repos) {
    await space(ctx, id);
    await requirePerm(app, userId, "sources.view", id);
    await requirePerm(app, userId, "code.work.view", id);
  }
  return { first, member, repos, trees };
}
type Work = Awaited<ReturnType<typeof deliveryWork>>;

/** An old-style patch must land in that run's own receiving checkout. A shared main directory may contain somebody else's changes. */
function isolated(ctx: ToolContext, first: string, id: string, path: string) {
  const here = join(existsSync(ctx.app.runsDir) ? realpathSync(ctx.app.runsDir) : resolve(ctx.app.runsDir), first, "applied", id);
  if (resolve(path) !== here || existsSync(path) && realpathSync(path) !== here)
    throw new HttpError(403, "成员只能使用这次交办的独立接收工作区");
}

export function receiver(ctx: ToolContext, work: Work, id: string) {
  if (!work.repos.includes(id)) throw new HttpError(403, "本次交办不包含该仓库");
  if (!work.member) return;
  const output = work.first.output;
  const target = ((output.appliedTo ?? output.partlyAppliedTo ?? []) as { space: string; path: string }[]).find(t => t.space === id);
  if (!target) throw new HttpError(403, "找不到自己的接收工作区");
  isolated(ctx, work.first.id, id, target.path);
}

export async function deliveryAccess(ctx: ToolContext, work: Work, name: Action, a: Args) {
  const { app, userId } = ctx;
  const { first, member, repos, trees } = work;
  if (member && !await ownTurn(ctx)) throw new HttpError(403, "交付代码需要发起人亲自要求");
  if (name !== "code_branch" && a.action !== "commit") await requireOwnPush(app, userId, first.id);
  const sandbox = await delegationInSandbox(app, first.id);
  const branch = isBranchWork(trees);
  const squash = !!a.squash_message?.trim() || a.action === "squash";
  const rewrite = !!a.force || squash;
  const targets = name === "apply_code_run" ? repos : [a.space ?? (repos.length === 1 ? repos[0] : "")];
  const summary: string[] = [], snapshot: unknown[] = [];
  let machine = false;
  for (const id of targets) {
    if (!repos.includes(id)) throw new HttpError(403, "请指定本次交办中的一个仓库");
    const root = (await findSpace(app, id))?.rootPath;
    if (!root) throw new HttpError(403, "本次交办缺少仓库");
    const wt = trees.find(t => t.space === id && t.commits);
    const selected = !a.spaces || a.spaces.includes(id);
    const remote = git(root, ["remote", "get-url", "--push", "--all", "origin"]);
    const finish = name === "apply_code_run" && !a.keep_going;
    const push = name === "code_git_action" ? a.action !== "commit" :
      name === "apply_code_run" && selected && !!wt && (a.keep_going || git(root, ["remote", "get-url", "origin"]).ok);
    const merge = finish && selected && !!wt && !push;
    const commit = name === "code_git_action" ? a.action !== "push" : selected && squash;
    if (name === "code_branch") await inScope(ctx, id, "工作分支", "coding.branches.edit");
    if (finish) await inScope(ctx, id, "交办", "coding.apply");
    if (push) await inScope(ctx, id, "远端分支", "coding.push");
    if (merge) await inScope(ctx, id, "目标分支", "coding.merge");
    if (commit) await inScope(ctx, id, "提交", "coding.commit");
    if (rewrite && selected) await inScope(ctx, id, "提交历史", "coding.rewrite");
    if (!member || !selected) continue;
    if (name === "code_git_action") receiver(ctx, work, id);
    if (commit && sandbox && !(await commitAs(app, first.id)).length) throw new HttpError(403, "请先设置自己的 Git 提交身份");
    if (push && remote.stdout.trim().split("\n").length > 1) throw new HttpError(403, "仓库有多个推送地址，请先核对");
    if (push && sandbox && await needsLentGit(app, userId, root)) machine = true;
    const tip = wt && tipOf(root, wt.branch);
    const checkout = wt && checkedOutAt(root, wt.branch, wt.slot ?? wt.path);
    machine ||= !!(a.action === "checkout_main" || (name === "code_branch" || squash) && checkout || !sandbox && (commit || push));
    summary.push(`${id} ${wt?.branch ?? ""} ${tip?.slice(0, 12) ?? ""}${push ? " 推送到 origin" : merge ? " 本地合入" : ""}`);
    snapshot.push([id, root, wt?.branch, tip, checkout, remote.stdout, git(root, ["remote", "get-url", "--all", "origin"]).stdout]);
  }
  if (!member) return null;
  if (name === "apply_code_run" && !branch)
    for (const t of await codeApplyTargets(app, a.run_id)) {
      if (!repos.includes(t.space)) throw new HttpError(403, "存在未授权仓库");
      isolated(ctx, first.id, t.space, t.path);
    }
  const approvalTarget = createHash("sha256").update(JSON.stringify([name, first.id, snapshot])).digest("hex");
  if (ctx.approvalTarget && ctx.approvalTarget !== approvalTarget) throw new HttpError(409, "审批后工作分支或推送目标已变化，请重新确认");
  const scoped = { ...ctx, approvalTarget };
  const detail = summary.join("\n");
  if (rewrite) {
    const wait = await confirmAction(scoped, name, a, `确认${squash ? "压缩提交" : ""}${a.force ? "覆盖远端分支" : ""}？\n${detail}\n${JSON.stringify(a)}`);
    if (wait) return wait;
  }
  if (machine) {
    const wait = await hostConsent(scoped, name, a, `使用本机 Git 或主工作区执行 ${name}\n${detail}`);
    if (wait) return wait;
  }
  await audit(app, userId, "code.delivery", first.id, { name, repos: targets, action: a.action, rewrite, machine, runId: ctx.runId });
  return null;
}
