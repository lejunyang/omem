import { seqFilter, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, run, withinTx } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { webLink } from "../../../../core/util.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { getItem, type Item } from "../../store.ts";
import { findMilestone, type Milestone } from "../plan/store.ts";
import { trackingOf } from "../settings.ts";
import { activeSignals, type Signal } from "../signals/store.ts";
import { hereSince } from "./here.ts";
import { addPost, mine, postsSince, setPost, todayIn, type PostItem } from "./posts.ts";
import { roomIn } from "./send.ts";
import { ticketsIn } from "./status.ts";
import { linked, plainWords } from "./words.ts";

/**
 * 重要变化（docs/v2/loops/team-tracking.md 5.1）：单子走完了，里程碑达成了，和团队勾选过的提醒新出现了，发到推送群。第一处
 * 变化起攒半小时，合成一条，用模板写，不过模型。
 */
const GATHER_MS = 30 * 60_000, LOOK_BACK_MS = 30 * 86_400_000;
/** 总览上结束了的留一周（../overview.ts），更早的不补说。 */
const ENDED_MS = 7 * 86_400_000;
const doneKey = (itemId: string) => `done:${itemId}`;
const milestoneKey = (id: string) => `milestone:${id}`;
export const signalKey = (itemId: string, s: Pick<Signal, "key" | "object" | "since">) => `signal:${itemId}:${s.key}:${s.object ?? ""}:${s.since}`;

/** 30 天里说过的、攒着的。 */
const saidIn = async (app: App, spaceId: string, at: Date) => new Set((await postsSince(app, spaceId, new Date(at.getTime() - LOOK_BACK_MS).toISOString())).filter(p => p.kind === "change").flatMap(p => p.items.map(i => i.key)));
/** 记下几处变化，说过的不重复记。 */
async function gather(app: App, spaceId: string, fresh: PostItem[], at: Date) {
  const { chatId } = (await trackingOf(app, spaceId)).report;
  if (!chatId || !fresh.length) return;
  const said = await saidIn(app, spaceId, at), items = fresh.filter(i => !said.has(i.key));
  if (!items.length) return;
  const open = (await mine(app, "gathering")).find(p => p.spaceId === spaceId && p.chatId === chatId);
  if (open) await setPost(app, open.id, { items: [...open.items, ...items] });
  else await addPost(app, { spaceId, kind: "change", chatId, day: todayIn(app, at), why: "", text: "", items, state: "gathering" });
}

// 一轮提醒算完说一声新出现了哪几条（signals/round.ts）。
extend("tracking", "signalsAppeared", async (app, { spaceId, itemId, signals }) => {
  await withinTx(app.db, async () => {
    const { change } = (await trackingOf(app, spaceId)).push;
    if (!change.on || !(await hereSince(app, spaceId)).change) return;
    await gather(app, spaceId, signals.filter(s => change.signals.includes(s.key)).map(s => ({ itemId, key: signalKey(itemId, s), text: `有了提醒「${plainWords(s.label)}」` })), new Date());
  });
});

/** 一个里程碑刚达成（../plan/milestones.ts）。同一个 30 天里只说一次。 */
export async function milestoneReached(app: App, line: Item, m: Pick<Milestone, "id" | "name">) {
  if (!(await trackingOf(app, line.spaceId)).push.change.on || !(await hereSince(app, line.spaceId)).change) return;
  await gather(app, line.spaceId, [{ itemId: line.id, key: milestoneKey(m.id), text: `里程碑「${plainWords(m.name)}」达成了` }], new Date());
}

/** 单子自己走完了、事项也跟着办完了的。打开推送以前结束的不说。 */
export async function noteFinished(app: App, spaceId: string, at: Date) {
  const since = (await hereSince(app, spaceId)).change;
  if (!since) return;
  const said = await saidIn(app, spaceId, at), week = new Date(at.getTime() - ENDED_MS).toISOString();
  const closed = new Set((await all<{ id: string }>(app.db, "select id from items where space_id=? and status='done' and closed_at>?", spaceId, since > week ? since : week)).map(r => r.id).filter(id => !said.has(doneKey(id))));
  if (!closed.size) return;
  await gather(app, spaceId, (await ticketsIn(app, spaceId, at)).tickets.filter(t => t.ticket.final && closed.has(t.row.item.id))
    .map(t => ({ itemId: t.row.item.id, key: doneKey(t.row.item.id), text: plainWords(t.ticket.statusLabel) })), at);
}

/** 攒够半小时的合成一条。今天说够了的接着攒，明天和新的一起说。攒着的时候提醒已经没有了的、里程碑又没到齐的去掉。 */
export async function changesDue(app: App, at: Date) {
  for (const p of await mine(app, "gathering")) {
    const { push: { change }, report } = await trackingOf(app, p.spaceId), day = todayIn(app, at);
    if (!change.on || report.chatId !== p.chatId) { await run(app.db, "delete from team_posts where id=?", p.id); continue; }
    if (at.getTime() - Date.parse(p.createdAt) < GATHER_MS || !await roomIn(app, p, day, true, p.id)) continue;
    const now = new Set((await activeSignals(app, p.spaceId)).map(s => signalKey(s.itemId, s.signal)));
    const byItem = new Map((await ticketsIn(app, p.spaceId, at)).tickets.map(t => [t.row.item.id, t.ticket]));
    const reached = async (key: string) => !!(await findMilestone(app, key.slice(milestoneKey("").length)))?.reachedAt;
    const items = await seqFilter(p.items, async i => (i.key.startsWith(milestoneKey("")) ? await reached(i.key) : byItem.has(i.itemId) && (!i.key.startsWith("signal:") || now.has(i.key))));
    if (!items.length) { await run(app.db, "delete from team_posts where id=?", p.id); continue; }
    const lines = await seqMap([...new Set(items.map(i => i.itemId))], async id => `${linked(byItem.get(id) ?? { title: (await getItem(app, id)).title, link: webLink(app, `#/work/${encodeURIComponent(id)}`) })}：${items.filter(i => i.itemId === id).map(i => i.text).join("，")}`);
    const name = plainWords((await findSpace(app, p.spaceId))?.name ?? p.spaceId);
    await setPost(app, p.id, {
      state: "held", day, items, why: "有需要大家知道的变化",
      text: lines.length > 1 ? `**「${name}」的需求有 ${lines.length} 件有变化**\n${lines.map(l => `- ${l}`).join("\n")}` : lines[0],
    });
  }
}
