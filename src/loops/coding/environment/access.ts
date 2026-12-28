import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { canAccessRun, isOwner, requireDelegateRun } from "../../../kernel/identity/permissions.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { requireCodeUser } from "../review-decisions.ts";
import { lastRound } from "../tasks/store.ts";

/** Resolve the target from persisted rounds, never from a path, command or actor in a request. */
export async function environmentTarget(app: App, id: string, actor: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const given = await getRun(app, id);
  if (given.kind !== "code") throw new HttpError(400, "请选择编码交办的运行。");
  const first = given.input.continueFrom ? await getRun(app, String(given.input.continueFrom)) : given;
  const person = await runUser(app, first.id);
  if (actor !== person && !await isOwner(app, actor)) throw new HttpError(403, "只能处理自己发起的交办。");
  const latest = await lastRound(app, first.id);
  if (id !== first.id && id !== latest.id) throw new HttpError(409, "这次交办已有新一轮，请刷新。");
  for (const target of first.id === latest.id ? [first] : [first, latest]) {
    if (!await canAccessRun(app, actor, target.id, "code.review.view")) throw new HttpError(404, "找不到交办。");
    await requireDelegateRun(app, actor, target.id);
    await requireCodeUser(app, target, person);
  }
  if (first.output.appliedAt || first.output.discardedAt || first.output.supersededBy)
    throw new HttpError(409, "交办已结束，不能再操作工作区。");
  return { first, latest, person };
}
