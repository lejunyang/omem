import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { HttpError, now } from "../../../core/util.ts";
import { activeUser, canWrite, findUser } from "../../../core/users.ts";
import { can, isOwner } from "../../../kernel/identity/permissions.ts";
import { runReadScope, runUser } from "../../../kernel/identity/run-subjects.ts";
import { readableSourceQuery, sourceVisible } from "../../../kernel/identity/visibility.ts";
import { privateFilter } from "../../../kernel/identity/visibility/private.ts";
import { getSource } from "../../../context/sources/store.ts";
import { learningProgress, studyStats } from "../cards.ts";
import { getGoal, localClock, scheduledGoals, upsertGoal } from "../goals.ts";
import { createRun, listRuns, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { agent } from "../../../kernel/agent/jobs/role.ts";

async function canStudy(app: App, userId: string, spaceId: string) {
  return activeUser(await findUser(app, userId)) && await can(app, userId, "sources.view", spaceId) && await canWrite(app, userId, spaceId);
}

async function learningAccount({ app, run }: RunContext) {
  const userId = await runUser(app, run.id);
  const { spaceId } = run;
  if (!spaceId || !await canStudy(app, userId, spaceId) || !(await runReadScope(app, run.id, [spaceId])).length)
    throw new HttpError(403, "这次运行不能在该空间出卡");
  return { userId, spaceId };
}

export async function tutor(ctx: RunContext) {
  const { userId, spaceId } = await learningAccount(ctx);
  const { sourceIds, focus } = ctx.run.input as { sourceIds: string[]; focus?: string };
  const list = await seqMap(sourceIds, async (id) => {
    const s = await getSource(ctx.app, id);
    if (s.spaceId !== spaceId || s.deletedAt || await sourceVisible(ctx.app, userId, s.id) !== true) throw new HttpError(404, "学习材料不存在或不可读");
    return `- ${s.id} ${s.uri}「${s.title}」`;
  });
  const r = await agent(ctx, "tutor", spaceId, `材料：\n${list.join("\n")}${focus ? `\n\n学习重点：${focus}` : ""}`, [spaceId], [spaceId]);
  return { summary: r.text.trim() };
}

/**
 * Daily feed for a learning goal: new cards from material that arrived in the
 * goal's space since the last feed, plus another angle on cards that keep
 * being forgotten.
 */
export async function feedGoal(ctx: RunContext) {
  const { goalId } = ctx.run.input as { goalId: string };
  const { userId, spaceId } = await learningAccount(ctx);
  const g = await getGoal(ctx.app, goalId);
  if (g.userId !== userId || g.spaceId !== spaceId || g.status !== "active") throw new HttpError(409, "学习目标已停用或不属于这次运行");
  const visible = await isOwner(ctx.app, userId) ? null : await readableSourceQuery(ctx.app, userId, spaceId);
  const own = await privateFilter(ctx.app, userId, "sources");
  const since = g.lastFedAt ?? new Date(Date.now() - 7 * 86400_000).toISOString();
  const fresh = await all<{ id: string; uri: string; title: string; kind: string }>(
    ctx.app.db,
    `select id, uri, title, kind from sources where space_id = ? and updated_at > ? and deleted_at is null and kind != 'conversation'
      and ${own.sql} ${visible ? `and id in (${visible.sql})` : ""} order by updated_at desc limit 20`,
    spaceId, since, ...own.params, ...(visible?.params ?? []),
  );
  const p = await learningProgress(ctx.app, { goalId: g.id, userId: g.userId });
  await upsertGoal(ctx.app, g.id, { userId: g.userId, lastFedAt: now() });
  if (!fresh.length && !p.weak.length) return { quiet: true, summary: "没有新材料，也没有反复忘记的卡" };
  const task = [
    `学习目标 ${g.id}：${g.title}${g.detail ? `\n${g.detail}` : ""}`,
    `今天最多新建 ${g.dailyNew} 张卡片，create_card 时带 goal=${g.id}。`,
    fresh.length ? `上次出卡以来新进入的材料：\n${fresh.map((s) => `- ${s.id} ${s.uri}「${s.title}」(${s.kind})`).join("\n")}` : "没有新材料。",
    p.weak.length ? `反复忘记的卡（可以换个角度、补例句或拆成更小的卡，不要重复原卡）：\n${p.weak.map((w) => `- ${w.front}（忘了 ${w.lapses} 次）`).join("\n")}` : "",
    `近 30 天：复习 ${p.reviews} 次，记住率 ${p.recall === null ? "—" : Math.round(p.recall * 100) + "%"}。`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await agent(ctx, "tutor", spaceId, task, [spaceId], [spaceId]);
  return { summary: r.text.trim() };
}

/** Every 15 minutes: feed goals once a day, remind at each goal's time when cards are due. */
export async function learningTick(app: App) {
  const clock = localClock(app);
  for (const g of await scheduledGoals(app)) {
    if (!await canStudy(app, g.userId, g.spaceId)) continue;
    const fedToday = g.lastFedAt && localClock(app, new Date(g.lastFedAt)).date === clock.date;
    const [h, m] = g.remindAt.split(":").map(Number);
    const remindMin = h * 60 + m;
    // Feed a couple of hours before the reminder so new cards are ready.
    if (!fedToday && clock.minutes >= Math.max(0, remindMin - 120) && !(await listRuns(app, { kind: "learn-feed", status: "queued" })).some((r) => r.input.goalId === g.id))
      await createRun(app, { kind: "learn-feed", spaceId: g.spaceId, title: `学习出卡：${g.title}`, input: { goalId: g.id }, userId: g.userId });
    const remindedToday = g.lastRemindedAt && localClock(app, new Date(g.lastRemindedAt)).date === clock.date;
    if (!remindedToday && clock.minutes >= remindMin) {
      const s = await studyStats(app, { goalId: g.id, userId: g.userId });
      await upsertGoal(app, g.id, { userId: g.userId, lastRemindedAt: now() });
      if (s.due)
        await notify(app, {
          title: `该复习了：${g.title}`,
          body: `${s.due} 张卡到期（今天已复习 ${s.reviewedToday} 张）。在聊天里发 /review 开始，或打开“学习”页。`,
          link: "#/learn",
          userId: g.userId,
        });
    }
  }
}
