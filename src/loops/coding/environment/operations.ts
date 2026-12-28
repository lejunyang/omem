import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, type Run } from "../../../kernel/agent/run/runs.ts";
import { checkCommandOf } from "../checks/code-check-state.ts";
import { activeRecheck } from "../checks/recheck-guard.ts";
import { queueRecheck } from "../checks/recheck.ts";
import { environmentTarget } from "./access.ts";
import { environmentWaitView, waitingForEnvironment, wakeEnvironment } from "./wait.ts";

export const requestSchema = z.object({
  action: z.enum(["status", "check", "repair", "resume"]),
  spaces: z.array(z.string().min(1)).min(1).max(50).optional(),
}).strict();

async function waitingRun(app: App, latest: Run, active?: string) {
  if (active) return getRun(app, active);
  const review = await one<{ id: string }>(app.db,
    "select id from runs where parent_id=? and kind='review' and status in ('queued','running') order by created_at desc limit 1", latest.id);
  return review ? getRun(app, review.id) : latest;
}

export async function environmentAction(app: App, actor: string, id: string, req: z.infer<typeof requestSchema>) {
  const { first, latest } = await environmentTarget(app, id, actor);
  const active = await activeRecheck(app, first.id);
  const current = await waitingRun(app, latest, active);
  const wait = current.status === "queued" || current.status === "running" ? waitingForEnvironment(current) : null;
  if (req.action === "status") {
    const recent = await one<{ id: string; status: string }>(app.db,
      "select id,status from runs where parent_id=? and kind='coding-check' order by created_at desc limit 1", first.id);
    const check = recent ? await getRun(app, recent.id) : null;
    const checkable: string[] = [];
    if (first.input.taskMode && !first.input.branches && latest.status === "done" && !active && current.id === latest.id && Array.isArray(latest.output.repos)) {
      for (const { space } of latest.output.repos) if (typeof space === "string" && (await checkCommandOf(app, latest, space))?.trim()) checkable.push(space);
    }
    const visible = (await environmentWaitView(app, current))?.wait;
    return { runId: latest.id, checkable, environments: latest.output.environments ?? [], wait: visible ?? null, waitingRun: visible ? current.id : null,
      active: active ?? null, check: check && check.input.codeRunId === latest.id ?
        { ...recent, passed: check.output.passed, results: check.output.results, error: check.error } : null,
      canCheck: checkable.length > 0,
    };
  }
  if (req.action === "resume" || req.action === "repair" && wait) {
    if (!wait || req.spaces) throw new HttpError(409, "只能继续正在等待环境的整轮交办。");
    const changed = await wakeEnvironment(app, current.id, actor, { repair: req.action === "repair", key: wait.key });
    return { runId: current.id, text: changed ? "已安排原运行从等待处继续。" : "原运行已在恢复。" };
  }
  const task = await queueRecheck(app, latest.id, actor, { spaces: req.spaces, repair: req.action === "repair" });
  return { runId: task.id, text: "已排队重新检查，不占编码轮数。检查结束前不能确认推送。" };
}
