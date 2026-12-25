import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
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
    flowsUsed: (app: App, spaceId: string, since: string) => FlowUse[] | Promise<FlowUse[]>;
  }
}

/** 复盘会提的几种：流程模板（loops/flows/team/template-proposal.ts）、跟踪设置、提醒的标准。 */
const KINDS = ["flow-template", "tracking-tune", "tracking-standard"];
/** 这个空间等着定的有几条。归别人定的他看不到内容，页面写还有几条在等。 */
const pending = async (app: App, spaceId: string) => (await all<{ kind: string; from_scope: string; to_scope: string }>(app.db, "select kind,from_scope,to_scope from proposals where state='pending'"))
  .filter(p => KINDS.includes(p.kind) && [p.from_scope, p.to_scope].some(s => (JSON.parse(s) as { spaceId?: string }).spaceId === spaceId)).length;

/** “效果”页签（docs/v2/loops/team-tracking.md 第 14 节）：流程、推送、提醒、定级各数了哪些行，页面照着标记数。 */
export async function effectsView(app: App, spaceId: string, viewer: string, days: number, at = new Date()) {
  const since = new Date(at.getTime() - days * 86_400_000).toISOString(), row = await itemRows(app, viewer), reads = await readsPosts(app, spaceId, viewer), sees = await seesGroup(app, spaceId, viewer);
  const { standards } = await trackingOf(app, spaceId), given = stillGiven(standards), graded = await countTiers(app, spaceId, since);
  const off = (key: string) => (key.startsWith(TEAM) ? !standards.own.some(s => TEAM + s.id === key) : !given({ key }));
  return {
    few: FEW, answerDays: ANSWER_DAYS, actDays: ACT_DAYS, kinds: KINDS, pending: await pending(app, spaceId),
    flows: await seqMap(await seqFlatMap(extensions("flowsUsed"), async used => await used(app, spaceId, since)), async f => ({
      id: f.id, name: f.name, rows: await seqMap(f.items, i => row(i.itemId, i.at, i.changed ? ["changed"] : [])),
      places: await seqMap(f.places, async p => ({ text: p.text, inARow: p.inARow, rows: await seqMap(p.items, i => row(i.itemId, i.at, [])) })),
    })),
    pushes: await seqMap(byKind(await countPosts(app, spaceId, since, at)), async ({ kind, posts }) => ({
      kind, rows: await seqMap(posts, async ({ post: p, tags }): Promise<Row> => ({ tags, line: await reads(p) ? {
        title: [await sees(p.chatId) ? p.chatName : "一个你看不到名字的群", await whoOf(app, p) && `@ ${await whoOf(app, p)}`].filter(Boolean).join(" · ") || "一个群", to: null, at: p.sentAt ?? p.decidedAt ?? p.createdAt,
        note: [p.reason, p.state === "dropped" && p.decidedBy && `${await nameForOthers(app, p.decidedBy)}说不发`, truncate(p.text, 120)].filter(Boolean).join("：") } : null })),
    })),
    signals: await seqMap(await countSignals(app, spaceId, since, at), async k => ({
      key: k.key, name: k.name, source: k.source, off: off(k.key),
      rows: await seqMap(k.times, t => row(t.itemId, t.seen, t.tags, t.until ? (t.tags.includes("gone") ? "" : "关掉或者改过标准，没有再给") : "现在还有", t.days)),
      disputes: await seqMap(k.disputes, d => row(d.itemId, d.at, [])),
    })),
    tiers: {
      rows: await seqMap(graded, g => row(g.itemId, g.at, g.changed ? ["changed"] : [], `${g.by}定成「${g.to}」${g.changed ? `，后来改成「${g.changed.to}」` : ""}`)),
      changes: await seqMap(corrections(graded), async c => ({ from: c.from, to: c.to, rows: await seqMap(c.items, g => row(g.itemId, g.changed!.at, [], `${g.by}定的`)) })),
    },
  };
}
