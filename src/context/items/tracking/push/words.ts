import type { App } from "../../../../core/app.ts";
import { zonedParts } from "../../../../core/util.ts";
import { dayOf } from "../days.ts";
import { ownerOf } from "../signals/facts.ts";
import type { ObjectLine, OverviewRow } from "../overview.ts";

/**
 * 推送里能写什么（docs/v2/loops/team-tracking.md 第 13 节）：群里有谁说不准，所以只写进得去空间的人都看得到的——外部单子自己的
 * 标题、阶段、负责人和日期，加上提醒的名字。事项改过的标题、说明、提醒的说明和依据、挂上的别的单子都不写。
 */
/** 外面写的字放进卡片：不能 @ 到人、不能带链接和格式。 */
export const plainWords = (s: string) => s.replace(/\s+/g, " ").trim().replace(/[<>@[\]*`~|]/g, c => String.fromCodePoint(c.codePointAt(0)! + 0xfee0));
export const linked = (o: Pick<ObjectLine, "title" | "link">) => (/^https?:\/\//.test(o.link) ? `[《${plainWords(o.title)}》](${o.link.replace(/[()\s]/g, encodeURIComponent)})` : `《${plainWords(o.title)}》`);
export const dayText = (app: App, at: string | Date) => { const [, m, d] = dayOf(app, at).split("-"); return `${Number(m)} 月 ${Number(d)} 日`; };
export const clock = (app: App, at: string | Date) => { const p = zonedParts(at, app.config.timezone); return `${p.hour}:${String(p.minute).padStart(2, "0")}`; };

/** 团队订阅带来的那张单子；不是订阅带来的事项没有。 */
export const ticketOf = (row: OverviewRow) => row.objects.find(o => o.own) ?? null;
/** 一件需求现在怎么样，一段一段的：阶段和停了几天，负责人，日期，读没读到。 */
export function factsOf(app: App, row: OverviewRow, o: ObjectLine) {
  const owner = ownerOf(row)[0]?.name;
  return {
    stages: row.stages.map(s => `${plainWords(s.label)}${s.stayedDays ? `（停了 ${s.stayedDays} 个工作日）` : ""}`).join("、"),
    owner: owner ? plainWords(owner) : "",
    due: o.dueAt ? `截止 ${dayText(app, o.dueAt)}` : "", release: o.releaseAt ? `计划 ${dayText(app, o.releaseAt)} 上线` : "",
    signals: [...new Set(row.signals.map(s => plainWords(s.label)))],
    unread: o.unreadable ? `读不到${o.readAt ? `，上次读到是 ${dayText(app, o.readAt)}` : ""}` : "",
  };
}
