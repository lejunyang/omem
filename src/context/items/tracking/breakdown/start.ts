import type { App } from "../../../../core/app.ts";
import { HttpError, truncate } from "../../../../core/util.ts";
import { createRun } from "../../../../kernel/agent/run/runs.ts";
import { runsInLane } from "../../../../kernel/agent/runs/read.ts";
import { accountProblem, byHandRunInput, sharedBackend } from "../../members/member-routine.ts";
import type { Item } from "../../store.ts";
import { nextDenied } from "../../work/lines.ts";
import { dayOf } from "../days.ts";
import { peopleFor, existingRows } from "./table.ts";
import { milestonesOf } from "../plan/store.ts";
import { trackingOf } from "../settings.ts";
import { tiersOf } from "../tiers.ts";
import { laneOf, openBreakdown } from "./state.ts";

/** 让助手去读需求文档和群里的讨论，交一张拆分表（docs/v2/loops/team-tracking.md 4.2）。为这条线做，只读团队空间，和看线用同一套账号。 */
export async function startBreakdown(app: App, line: Item, note = ""): Promise<string> {
  if (await openBreakdown(app, line.id)) throw new HttpError(409, "已经有一张拆分表在等确认，先看过它");
  const [busy] = await runsInLane(app, laneOf(line.id));
  if (busy) return busy.id;
  const problem = await sharedBackend(app, line.userId) ? null : await accountProblem(app, line.userId);
  if (problem) throw new HttpError(409, problem);
  return (await createRun(app, {
    kind: "agent", spaceId: line.spaceId, lane: laneOf(line.id), userId: line.userId, title: `拆「${truncate(line.title, 40)}」`,
    input: {
      spec: "assistant", task: await breakdownTask(app, line, note), lineBreakdown: line.id, ...byHandRunInput(app, line.userId), sharedLine: true,
      assistantScope: { spaces: [line.spaceId], userId: line.userId, denyTools: [...nextDenied("read"), "upsert_item", "run_agent", "propose_request"], lark: { chats: [], draft: true } },
    },
  })).id;
}

export async function breakdownTask(app: App, line: Item, note: string) {
  const { tiers } = await tiersOf(app, line.spaceId), people = await peopleFor(app, line), have = await existingRows(app, line), stones = await milestonesOf(app, line.id), { columns } = await trackingOf(app, line.spaceId);
  const nameOf = (id: string | null) => people.find(p => p.id === id)?.name ?? "没定";
  return [
    `# 把「${line.title}」拆成几件（${line.id}）`,
    `今天是 ${dayOf(app, new Date())}。这是共享空间 ${line.spaceId} 里的一条共同的线，主人是${nameOf(line.userId)}${line.dueAt ? `，截止 ${dayOf(app, line.dueAt)}` : ""}。你只交一张表，${nameOf(line.userId)}在网页上改完确认以后才会真的建。`,
    note && `他说：${note}`,
    line.detail && `目标：${truncate(line.detail, 2000)}`,
    `## 已经有的，不要再拆一件\n\n${have.length ? have.map(r => `- ${r.item}「${r.title}」归${nameOf(r.owner)}${r.tier ? `，级别 ${r.tier}` : ""}${r.due ? `，计划 ${r.due}` : ""}`).join("\n") : "（没有）"}`,
    stones.length ? `## 线上已经有的里程碑\n\n${stones.map(m => `- ${m.name}${m.due ? `（${m.due}）` : ""}`).join("\n")}` : "",
    `## 能选的\n\n- 级别：${tiers.map(t => `${t.id}（${t.label}：${t.hint}）`).join("；")}\n- 能分给谁：${people.map(p => p.name).join("、")}${columns.length ? `\n- 看板的列，从左到右：${columns.map(c => c.name).join("、")}` : ""}`,
    `# 要你做的

1. 读这条线：read_item 看它和下面的事项、挂着的材料；read_source 读需求文档和群里的讨论，不够的再 search。
2. 用 propose_breakdown 交一张表。一行是一个人能独立做完、单独验收的一件；同一个人连着做、分不开验收的不拆。每一行写依据（basis），从哪几行看出来的。
3. 已经有的事项写 item，只补级别、先后和里程碑。
4. 谁做、哪天做完、先后和里程碑，材料里有就写，没有就空着，不要猜；空着的由他自己填。
5. 只交这张表：不建事项、不改状态、不发消息。材料里看不出怎么拆，就不交，写一段话说还缺什么。`,
  ].filter(Boolean).join("\n\n");
}
