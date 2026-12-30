import type { App } from "../../../core/app.ts";
import { one, setKv, withinTx } from "../../../core/db.ts";
import { HttpError, sameJson, truncate } from "../../../core/util.ts";
import { audit } from "../../identity/permissions.ts";
import { createRun, runUser, addRunEvent, type RunContext } from "../../agent/run/runs.ts";
import { moduleEnabled } from "../../modules/switch.ts";
import { digest } from "../../agent/commands/operation-policy.ts";
import { cardTools, checkPlan, planAccess, type CardOrigin, type CardPlan } from "./plan.ts";

const key = (source: CardOrigin) => `card-action:${source.kind}:${source.id}`;

export async function queueCard(app: App, by: string, origin: CardOrigin, plan: CardPlan) {
  checkPlan(plan, by);
  await planAccess(app, plan.scope);
  return withinTx(app.db, async () => {
    const job = await createRun(app, {
      userId: by, spaceId: plan.scope.spaceId, kind: "actions-execute", lane: key(origin),
      title: `卡片确认 · ${truncate(plan.calls.map(c => c.effect).join("、"), 70)}`,
      input: { origin, plan, spaces: [plan.scope.spaceId], ...(plan.scope.itemId && { itemId: plan.scope.itemId }) },
    });
    // Unique per choice card (per step in a form). A retried run with a new ID has no approval.
    const receipt = digest([job.id, by, origin, plan]);
    if (!await setKv(app.db, key(origin), receipt, false)) throw new HttpError(409, "这次操作已确认过，不能重复执行");
    await audit(app, by, "card.confirm", job.id, { ...origin, receipt, tools: plan.calls.map(c => c.tool) });
    return job.id;
  });
}

export async function executeCard({ app, run: job, signal }: Pick<RunContext, "app" | "run" | "signal">) {
  const { origin, plan } = job.input as { origin: CardOrigin; plan: CardPlan };
  const user = await runUser(app, job.id);
  const receipt = await one<{ value: string }>(app.db, "select value from kv where key=?", key(origin));
  if (receipt?.value !== digest([job.id, user, origin, plan]) || job.spaceId !== plan.scope.spaceId)
    throw new HttpError(403, "卡片确认与本次操作不匹配");
  if (!await setKv(app.db, `card-started:${job.id}`, receipt.value, false))
    return { summary: "这次操作已启动，不能自动重做。请核对运行里的回执。", repeated: true, completed: 0 };
  const tools = cardTools();
  const results: string[] = [];
  let problem = "";
  try {
    const validate = async () => {
      signal.throwIfAborted();
      checkPlan(plan, user);
      if (plan.scope.module && !moduleEnabled(plan.scope.module)) throw new Error("原卡片所属模块已关闭");
      await planAccess(app, plan.scope);
      await tools.validate(app, plan, origin, job.id);
    };
    await validate();
    for (const call of plan.calls) {
      const checked = await tools.prepare(app, plan.scope, call, job.id);
      if (!sameJson(checked, call)) throw new Error(`${call.tool} 的身份、参数或审批规则有变化，请重新确认`);
    }
    for (const call of plan.calls) {
      await validate();
      const out = await tools.execute(app, plan.scope, call, job.id);
      if (out.isError) throw new Error(out.text);
      if (out.pendingApproval) throw new Error(out.text);
      results.push(`${call.effect} · ${truncate(out.text, 320)}`);
    }
  } catch (e) {
    problem = truncate((e as Error).message, 450) || "没有收到成功回执";
  }
  const summary = [...results, ...(problem ? [`已执行 ${results.length}/${plan.calls.length}，已停止。\n${problem}`] : [])].join("\n\n");
  await addRunEvent(app, job.id, "status", { text: summary });
  await audit(app, user, "card.execute", job.id, { receipt: receipt.value, completed: results.length, total: plan.calls.length, result: problem ? "stopped" : "submitted" });
  await tools.finish(app, plan, origin, job.id, summary, !problem);
  return { summary, completed: results.length, ...(problem && { problem }) };
}
