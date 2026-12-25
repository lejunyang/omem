import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { activeUser, findUser, nameForOthers } from "../../../core/users.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { captureSpace } from "../../identity/capture-space.ts";
import { audit } from "../../identity/permissions.ts";
import type { AskOption } from "../asks.ts";

/**
 * 贴在群里的下一步按钮（docs/v2/loops/situations.md）：群里的 omem 成员都能点。谁点就当成这个人在群里对机器人说了那句话，
 * 按他自己的权限和登录做，回答落在卡片下面。每个按钮只做一次，别的按钮留着；卡上写谁点的。
 */
export type StepsTaken = Record<number, { by: string; at: string }>;
/** 存在提问的 context.steps 里。`round`：哪一次持续跟进附的，新的一张替掉旧的。 */
export type GroupSteps = { channel: string; chatId: string; round: string; taken: StepsTaken };

/** 同一次跟进又附了新的下一步，或者跟进结束了：旧卡上的按钮不再能点。 */
export async function closeGroupSteps(app: App, round: string, why: string) {
  const { lapseAsk } = await import("../asks.ts");
  for (const { id } of await all<{ id: string }>(app.db, "select id from asks where status='pending' and kind='suggestion' and json_extract(context,'$.steps.round')=?", round)) await lapseAsk(app, id, why, "已过期");
}

const NOT_MEMBER = "只有这个群里的 omem 成员能点";

/** `at`：从哪个群的哪张卡片点的；网页上只有这次跟进的本人能点。 */
export async function takeGroupStep(app: App, id: string, input: { choice?: number | null; by: string; at?: { chatId: string | null; messageId?: string | null } }) {
  const { getAsk, redrawAsk } = await import("../asks.ts");
  const choice = input.choice ?? -1;
  const taken = await withinTx(app.db, async () => {
    const row = await one<{ status: string; user_id: string; options: string; context: string; run_id: string | null }>(app.db, "select status,user_id,options,context,run_id from asks where id=?", id);
    if (!row) throw new HttpError(404, `没有这个提问：${id}`);
    const steps = json<{ steps?: GroupSteps }>(row.context, {}).steps!, options = json<AskOption[]>(row.options, []);
    if (row.status !== "pending") throw new HttpError(409, "这张卡已经过期了");
    const option = options[choice];
    if (!option) throw new HttpError(400, "没有这个选项");
    const user = await findUser(app, input.by);
    if (!activeUser(user) || user!.kind !== "person" || user!.role === "observer" || !(input.at ? input.at.chatId === steps.chatId : input.by === row.user_id)) throw new HttpError(403, NOT_MEMBER);
    const before = steps.taken[choice];
    if (before) throw new HttpError(409, `${await nameForOthers(app, before.by)}已经点过这一步`);
    const next = { ...steps, taken: { ...steps.taken, [choice]: { by: input.by, at: now() } } };
    const done = options.every((_, n) => next.taken[n]);
    await run(app.db, `update asks set context=json_set(context,'$.steps',json(?)), status=?, answer=?, answered_at=?, answered_by=?, consumed=1 where id=?`,
      JSON.stringify(next), done ? "answered" : "pending", done ? "都已经点过" : null, done ? now() : null, done ? input.by : null, id);
    await audit(app, input.by, "ask.group-step", id, { step: option.label, chatId: steps.chatId, askRunId: row.run_id });
    return { steps, option };
  });
  const { steps, option } = taken;
  try {
    const { receive } = await import("../../agent/session/inbox.ts");
    const r = await receive(app, { channel: steps.channel, chatId: steps.chatId, isGroup: true, userId: input.by, spaceId: await captureSpace(app, steps.channel, steps.chatId, input.by),
      text: `${option.message ?? option.label}\n\n（点了群里的下一步按钮。先读这个群最近的消息，再只做这一步，结果写给群里看。）`,
      ...(input.at?.messageId ? { externalMessageId: input.at.messageId } : {}), mergeMs: 0, postAnswer: true, meta: { groupStep: { askId: id, step: choice } } });
    if (!r.runId) throw new HttpError(409, r.reply || "助手没有启动，请稍后再试");
  } catch (e) {
    // 没有跑起来：按钮还给大家。
    const fresh = json<{ steps?: GroupSteps }>((await one<{ context: string }>(app.db, "select context from asks where id=?", id))?.context, {}).steps ?? steps;
    const { [choice]: _, ...rest } = fresh.taken;
    await run(app.db, "update asks set status='pending', answer=null, answered_at=null, answered_by=null, context=json_set(context,'$.steps',json(?)) where id=?", JSON.stringify({ ...fresh, taken: rest }), id);
    throw e;
  }
  await redrawAsk(app, id);
  return getAsk(app, id);
}
