import { seqFilter, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { listSpaces } from "../../../../core/spaces.ts";
import { isSharedSpace } from "../../members/people.ts";
import { getItem } from "../../store.ts";
import { tierRequest } from "../tier-material.ts";
import { publicTitle } from "../groups/find.ts";
import { KIND_LABEL } from "../push/direct.ts";
import { hereSince } from "../push/here.ts";
import { SWITCHES } from "../push/schema.ts";
import type { Tier, TierCondition } from "../schema.ts";
import { trackingOf } from "../settings.ts";
import { proposeUnused } from "../signals/dispute.ts";
import { stillGiven } from "../signals/store.ts";
import { tiersOf } from "../tiers.ts";
import { onceToday } from "./daily.ts";
import { ANSWER_DAYS, ENOUGH, FEW, LOOK_BACK_MS } from "./limits.ts";
import { countPosts } from "./posts.ts";
import { countSignals } from "./signals.ts";
import { corrections, countTiers } from "./tiers.ts";
import { proposeTune, triedAsNow, tuned, type Tune } from "./tune.ts";

/** 每天看一遍各团队的推送、提醒和定级，同样的情况连着出现才提议（docs/v2/loops/team-tracking.md 第 14 节）。只数已经有的记录，不过模型。 */
export async function reviewEffects(app: App, at = new Date()) {
  if (!await onceToday(app, "tracking", at)) return;
  for (const s of await seqFilter(await listSpaces(app), x => isSharedSpace(app, x.id))) {
    for (const [what, look] of [["推送", quietPushes], ["提醒", unusedSignals], ["定级", wrongTiers]] as const)
      await look(app, s.id, at).catch(e => console.warn(`[omem] 空间 ${s.id} 的${what}没有复盘完：${(e as Error).message}`));
  }
}
const back = (at: Date, ms: number) => new Date(at.getTime() - ms).toISOString();

const WEEKS = 4, WEEK_MS = 7 * 86_400_000;
const DAYS = [["mon", "周一"], ["tue", "周二"], ["wed", "周三"], ["thu", "周四"], ["fri", "周五"], ["sat", "周六"], ["sun", "周日"]] as const;
/** 某一种连着四周每周都有发，有人回应的不到一成：整体状态先改成一周一次，已经是一周一次的和另外两种提议关掉。只看由这台设备发的。 */
async function quietPushes(app: App, spaceId: string, at: Date) {
  const { push } = await trackingOf(app, spaceId), here = await hereSince(app, spaceId), from = back(at, WEEKS * WEEK_MS);
  const days = DAYS.filter(([d]) => push.status.days.includes(d));
  for (const kind of SWITCHES) {
    const less = kind === "status" && days.length > 1, what = `push:${kind}`;
    const after: Tune = { push: less ? { status: { days: [days[0][0]] } } : { [kind]: { on: false } } };
    // 上次改了发几天的，从那时起重新看四周。
    if (!push[kind].on || !here[kind] || await triedAsNow(app, spaceId, what, after) || (await tuned(app, spaceId, what)).some(p => p.state === "pending" || (p.decided_at ?? "") > from)) continue;
    const sent = (await countPosts(app, spaceId, from, at)).filter(p => p.post.kind === kind && p.tags.includes("due")), heard = sent.filter(p => p.tags.includes("heard")).length;
    const every = Array.from({ length: WEEKS }).every((_, i) => sent.some(p => Math.floor((at.getTime() - Date.parse(p.post.sentAt!)) / WEEK_MS) === i));
    if (sent.length < FEW || !every || heard > sent.length / 10) continue;
    const label = KIND_LABEL[kind], on = kind === "status" ? `${days.map(([, name]) => name).join("、")} ${push.status.at} 发` : "开着";
    await proposeTune(app, at, less ? `${label}改成一周发一次` : `关掉${label}`, {
      spaceId, what, after, items: [], said: { label, before: on, after: less ? `${days[0][1]} ${push.status.at} 发` : "关掉" },
      why: kind === "nudge" ? `最近四周在需求群里推进了 ${sent.length} 次，${ANSWER_DAYS} 个工作日内有回应的 ${heard} 次。` : `最近四周往推送群发了 ${sent.length} 条，群里有人回过的 ${heard} 条。看了没回的数不出来，你们自己知道有没有人看。`,
    });
  }
}

/** 出现了几次，一次都没有人因为它做过什么、也没人说它不对的，提议停用。改过的标准从改了以后数。 */
async function unusedSignals(app: App, spaceId: string, at: Date) {
  const given = stillGiven((await trackingOf(app, spaceId)).standards);
  for (const k of await countSignals(app, spaceId, back(at, LOOK_BACK_MS), at)) {
    const times = k.times.filter(t => t.tags.includes("due") && given(t));
    if (!k.disputes.length && times.length >= FEW && !times.some(t => t.tags.includes("acted"))) await proposeUnused(app, at, spaceId, k, times.length);
  }
}

/** 自动定的级别被人改过，同一种改法满三次。定错的是决策模型就给改成的那一级加条件或者说明，是固定条件就把这几件从那条条件里去掉。每条都带着整份清单，所以一次只提一条。 */
async function wrongTiers(app: App, spaceId: string, at: Date) {
  if ((await tuned(app, spaceId, "tier:")).some(p => p.state === "pending")) return;
  const { tiers } = await tiersOf(app, spaceId), named = (label: string) => { const same = tiers.filter(t => t.label === label); return same.length === 1 ? same[0] : null; };
  for (const c of corrections(await countTiers(app, spaceId, back(at, LOOK_BACK_MS)))) {
    const from = named(c.from), to = named(c.to);
    if (!from || !to) continue;
    const what = `tier:${from.id}>${to.id}`, seen = new Set((await tuned(app, spaceId, what)).flatMap(p => p.change.items));
    // 插件定的在插件里改，这里改不了。
    for (const by of ["决策模型", "固定条件"]) {
      const items = c.items.filter(g => g.changed && g.by === by && !seen.has(g.itemId)).map(g => g.itemId);
      const fix = items.length >= ENOUGH ? await fixed(app, spaceId, tiers, from, to, items, by === "固定条件") : null;
      if (!fix) continue;
      await proposeTune(app, at, `「${to.label}」这一级${fix.how}`, {
        spaceId, what, after: { tiers: fix.tiers }, items, said: { label: `级别「${to.label}」`, before: to.hint, after: fix.said },
        why: `${by}定成「${from.label}」的，有 ${items.length} 件后来被人改成了「${to.label}」。`,
      });
      return;
    }
  }
}
/** 先找一个字段：这几件都一样，留在原来那一级的没有一件是这样。找不到就拿它们当例子写进说明。 */
async function fixed(app: App, spaceId: string, tiers: Tier[], from: Tier, to: Tier, items: string[], byRule: boolean) {
  const change = (patch: (t: Tier) => Partial<Tier>) => tiers.map(t => ({ ...t, ...patch(t) }));
  const field = await sharedField(app, spaceId, items, from.id);
  if (field) {
    const when: TierCondition = { field: `ticket.field.${field.label}`, op: "equals", value: field.value };
    return {
      how: "加一条固定条件", said: `${to.hint}\n外部单子的“${field.label}”是“${field.value}”，直接算这一级${byRule ? `，不再算「${from.label}」` : ""}`,
      tiers: change(t => (t.id === to.id ? { when: t.when ? { any: [t.when, when] } : when } : byRule && t.id === from.id ? { when: { all: [t.when!, { not: when }] } } : {})),
    };
  }
  const titles = (await seqFlatMap(items, async id => await publicTitle(app, await getItem(app, id)) ?? [])).slice(0, ENOUGH);
  const hint = `${to.hint.replace(/[。；]$/, "")}。像${titles.map(t => `《${t}》`).join("")}这样的也算这一级`;
  // 固定条件排在说明前面，改说明不管用；说明最长 500 字。
  return byRule || !titles.length || hint.length > 500 ? null : { how: "加一句说明", said: hint, tiers: change(t => (t.id === to.id ? { hint } : {})) };
}
async function sharedField(app: App, spaceId: string, items: string[], from: string) {
  const fieldsOf = async (id: string) => (await tierRequest(app, await getItem(app, id))).ticket?.fields ?? [];
  const [first, ...rest] = await seqMap(items, fieldsOf), has = (f: { label: string; value: string }) => (list: typeof first) => list.some(x => x.label === f.label && x.value === f.value);
  const shared = first.filter(f => f.value && f.value.length <= 100 && rest.every(has(f)));
  if (!shared.length) return null;
  const staying = await seqMap(await all<{ id: string }>(app.db, "select id from items where space_id=? and tier=? and status not in ('candidate','cancelled','expired')", spaceId, from), i => fieldsOf(i.id));
  // 留在那一级的太少，比不出这个字段说明了什么。
  return staying.length < ENOUGH ? null : shared.find(f => !staying.some(has(f))) ?? null;
}
