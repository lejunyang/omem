import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { localStamp, now, truncate } from "../../core/util.ts";
import { attachBrief, todayTitle } from "../../context/items/today.ts";
import { todayOn } from "../../context/items/today-time.ts";
import { itemLessons } from "../../context/items/work/auto.ts";
import { listItems } from "../../context/items/store.ts";
import { changeKinds, codeLines, flowLines, itemLines, meetingLines, metricLines, NO_CHANGE, workChanges } from "../../context/work/changes.ts";
import { workStateBrief } from "../../context/work/work-state.ts";
import { agent } from "../../kernel/agent/jobs/role.ts";
import type { RunContext } from "../../kernel/agent/run/runs.ts";
import { replyOf } from "../../kernel/agent/types.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { personalContextSpaces } from "../../kernel/identity/context-ownership.ts";
import { requireHostJob } from "../../kernel/identity/space-jobs.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";

/** 工作日早上的简报：期间的变化取自共用的清单（context/work/changes.ts），没有变化的一段写明，不让 Agent 再查。 */
export async function dailyBrief(ctx: RunContext, readsSince: (app: App, since: string) => string | Promise<string>) {
  const app = ctx.app;
  const { userId, spaceId } = await requireHostJob(app, ctx.run);
  const spaces = await personalContextSpaces(app, userId);
  const until = now();
  const since = (await one<{ value: string }>(app.db, "select value from kv where key = 'brief_at'"))?.value ?? new Date(Date.now() - 86400_000).toISOString();
  const items = await listItems(app, { status: "active", userId });
  const list = { userId, spaces, since, until, newest: true, alone: true };
  const { changes } = await workChanges(app, { ...list, kinds: changeKinds.work, limit: 500 });
  // Pages the nightly reading brought from mapped knowledge bases are backlog, not changes: one line below says how many.
  const fresh = (await workChanges(app, { ...list, kinds: changeKinds.materials, limit: 60, skipBacklog: true })).changes.reverse();
  const runs = await all<{ id: string; kind: string; title: string; status: string }>(app.db, "select id, kind, title, status from runs where finished_at > ? and coalesce(beneficiary_id,user_id,?)=? and kind in ('wiki-plan','wiki-write','ingest') order by finished_at desc limit 30", since, userId, userId);
  const exploration = (await Promise.all(extensions("briefSections").map((section) => section(app, since, until)))).filter(Boolean).join("\n\n");
  // What the owner is working on these weeks (work-state.ts): the brief prepares the next step of each line where it can.
  const lines = await workStateBrief(app, 4000);
  // With 今天 on, the brief is that card's first paragraph (items/today.ts attachBrief), not a notification of its own.
  const merged = todayOn(app);
  const moved = (title: string, rows: string[]) => `${title}：\n${rows.join("\n") || NO_CHANGE}`;
  const task = [
    merged
      ? "这次并进“今天”：写好的简报是早上“今天”那张卡的开头一段，宿主放进去。不要调用 notify；最后一条消息只写简报正文，按角色说明里“并进今天”的写法。"
      : "这次单独发：按角色说明的结构写，最后调用 notify。",
    `时间范围：${since} 至今`,
    exploration,
    lines ? `本人近况（他这段时间在推进的线；按角色说明先替他备好今天用得上的）：\n${lines}` : "",
    `进行中的事项（${items.length}）：\n${items.map((i) => `- ${i.id} [${i.kind}/${i.status}] ${i.title}${i.dueAt ? " 截止 " + i.dueAt : ""}${i.remindAt ? " 提醒 " + i.remindAt : ""}${i.waitingOn ? " 等待 " + i.waitingOn : ""}（更新于 ${localStamp(i.updatedAt, app.config.timezone)}）`).join("\n") || "（无）"}`,
    moved("期间事项的变化", itemLines(changes).slice(0, 30)),
    moved("期间流程的进展", (await flowLines(app, changes)).slice(0, 15)),
    moved("期间编码交办和评审的进展", codeLines(changes).slice(0, 30)),
    moved("期间的会议", meetingLines(app, changes).slice(-20)),
    moved("期间越过门槛的指标", metricLines(changes)),
    moved(`期间新增或更新的材料（${fresh.length}）`, fresh.map((c) => `- ${c.about} ${c.source!.space_id}:${c.source!.uri}「${c.title}」(${c.source!.kind}，${c.text})`)),
    moved("期间完成的后台运行", runs.map((r) => `- ${r.id} [${r.kind}/${r.status}] ${r.title}`)),
    await (async () => {
      const kb = await readsSince(app, since);
      return kb ? `飞书知识库：上次简报以来${kb}，已交给整理。简报里用一句话提到。` : "";
    })(),
    await (async () => {
      const s = await extensions("studySummary")[0]?.(app, userId);
      return s?.due ? `学习：${s.due} 张卡片到期待复习（共 ${s.total} 张，今天已复习 ${s.reviewedToday} 张），简报里提一句并给出“学习”页入口。` : "";
    })(),
    await itemLessons(app, "brief"),
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await agent(ctx, "brief", spaceId, task, spaces, spaces, merged ? ["notify"] : undefined);
  await run(app.db, "insert into kv(key,value) values('brief_at', ?) on conflict(key) do update set value = excluded.value", until);
  if (!merged) return { summary: r.text.trim() };
  const text = replyOf(r).trim();
  const where = await attachBrief(app, text);
  // The morning's card was answered before the brief was done: it goes out as it did before 今天.
  if (where === "late" && text) await notify(app, { userId, title: `简报 · ${todayTitle(app).replace(/^今天 · /, "")}`, body: truncate(text, 1500), runId: ctx.run.id, agentInitiated: true });
  return { summary: text, today: where };
}
