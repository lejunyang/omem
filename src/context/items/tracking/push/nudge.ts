import { maybe, seqEvery, seqFilter, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, setKv, withinTx, dbTurn } from "../../../../core/db.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { json, sameJson, zonedParts } from "../../../../core/util.ts";
import { inQuietHours } from "../../../../kernel/asks/notify.ts";
import { privatelyHeld, namedIn } from "../../../../kernel/identity/visibility/private.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { copyIn, openSharedLines } from "../../members/shared-lines.ts";
import { askPeople, groupText, type NoPlace, type Wanted } from "../../members/ask-people.ts";
import { teamLineProgressItems } from "../../members/line-overview.ts";
import { sharedRootOf } from "../../members/people.ts";
import { getItem } from "../../store.ts";
import { groupsOf } from "../groups/find.ts";
import { matchChoices, peopleMatcher, type Matcher } from "../people.ts";
import { trackingOf } from "../settings.ts";
import { justFreed } from "../plan/links.ts";
import { keptFacts, ownerOf } from "../signals/facts.ts";
import { activeSignals, type Signal } from "../signals/store.ts";
import { hereSince } from "./here.ts";
import { addPost, mine, nudgesSince, setPost, todayIn } from "./posts.ts";
import { phrase } from "./says.ts";
import { roomIn } from "./send.ts";
import { ticketsIn } from "./status.ts";
import { dayText, factsOf } from "./words.ts";
import type { ObjectLine, OverviewRow } from "../overview.ts";

/**
 * 推进（docs/v2/loops/team-tracking.md 5.2）：在需求自己的群里找一个人说一件事。每个工作日看一次，看三种：团队勾过的提醒，
 * 找提醒里写的人；在等别人的，找被等的那个；要等的那几件刚做完（../plan/links.ts），找它自己的负责人。每天问进度
 * （members/team-line-ask.ts）是第四种，由巡检拿出要问谁，从同一处（members/ask-people.ts）问，这里只接它要给人看的。
 */
const TONE = { danger: 0, warn: 1, info: 2 };
/** 一条推进问的那几条提醒，写在它的 `key` 里；`asksAbout` 是反过来看问没问到这一条。 */
const signalsKey = (list: Pick<Signal, "key" | "since">[]) => `signal:${list.map(s => `${s.key}@${s.since}`).sort().join(",")}`;
export const asksAbout = (key: string, s: Pick<Signal, "key" | "since">) => key.startsWith("signal:") && key.slice("signal:".length).split(",").includes(`${s.key}@${s.since}`);
/** 没处找的一件：没有群、他不在群里、单子上的人还没对应到成员。 */
export type Stuck = { itemId: string; who: string; why: string };
type Due = Wanted & { /** 要说清来龙去脉的事实；空的用模板就够。 */ story: string[] };

/** 单子上写的在等谁，是哪位成员。 */
async function waitedFor(row: OverviewRow, ticket: ObjectLine, name: string, match: (plugin: string) => Matcher | Promise<Matcher>, members: { id: string; name: string }[]) {
  const known = [...ticket.people, ...row.stages.flatMap(s => s.owners)].find(p => p.name === name || p.id === name), byName = members.filter(m => m.name === name);
  return known?.userId ?? (await match(ticket.kind.split(":")[0]))({ id: name }) ?? (byName.length === 1 ? byName[0].id : null);
}
/** 群里能说的来龙去脉：还没解除的卡点里，依据都在这个空间里、没有设成仅私下的那些。从谁的私聊里记下的不说。 */
async function openNotes(app: App, spaceId: string, itemId: string) {
  const rows = await all<{ type: string; summary: string; refs: string }>(app.db, "select type,summary,refs from item_changes where item_id=? and type in ('blocker','resolved') and noise=0 and status<>'dismissed' order by at,id", itemId);
  return (await seqFilter(rows.slice(rows.findLastIndex(r => r.type === "resolved") + 1), async r => {
    const { sources } = namedIn(json<string[]>(r.refs, []));
    return sources.length && !(await privatelyHeld(app, "source", sources)).size && await seqEvery(sources, id => copyIn(app, id, spaceId));
  })).map(r => r.summary).slice(-3);
}

/** 今天要找谁说哪件事，要紧的在前；`stuck` 是连找谁都定不下来的。 */
export async function wantedIn(app: App, spaceId: string, at: Date): Promise<{ due: Due[]; stuck: Stuck[] }> {
  const { nudge } = (await trackingOf(app, spaceId)).push, today = todayIn(app, at), kept = await keptFacts(app, spaceId, at);
  const due: (Due & { order: number })[] = [], stuck: Stuck[] = [], members = await matchChoices(app, spaceId), matchers = new Map<string, Matcher>();
  const match = async (plugin: string) => matchers.get(plugin) ?? matchers.set(plugin, await peopleMatcher(app, spaceId, plugin)).get(plugin)!;
  const signals = new Map<string, Signal[]>();
  // 单子现在读不到的，提醒凭的是旧数据，不拿它去找人。
  for (const s of await activeSignals(app, spaceId)) if (!s.asOf && nudge.signals.includes(s.signal.key)) signals.set(s.itemId, [...(signals.get(s.itemId) ?? []), s.signal]);
  const { tickets } = await ticketsIn(app, spaceId, at), freed = await justFreed(app, [...kept.keys()], at);
  const ready = (titles: string[]) => (titles.length ? `${titles.map(t => `《${t}》`).join("")}做完了` : "要等的都做完了");
  for (const { row, ticket } of tickets) {
    const id = row.item.id, k = kept.get(id);
    // 今天已经有人说过进展的不再问。
    if (!k || ticket.final || ticket.unreadable || zonedParts(k.lastProgressAt, app.config.timezone).date === today) continue;
    const item = await getItem(app, id), f = factsOf(app, row, ticket), title = ticket.title;
    const add = async (userId: string, order: number, key: string, question: string, story: string[]) => {
      if (due.some(d => d.itemId === id && d.userId === userId)) return;
      due.push({ itemId: id, title, userId, spaceId, lineId: (await sharedRootOf(app, id))?.id ?? null, chats: (await groupsOf(app, item)).map(g => g.id), question, key, lastProgressAt: k.lastProgressAt, privately: false, story, order });
    };
    const notes = await openNotes(app, spaceId, id), dates = [ticket.dueAt && `计划 ${dayText(app, ticket.dueAt)}完成`, ticket.releaseAt && `计划 ${dayText(app, ticket.releaseAt)}上线`].filter(Boolean).join("，");
    // 在等别人：外部单子上写着的，和从群里记下的。
    const waits = [...ticket.blockers.flatMap(b => (b.waitingOn ? [{ on: b.waitingOn, reason: b.reason }] : [])), ...(item.waitingOn ? [{ on: item.waitingOn, reason: "" }] : [])];
    for (const w of waits) {
      const userId = w.on.startsWith("user:") ? w.on.slice(5) : await waitedFor(row, ticket, w.on, match, members);
      // 群里记下的可能是一样东西，不是人。
      if (!userId && w.reason) stuck.push({ itemId: id, who: w.on, why: "还没对应到成员" });
      if (!userId) continue;
      if (userId === item.userId && !w.reason) continue;
      const story = notes.length && !w.reason ? [`需求《${title}》在等他`, f.stages && `现在在${f.stages}`, dates, ...notes].filter(Boolean) : [];
      await add(userId, 0, `waiting:${w.on}:${w.reason}`, `《${title}》在等你${w.reason ? `：${w.reason}` : ""}${dates ? `，${dates}` : ""}。今天能给吗？`, story);
    }
    // 上游刚完成，他还没动过。
    const free = freed.get(id), [owner] = free && free.since > k.lastProgressAt ? ownerOf(row) : [];
    if (owner?.userId) await add(owner.userId, 1, `upstream:${free!.since}`, `${ready(free!.titles)}，《${title}》可以开始了，今天能接上吗？`, []);
    else if (owner) stuck.push({ itemId: id, who: owner.name, why: "还没对应到成员" });
    // 有提醒：同一个人的几条提醒合着说。
    const bySignal = new Map<string, Signal[]>();
    for (const s of signals.get(id) ?? []) for (const p of s.people) {
      if (p.userId) bySignal.set(p.userId, [...(bySignal.get(p.userId) ?? []), s]);
      else stuck.push({ itemId: id, who: p.name, why: "还没对应到成员" });
    }
    for (const [userId, list] of bySignal) {
      const names = list.map(s => `「${s.label}」`).join(""), now = [f.stages && `现在在${f.stages}`, dates].filter(Boolean).join("，");
      await add(userId, 2 + Math.min(...list.map(s => TONE[s.tone])), signalsKey(list), `《${title}》${now ? `${now}，` : ""}有提醒${names}。现在怎么样了，还差什么？`,
        notes.length ? [`需求《${title}》有提醒${names}`, now, ...notes].filter(Boolean) : []);
    }
  }
  // 共同的线下面的事，记下了在等线上的谁，或者要等的刚做完。
  for (const line of (await openSharedLines(app, Number.MAX_SAFE_INTEGER)).filter(l => l.spaceId === spaceId))
    for (const i of await teamLineProgressItems(app, line, at.getTime(), app.config.work.teamLines.stallDays)) {
      if (due.some(d => d.itemId === i.id) || zonedParts(i.lastProgressAt, app.config.timezone).date === today) continue;
      const base = { itemId: i.id, title: i.title, spaceId, lineId: line.id, chats: i.chatId ? [i.chatId] : [], lastProgressAt: i.lastProgressAt, privately: false };
      if (i.blockedBy && i.blockedBy !== i.ownerId) {
        const notes = await openNotes(app, spaceId, i.id);
        due.push({ ...base, userId: i.blockedBy, key: `waiting:${i.waitingOn}:`, order: 0,
          question: `「${i.title}」${await nameForOthers(app, i.ownerId)}在等你，今天能给吗？`, story: notes.length ? [`${await nameForOthers(app, i.ownerId)}的「${i.title}」在等他`, ...notes] : [] });
        continue;
      }
      const free = freed.get(i.id);
      if (free && free.since > i.lastProgressAt && i.ownerId !== line.userId) due.push({ ...base, userId: i.ownerId, key: `upstream:${free.since}`, order: 1, question: `${ready(free.titles)}，「${i.title}」可以开始了，今天能接上吗？`, story: [] });
    }
  return { due: due.sort((a, b) => a.order - b.order).map(({ order: _, ...d }) => d), stuck };
}

const dayKey = (spaceId: string) => `tracking_nudge_day:${spaceId}`, stuckKey = (spaceId: string) => `tracking_nudge_stuck:${spaceId}`;
const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key=?", key))?.value;
export const stuckIn = async (app: App, spaceId: string) => json<Stuck[]>(await kv(app, stuckKey(spaceId)), []);

/** 每个工作日看一次。在免打扰时段里的人，过了再补看他的。 */
export async function nudgesDue(app: App, spaceId: string, at: Date) {
  const day = todayIn(app, at), last = json<{ day: string; quiet: string[] } | null>(await kv(app, dayKey(spaceId)), null), again = last?.day === day ? last.quiet : null;
  if (await maybe(again, (xs) => seqEvery(xs, u => inQuietHours(app, at, u)))) return;
  const { due, stuck } = await wantedIn(app, spaceId, at), list = again ? due.filter(d => again.includes(d.userId)) : due;
  const quiet = [...new Set((await seqFilter(list, d => inQuietHours(app, at, d.userId))).map(d => d.userId))];
  await setKv(app.db, dayKey(spaceId), JSON.stringify({ day, quiet }));
  const stories = new Map(list.map(d => [`${d.itemId} ${d.userId}`, d.story]));
  const nowhere: NoPlace[] = await askPeople(app, list.filter(d => !quiet.includes(d.userId)), { at, runId: null });
  // 群里说过卡点的，光说在等他看不明白，由模型把来龙去脉拟成一句；拟不出来用模板。
  for (const p of (await mine(app, "held")).filter(x => x.kind === "nudge" && x.spaceId === spaceId)) {
    const items = await Promise.all(p.items.map(async i => dbTurn(async () => {
      const story = stories.get(`${i.itemId} ${i.userId}`), said = story?.length ? await phrase(app, await nameForOthers(app, i.userId), story) : null;
      return said ? { ...i, text: said } : i;
    })));
    await setPost(app, p.id, { items, text: groupText(items.map(i => ({ question: i.text }))) });
  }
  const all = [...stuck, ...await seqMap(nowhere, async n => ({ itemId: n.itemId, who: await nameForOthers(app, n.userId), why: n.why }))];
  const next = again ? [...await stuckIn(app, spaceId), ...all] : all;
  await setKv(app.db, stuckKey(spaceId), JSON.stringify(next.filter((s, i) => next.findIndex(x => sameJson(x, s)) === i)));
}

/** 打开了“推进”的空间，要在群里说的先给人看：问进度的也一样。 */
extend("tracking", "groupNudges", {
  async drafted(app, since) {
    const today = todayIn(app, new Date());
    return (await nudgesSince(app, since)).filter(p => p.state !== "sent" && p.state !== "failed").flatMap(p => p.items.map(i => ({
      itemId: i.itemId, userId: i.userId!, key: i.key, at: p.createdAt, waiting: p.day === today && p.state !== "dropped" && p.state !== "lapsed", dropped: p.state === "dropped",
    })));
  },
  holds: async (app, spaceId) => (await trackingOf(app, spaceId)).push.nudge.on,
  async take(app, { spaceId, chatId, userId, items }, runId, at) {
    await withinTx(app.db, async () => {
      const day = todayIn(app, at);
      if (!(await hereSince(app, spaceId)).nudge || !await roomIn(app, { kind: "nudge", chatId }, day, true)) return;
      await addPost(app, { spaceId, kind: "nudge", chatId, day, why: whyOf(items), text: groupText(items), items: items.map(i => ({ itemId: i.itemId, userId, text: i.question, key: i.key, title: i.title, lineId: i.lineId, runId })) });
    });
  },
});
const whyOf = (items: Wanted[]) => [...new Set(items.map(i => (i.key.startsWith("waiting:") ? "有人在等他" : i.key.startsWith("upstream:") ? "他要等的刚做完" : i.key.startsWith("signal:") ? "需求上有提醒" : "很久没有进展，或者快到期了")))].join("；");
