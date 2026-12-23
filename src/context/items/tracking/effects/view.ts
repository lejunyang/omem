import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { truncate } from "../../../../core/util.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { whoOf } from "../push/confirm.ts";
import { readsPosts } from "../push/view.ts";
import { seesGroup } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import { stillGiven, TEAM } from "../signals/store.ts";
import { ACT_DAYS, ANSWER_DAYS, FEW } from "./limits.ts";
import { byKind, countPosts } from "./posts.ts";
import { itemRows, type Row } from "./rows.ts";
import { countSignals } from "./signals.ts";
import { corrections, countTiers } from "./tiers.ts";

/** 一份流程在这个空间里走过哪几件，步骤被改在哪几处。 */
export type FlowUse = {
  id: string; name: string; items: { itemId: string; at: string; changed: boolean }[];
  /** `inARow`：从最近的往回数，连着几件都这样改。 */
  places: { text: string; items: { itemId: string; at: string }[]; inARow: number }[];
};
declare module "../../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 从 `since` 起开始的（loops/flows/team/habits.ts），“仅私下”的不算。 */
    flowsUsed: (app: App, spaceId: string, since: string) => FlowUse[];
  }
}

/** 复盘会提的几种：流程模板（loops/flows/team/template-proposal.ts）、跟踪设置、提醒的标准。 */
const KINDS = ["flow-template", "tracking-tune", "tracking-standard"];
/** 这个空间等着定的有几条。归别人定的他看不到内容，页面写还有几条在等。 */
const pending = (app: App, spaceId: string) => all<{ kind: string; from_scope: string; to_scope: string }>(app.db, "select kind,from_scope,to_scope from proposals where state='pending'")
  .filter(p => KINDS.includes(p.kind) && [p.from_scope, p.to_scope].some(s => (JSON.parse(s) as { spaceId?: string }).spaceId === spaceId)).length;

/** “效果”页签（docs/v2/loops/team-tracking.md 第 14 节）：流程、推送、提醒、定级各数了哪些行，页面照着标记数。 */
export function effectsView(app: App, spaceId: string, viewer: string, days: number, at = new Date()) {
  const since = new Date(at.getTime() - days * 86_400_000).toISOString(), row = itemRows(app, viewer), reads = readsPosts(app, spaceId, viewer), sees = seesGroup(app, spaceId, viewer);
  const { standards } = trackingOf(app, spaceId), given = stillGiven(standards), graded = countTiers(app, spaceId, since);
  const off = (key: string) => (key.startsWith(TEAM) ? !standards.own.some(s => TEAM + s.id === key) : !given({ key }));
  return {
    few: FEW, answerDays: ANSWER_DAYS, actDays: ACT_DAYS, kinds: KINDS, pending: pending(app, spaceId),
    flows: extensions("flowsUsed").flatMap(used => used(app, spaceId, since)).map(f => ({
      id: f.id, name: f.name, rows: f.items.map(i => row(i.itemId, i.at, i.changed ? ["changed"] : [])),
      places: f.places.map(p => ({ text: p.text, inARow: p.inARow, rows: p.items.map(i => row(i.itemId, i.at, [])) })),
    })),
    pushes: byKind(countPosts(app, spaceId, since, at)).map(({ kind, posts }) => ({
      kind, rows: posts.map(({ post: p, tags }): Row => ({ tags, line: reads(p) ? {
        title: [sees(p.chatId) ? p.chatName : "一个你看不到名字的群", whoOf(app, p) && `@ ${whoOf(app, p)}`].filter(Boolean).join(" · ") || "一个群", to: null, at: p.sentAt ?? p.decidedAt ?? p.createdAt,
        note: [p.reason, p.state === "dropped" && p.decidedBy && `${nameForOthers(app, p.decidedBy)}说不发`, truncate(p.text, 120)].filter(Boolean).join("：") } : null })),
    })),
    signals: countSignals(app, spaceId, since, at).map(k => ({
      key: k.key, name: k.name, source: k.source, off: off(k.key),
      rows: k.times.map(t => row(t.itemId, t.seen, t.tags, t.until ? (t.tags.includes("gone") ? "" : "关掉或者改过标准，没有再给") : "现在还有", t.days)),
      disputes: k.disputes.map(d => row(d.itemId, d.at, [])),
    })),
    tiers: {
      rows: graded.map(g => row(g.itemId, g.at, g.changed ? ["changed"] : [], `${g.by}定成「${g.to}」${g.changed ? `，后来改成「${g.changed.to}」` : ""}`)),
      changes: corrections(graded).map(c => ({ from: c.from, to: c.to, rows: c.items.map(g => row(g.itemId, g.changed!.at, [], `${g.by}定的`)) })),
    },
  };
}
