import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { now } from "../../../core/util.ts";
import { getSource } from "../../../context/sources/store.ts";
import { learningProgress, studyStats } from "../cards.ts";
import { getGoal, listGoals, localClock, upsertGoal } from "../goals.ts";
import { createRun, listRuns, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { agent } from "../../../kernel/agent/jobs/role.ts";

// -------------------------------------------------------------------- tutor

export async function tutor(ctx: RunContext) {
  const { sourceIds, focus } = ctx.run.input as { sourceIds: string[]; focus?: string };
  const list = sourceIds.map((id) => {
    const s = getSource(ctx.app, id);
    return `- ${s.id} ${s.uri}「${s.title}」`;
  });
  const r = await agent(ctx, "tutor", ctx.run.spaceId!, `材料：\n${list.join("\n")}${focus ? `\n\n学习重点：${focus}` : ""}`);
  return { summary: r.text.trim() };
}

/**
 * Daily feed for a learning goal: new cards from material that arrived in the
 * goal's space since the last feed, plus another angle on cards that keep
 * being forgotten.
 */
export async function feedGoal(ctx: RunContext) {
  const { goalId } = ctx.run.input as { goalId: string };
  const g = getGoal(ctx.app, goalId);
  const since = g.lastFedAt ?? new Date(Date.now() - 7 * 86400_000).toISOString();
  const fresh = all<{ id: string; uri: string; title: string; kind: string }>(
    ctx.app.db,
    "select id, uri, title, kind from sources where space_id = ? and updated_at > ? and deleted_at is null and kind != 'conversation' order by updated_at desc limit 20",
    g.spaceId,
    since,
  );
  const p = learningProgress(ctx.app, { goalId: g.id, userId: g.userId });
  upsertGoal(ctx.app, g.id, { lastFedAt: now() });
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
  const r = await agent(ctx, "tutor", g.spaceId, task, [g.spaceId]);
  return { summary: r.text.trim() };
}

/** Every 15 minutes: feed goals once a day, remind at each goal's time when cards are due. */
export function learningTick(app: App) {
  const clock = localClock(app);
  for (const g of listGoals(app, { status: "active" })) {
    const fedToday = g.lastFedAt && localClock(app, new Date(g.lastFedAt)).date === clock.date;
    const [h, m] = g.remindAt.split(":").map(Number);
    const remindMin = h * 60 + m;
    // Feed a couple of hours before the reminder so new cards are ready.
    if (!fedToday && clock.minutes >= Math.max(0, remindMin - 120) && !listRuns(app, { kind: "learn-feed", status: "queued" }).some((r) => r.input.goalId === g.id))
      createRun(app, { kind: "learn-feed", spaceId: g.spaceId, title: `学习出卡：${g.title}`, input: { goalId: g.id }, userId: g.userId });
    const remindedToday = g.lastRemindedAt && localClock(app, new Date(g.lastRemindedAt)).date === clock.date;
    if (!remindedToday && clock.minutes >= remindMin) {
      const s = studyStats(app, { goalId: g.id, userId: g.userId });
      upsertGoal(app, g.id, { lastRemindedAt: now() });
      if (s.due)
        notify(app, {
          title: `该复习了：${g.title}`,
          body: `${s.due} 张卡到期（今天已复习 ${s.reviewedToday} 张）。在聊天里发 /review 开始，或打开“学习”页。`,
          link: "#/learn",
          userId: g.userId,
        });
    }
  }
}
