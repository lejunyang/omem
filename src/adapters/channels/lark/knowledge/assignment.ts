import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { HttpError } from "../../../../core/util.ts";
import { ownerAssist } from "../../../../kernel/identity/member-assist.ts";
import { createRun } from "../../../../kernel/agent/run/runs.ts";
import { createAsk, registerAskAction } from "../../../../kernel/asks/asks.ts";
import { audit, requirePerm } from "../../../../kernel/identity/permissions.ts";
import { runReadScope } from "../../../../kernel/identity/run-subjects.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { mustKb } from "./bases.ts";

const handler = "lark-kb-assignment";

async function check(app: App, userId: string, kbId: string, space: string) {
  await requirePerm(app, userId, "lark.knowledge.suggest");
  await requirePerm(app, userId, "sources.edit", space);
  await requirePerm(app, userId, "capture.route", space);
  const kb = await mustKb(app, kbId), target = await findSpace(app, space);
  if (!target || ["personal", "repo", "worktree"].includes(target.kind)) throw new HttpError(403, "请选择能归入材料的团队空间");
  if (kb.goneAt || kb.spaceType === "my_library" || !["new", "later"].includes(kb.status))
    throw new HttpError(409, "只能分配待判断的知识库，不能分配个人文档库");
  return { kb, target };
}

/** The catalogue holder chooses a single entry to share. The recipient accepts before their assistant runs. */
export async function offerScout(app: App, kbId: string, userId: string, space: string) {
  const { kb, target } = await check(app, userId, kbId, space);
  const issuer = (await hostAccount(app)).userId;
  if (issuer === userId) throw new HttpError(400, "请选择接收任务的成员");
  const ask = await createAsk(app, {
    userId, runId: null, context: { handler, kbId, space, issuer },
    question: `请你的助手判断知识库《${kb.name}》是否归入「${target.name}」？只提供这本知识库的名称、简介和该空间的说明，建议交给知识库管理人确认。会使用你的助手额度。`,
    options: [{ label: "同意" }, { label: "不处理" }], allowText: false,
  });
  await audit(app, issuer, "knowledge.assign", kbId, { space, userId, ask: ask.id });
  return { askId: ask.id };
}

registerAskAction(handler, async (app, ask, context) => {
  if (ask.answeredBy !== ask.userId || context.issuer !== (await hostAccount(app)).userId) throw new HttpError(403, "只能自己接受分配");
  if (ask.choice !== 0) return "没有安排归类任务";
  const kbId = String(context.kbId), spaceId = String(context.space), userId = ask.userId;
  await check(app, userId, kbId, spaceId);
  const job = await createRun(app, { kind: "kb-scout", userId, spaceId, title: "给分配的飞书知识库提归属建议",
    input: { kbIds: [kbId], assignment: ask.id, spaces: [spaceId], accountUses: ownerAssist(app, userId).uses } });
  return `已安排归类任务 ${job.id}`;
});

export async function assignedScout(app: App, runId: string, userId: string) {
  const row = await one<{ space_id: string; input: string }>(app.db,
    "select space_id,input from runs where id=? and kind='kb-scout' and user_id=?", runId, userId);
  const { kbIds: ids, assignment } = row ? JSON.parse(row.input) : {};
  const accepted = typeof assignment === "string" && await one<{ context: string }>(app.db,
    "select context from asks where id=? and user_id=? and answered_by=user_id and status='answered' and choice=0", assignment, userId);
  const grant = accepted && JSON.parse(accepted.context);
  if (!row || grant?.handler !== handler || !Array.isArray(ids) || ids.length !== 1 || grant.kbId !== ids[0] || grant.space !== row.space_id ||
      grant.issuer !== (await hostAccount(app)).userId || !(await runReadScope(app, runId, [row.space_id])).length)
    throw new HttpError(403, "只有本机账号的全库任务或本人接受的指定知识库任务可用");
  const { kb, target } = await check(app, userId, ids[0], row.space_id);
  return { userId, spaceId: target.id, assigned: true as const,
    task: `判断知识库 ${kb.id}《${kb.name}》是否归入 ${target.id}「${target.name}」。仅提交建议，等待确认。\n知识库简介：${kb.description ?? ""}\n空间说明：${target.description ?? ""}` };
}
