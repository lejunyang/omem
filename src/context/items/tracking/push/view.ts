import { seqFilter, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { findUser, nameForOthers } from "../../../../core/users.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { decisionMakers } from "../../../../kernel/identity/decisions.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { getAsk } from "../../../../kernel/asks/asks.ts";
import { nodeId } from "../../../../kernel/peers/peers.ts";
import { itemAccess } from "../../access.ts";
import { progressQuestions } from "../../members/team-line-results.ts";
import { findItem } from "../../store.ts";
import { publicTitle } from "../groups/find.ts";
import { CHANNEL, seesGroup } from "../report-chats.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { trackingOf } from "../settings.ts";
import { whoOf } from "./confirm.ts";
import { directsIn, mayConfirm } from "./direct.ts";
import { hereSince } from "./here.ts";
import { stuckIn } from "./nudge.ts";
import { postsSince, type Post } from "./posts.ts";
import { SWITCHES } from "./schema.ts";

/**
 * “待确认的推送”页（docs/v2/loops/team-tracking.md 第 10 节）：在等人看的卡，最近发过的和没发的，没处找的人。
 * 群名和发过的原文只给看得到这个群的人；等着看的只给能确认的人，别人只知道有几条、在等谁。
 */
const RECENT_MS = 30 * 86_400_000, MOST = 30;

/** 从那时起发出去的推进，哪几条被问到的人答了：那一条的编号到答的人。 */
export const answersSince = async (app: App, since: number) => new Map((await progressQuestions(app, since, Date.now() + 1)).flatMap(q => (q.context.post && q.status === "answered" ? [[q.context.post, q.user_id] as const] : [])));
/** 发过的原文给不给这个人看：看得到那个群，或者归他确认。 */
export async function readsPosts(app: App, spaceId: string, viewer: string) {
  const sees = await seesGroup(app, spaceId, viewer), mine = await mayConfirm(app, spaceId, viewer);
  return async (p: Pick<Post, "chatId">) => mine || await sees(p.chatId);
}

export async function pushView(app: App, spaceId: string, viewer: string) {
  const { push } = await trackingOf(app, spaceId), sees = await seesGroup(app, spaceId, viewer), mine = await mayConfirm(app, spaceId, viewer);
  const posts = await postsSince(app, spaceId, new Date(Date.now() - RECENT_MS).toISOString()), waiting = posts.filter(p => p.state === "waiting" && p.node === nodeId(app));
  const answered = posts.some(p => p.kind === "nudge" && p.state === "sent") ? await answersSince(app, Date.now() - RECENT_MS) : new Map<string, string>(), reads = await readsPosts(app, spaceId, viewer);
  const reply = async (p: Post) => { const by = p.outcome.reply?.by ?? answered.get(p.id); return by ? await nameForOthers(app, by) : null; };
  return {
    /** 还没答的卡，网页和飞书上是同一条提问；不归他确认的不给编号。 */
    asks: mine ? await seqFilter([...new Set(waiting.map(p => p.askId!))], async id => (await getAsk(app, id)).status === "pending") : [],
    waiting: waiting.length, waitsFor: push.confirm === "owner" ? await nameForOthers(app, (await hostAccount(app)).userId) : null,
    recent: await seqMap(posts.filter(p => ["sent", "dropped", "lapsed", "failed"].includes(p.state)).slice(0, MOST), async p => {
      const visible = await sees(p.chatId);
      return {
        id: p.id, kind: p.kind, chat: visible ? p.chatName : null, who: await whoOf(app, p), text: await reads(p) ? p.text : null, state: p.state, reason: p.reason,
        at: p.sentAt ?? p.decidedAt ?? p.createdAt, by: p.decidedBy ? await nameForOthers(app, p.decidedBy) : null, direct: !p.askId, edited: p.edited,
        reply: await reply(p), disliked: !!p.outcome.disliked, recalled: !!p.outcome.recalled, stuck: p.outcome.stuck ?? null,
      };
    }),
    stuck: push.nudge.on ? await seqFlatMap(await stuckIn(app, spaceId), async s => {
      const item = await findItem(app, s.itemId);
      if (!item) return [];
      const canOpen = await itemAccess(app, viewer, item, "read");
      return [{ item: { id: item.id, title: canOpen ? item.title : await publicTitle(app, item) ?? "一件你打不开的事", canOpen }, who: s.who, why: s.why }];
    }) : [],
  };
}

/** 设置页“推送和推进”要用的：现在由哪台发、交给谁确认、哪几种直接发。 */
export async function pushSettings(app: App, spaceId: string, viewer: string) {
  const { push } = await trackingOf(app, spaceId), here = await hereSince(app, spaceId), sees = await seesGroup(app, spaceId, viewer);
  const managers = await seqFilter(await decisionMakers(app, { action: "capability", capability: "tracking.manage", spaceId }), async id => !await isOwner(app, id));
  return {
    /** 开着、可是不由这台设备发的几种：设置是从别的设备同步来的。 */
    elsewhere: SWITCHES.filter(k => push[k].on && !here[k]),
    connected: !!channelOf(app, CHANNEL), managers: await seqMap(managers, async id => (await findUser(app, id))!.name),
    direct: await seqMap(await directsIn(app, spaceId), async d => ({ kind: d.kind, chatId: d.chatId, chat: await sees(d.chatId) ? d.chatName : null, by: await nameForOthers(app, d.by), at: d.at })),
    /** 问进度由实例主人在别处开关，开着推进时也先给人看。 */
    progress: app.config.work.teamLines.ask !== "off",
  };
}
