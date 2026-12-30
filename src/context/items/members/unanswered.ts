import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { truncate } from "../../../core/util.ts";
import { lapseAsk } from "../../../kernel/asks/asks.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { workdaysSince } from "../../../kernel/runs/work-hours.ts";
import { findItem } from "../store.ts";
import { keptFacts } from "../tracking/signals/facts.ts";
import { teamLineProgressItems } from "./line-overview.ts";
import { linePeople, sharedLine } from "./people.ts";
import { seenBy } from "./shared-lines.ts";
import { reminderAllowed } from "./reminder-budget.ts";
import { DAY, NO_ANSWER } from "./team-line-results.ts";

/** 问出去满这么多个工作日没人回答，就不再问，告诉线的主人。 */
const ANSWER_WORKDAYS = 2;
type One = { title: string; userId: string; at: string; /** 推进问的（tracking/push/）。 */ pushed: boolean };
type Asked = Map<string, One>;

/**
 * 没人回答的提问作废，每条线合并成一条，私下告诉线的主人和代理负责人。问出去以后有了进展、已经结束的不说，
 * 他自己没回答的也不说；他读不到的事只写件数。没挂在线上的需求告诉事项的主人，问的就是他时告诉实例主人。
 */
export async function lapseUnanswered(app: App, now: number) {
  const lines = new Map<string, Asked>(), alone = new Map<string, Asked>();
  const put = (to: Map<string, Asked>, id: string, item: string, asked: One) => to.set(id, (to.get(id) ?? new Map()).set(item, asked));
  for (const r of await all<{ id: string; user_id: string; created_at: string; context: string }>(app.db,
    "select id,user_id,created_at,context from asks where status='pending' and run_id is null and context is not null and created_at <= ?",
    new Date(now - DAY).toISOString())) {
    const { teamLineId, nudge, post, progressItem, title } = JSON.parse(r.context);
    if (!teamLineId && !nudge || await workdaysSince(app, r.created_at, now) < ANSWER_WORKDAYS) continue;
    if (!await reminderAllowed(app, { itemId: progressItem, userId: r.user_id }, new Date(now), false)) {
      await lapseAsk(app, r.id, "原询问的适用条件已变，不再等答复");
      continue;
    }
    if (!await lapseAsk(app, r.id, `${ANSWER_WORKDAYS} 个工作日没有回答`, NO_ANSWER)) continue;
    const asked = { title, userId: r.user_id, at: r.created_at, pushed: !!post };
    if (teamLineId) put(lines, teamLineId, progressItem, asked);
    else {
      const item = await findItem(app, progressItem), last = item && (await keptFacts(app, item.spaceId, new Date(now), item.id)).get(item.id)?.lastProgressAt;
      if (last && last <= asked.at) put(alone, item.userId === asked.userId ? (await hostAccount(app)).userId : item.userId, progressItem, asked);
    }
  }
  for (const [id, items] of lines) {
    const line = await sharedLine(app, id);
    if (!line) continue;
    const progress = new Map((await teamLineProgressItems(app, line, now, app.config.work.teamLines.stallDays)).map(i => [i.id, i.lastProgressAt]));
    for (const [itemId, { at, pushed }] of items) {
      // 推进问的可能是线主人自己的事，近况里不列，照它自己的进展看。
      const last = progress.get(itemId) ?? (pushed ? (await keptFacts(app, line.spaceId, new Date(now), itemId)).get(itemId)?.lastProgressAt : undefined);
      if (!last || last > at) items.delete(itemId);
    }
    for (const p of (await linePeople(app, id)).filter(p => p.owner || p.steward)) {
      const { count, rows } = await told(app, items, p.userId, await seenBy(app, p.userId, id));
      if (count) await notify(app, {
        userId: p.userId, entity: "item", plain: true, link: `#/work/${id}`,
        title: `「${truncate(line.title, 30)}」有 ${count} 件事问了进度没人回答`, body: `${rows}\n\n${AFTER}`,
      });
    }
  }
  for (const [userId, items] of alone) {
    const { count, rows } = await told(app, items, userId, null), [first] = items.keys();
    if (count) await notify(app, { userId, entity: "item", plain: true, link: `#/items/${encodeURIComponent(first)}`, title: `有 ${count} 件需求在群里问了没人回答`, body: `${rows}\n\n${AFTER}` });
  }
}
const AFTER = `问出去 ${ANSWER_WORKDAYS} 个工作日了。有新进展之前不再问同一件事，可以直接找他。`;

/** 按人列出没回答的几件；`sees` 是收的人读得到哪几件，null 是都读得到。 */
async function told(app: App, items: Asked, to: string, sees: Set<string> | null) {
  const byPerson = new Map<string, { titles: string[]; hidden: number }>();
  let count = 0;
  for (const [itemId, { title, userId }] of items) {
    if (userId === to) continue;
    const theirs = byPerson.get(userId) ?? { titles: [], hidden: 0 };
    if (!sees || sees.has(itemId)) theirs.titles.push(`「${truncate(title, 40)}」`);
    else theirs.hidden++;
    byPerson.set(userId, theirs);
    count++;
  }
  return {
    count, rows: (await seqMap([...byPerson], async ([userId, { titles, hidden }]) =>
      `- ${await nameForOthers(app, userId)}：${[titles.join(""), hidden ? `${hidden} 件你读不到内容的事` : ""].filter(Boolean).join("，还有 ")}`)).join("\n"),
  };
}
