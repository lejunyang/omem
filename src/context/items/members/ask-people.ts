import { seqFind } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { zoneMidnight, zonedParts } from "../../../core/util.ts";
import { addRunEvent } from "../../../kernel/agent/runs/events.ts";
import type { SentRef } from "../../../kernel/channels/contract.ts";
import { channelOf, sendTo } from "../../../kernel/channels/registry.ts";
import { selfAssist } from "../../../kernel/identity/member-assist.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { workdayHour, workdaysSince } from "../../../kernel/runs/work-hours.ts";
import { itemPushOn } from "../item-push.ts";
import { createProgressAsk, isTeamAsk, unableSince } from "./member-progress.ts";
import { DAY, NO_ANSWER, progressQuestions } from "./team-line-results.ts";

/**
 * 在群里找一个人问一件事（docs/v2/loops/team-tracking.md 5.2、5.3）：每天问进度（team-line-ask.ts）和团队跟踪的推进
 * （tracking/push/nudge.ts）都从这里问。隔多久能再问、一个人一天几条、不想被 @ 的人怎么办，只在这里定；打开了“推进”的
 * 空间，要在群里说的话先交给 tracking/push/ 给人看，别的照直发。
 */
const CHANNEL = "lark";
/** 只在工作日的这几个钟点在群里说话，工作日按设置里默认的工作时间口径和节假日表。 */
const FROM_HOUR = 10, UNTIL_HOUR = 19;
export async function talkingHours(app: App, at: Date) {
  const hour = await workdayHour(app, at);
  return hour !== null && hour >= FROM_HOUR && hour < UNTIL_HOUR;
}

/** 要问一个人的一件事。 */
export type Wanted = {
  itemId: string; title: string; userId: string; spaceId: string;
  /** 挂在哪条共同的线上，没有就是 null：没人回答时告诉线的主人。 */
  lineId: string | null;
  /** 能在哪几个群里说，前面的先试；空的就是没处问。 */
  chats: string[];
  question: string;
  /** 问的是哪一次：看过说不发的，同一次不再提。 */
  key: string;
  /** 上次有进展是什么时候：问过没人回答、之后也没有进展的不再问。 */
  lastProgressAt: string;
  /** 没有群能说时可以私聊他。只有问进度、而且实例主人允许时才是真。 */
  privately: boolean;
};
export type AskGroup = { chatId: string; userId: string; spaceId: string; mention: (text: string) => string; items: Wanted[] };
/** 没处问的，和为什么。 */
export type NoPlace = { itemId: string; userId: string; why: string };

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 要在群里问的话先给人看（tracking/push/）。没有谁收的直接发。 */
    groupNudges: {
      /** `since` 起拟过的：哪件事、找谁。`waiting` 是还在等人看，算进他今天的条数；`dropped` 是看过说不发。 */
      drafted(app: App, since: string): { itemId: string; userId: string; key: string; at: string; waiting: boolean; dropped: boolean }[] | Promise<{ itemId: string; userId: string; key: string; at: string; waiting: boolean; dropped: boolean }[]>;
      /** 这个空间的话要先给人看。 */
      holds(app: App, spaceId: string): boolean | Promise<boolean>;
      /** 收下，看过再发；今天这个群说够了、或者不归这台设备发的不收，也不发。 */
      take(app: App, group: AskGroup, runId: string | null, at: Date): unknown;
    };
  }
}

export const groupText = (items: { question: string }[]) => items.map(i => i.question).join("\n") + (items.length > 1 ? "\n" : "") + "直接回复这条消息就行。";

/** 他今天已经问了几件，和这些事上次是什么时候问的。`waiting` 为真时，还在等人看的也算。 */
export async function askedSoFar(app: App, now: number, since: number, waiting: boolean) {
  const { repeatDays } = app.config.work.teamLines;
  const midnight = zoneMidnight(zonedParts(now, app.config.timezone).date, app.config.timezone).toISOString();
  const recent = new Set<string>(), ignored = new Map<string, string>(), counts = new Map<string, number>(), dropped = new Set<string>();
  const count = (userId: string) => counts.set(userId, (counts.get(userId) ?? 0) + 1);
  for (const q of await progressQuestions(app, since, now + 1)) {
    const team = isTeamAsk(q.context);
    if ((team && q.status === "pending") || await workdaysSince(app, q.created_at, now) < repeatDays) recent.add(q.context.progressItem);
    // 新的在前，留最近一次。
    if (q.context.lapsedAs === NO_ANSWER && !ignored.has(q.context.progressItem)) ignored.set(q.context.progressItem, q.created_at);
    if (team && q.created_at >= midnight) count(q.user_id);
  }
  if (waiting) for (const n of extensions("groupNudges")) for (const d of await n.drafted(app, new Date(since).toISOString())) {
    if (d.waiting && d.at >= midnight) count(d.userId);
    if (d.waiting || await workdaysSince(app, d.at, now) < repeatDays) recent.add(d.itemId);
    if (d.dropped) dropped.add(`${d.itemId} ${d.userId} ${d.key}`);
  }
  return { recent, ignored, counts, dropped };
}
/** 往前看多久：到这些事最早的那次进展，至少够数出 repeatDays 个工作日。 */
export const lookBack = (app: App, now: number, progress: string[]) => Math.min(now - (2 * app.config.work.teamLines.repeatDays + 14) * DAY, ...progress.map(p => Date.parse(p)));
/** 能不能问他：在用的成员，不是只读的观察者。 */
export async function askable(app: App, userId: string) {
  const member = await findUser(app, userId);
  return activeUser(member) && member.kind === "person" && member.role !== "observer";
}

// 同一群消息按事项各留一条提问。私聊由原来的提问卡送达，群里已经问过的只登记；`quiet` 的只留在网页和他的每日事项卡上。
async function record(app: App, runId: string | null, w: Pick<Wanted, "itemId" | "userId" | "question" | "title" | "lineId" | "spaceId">, group: SentRef | null, quiet = false, post?: string) {
  const askId = await createProgressAsk(app, w.itemId, w.userId, w.question, {
    ...(w.lineId ? { teamLineId: w.lineId } : { nudge: w.spaceId }), ...(post ? { post } : {}), fromRun: runId ?? "", title: w.title,
    ...group ? { noCard: true, group } : quiet ? { noCard: true } : {},
  });
  const data = { lineId: w.lineId, itemId: w.itemId, userId: w.userId, askId, runId, group };
  await audit(app, w.lineId ? `line:${w.lineId}` : `space:${w.spaceId}`, "team-line.ask", w.userId, data);
  if (runId) await addRunEvent(app, runId, "team-line.ask", data);
}
/** 在群里 @ 他说这几件，每件登记成一条问他的提问。`post` 是给人看过的那一条（tracking/push/）。 */
export async function sayInGroup(app: App, g: Pick<AskGroup, "chatId" | "mention">, text: string, items: Parameters<typeof record>[2][], from: { runId: string | null; post?: string }) {
  const sent = await sendTo(app, { channel: CHANNEL, chatId: g.chatId, kind: "group" }, g.mention(text), { plain: true, ...(from.runId ? { runId: from.runId } : { dedupeKey: from.post }) });
  if (sent) for (const item of items) await record(app, from.runId, item, sent, false, from.post);
  return sent;
}

/** 按先后问，返回没处问的。 */
export async function askPeople(app: App, wanted: Wanted[], { at, runId }: { at: Date; runId: string | null }): Promise<NoPlace[]> {
  const now = at.getTime(), { perPersonDay } = app.config.work.teamLines, nowhere: NoPlace[] = [];
  const { recent, ignored, counts, dropped } = await askedSoFar(app, now, lookBack(app, now, wanted.map(w => w.lastProgressAt)), true);
  const bot = channelOf(app, CHANNEL);
  const gateOf = (spaceId: string) => seqFind(extensions("groupNudges"), async n => await n.holds(app, spaceId));
  const groups = new Map<string, AskGroup | null>();
  for (const w of wanted) {
    const { userId, itemId } = w, count = counts.get(userId) ?? 0;
    if (recent.has(itemId) || dropped.has(`${itemId} ${userId} ${w.key}`) || await unableSince(app, itemId, userId, now)) continue;
    // 问过没人回答、之后也没有进展的，已经告诉线的主人了，不再问。
    if ((ignored.get(itemId) ?? "") > w.lastProgressAt) continue;
    if (!await askable(app, userId)) continue;
    const quiet = (await selfAssist(app, userId)).groupAsk === false;
    let group: AskGroup | null = null;
    if (!quiet) for (const chatId of w.chats) {
      const key = `${await gateOf(w.spaceId) ? w.spaceId : ""}:${userId}:${chatId}`;
      if (!groups.has(key)) {
        // 群成员名单读不到（权限受限、接口报错）按“没处问”算，不让一个群打断这一轮。
        const mention = await bot?.groupMention?.(chatId, userId).catch(() => null);
        groups.set(key, mention ? { chatId, userId, spaceId: w.spaceId, mention, items: [] } : null);
      }
      if (group = groups.get(key)!) break;
    }
    if (!group && !quiet && !(w.privately && await itemPushOn(app, userId) && await bot?.direct(userId))) {
      if (runId) await addRunEvent(app, runId, "team-line.no-chat", { lineId: w.lineId, itemId, userId });
      nowhere.push({ itemId, userId, why: w.chats.length ? "机器人或者他不在需求群里" : "没有需求群" });
      continue;
    }
    if (count >= perPersonDay) continue;
    if (group) group.items.push(w);
    else await record(app, runId, w, null, quiet);
    counts.set(userId, count + 1);
  }
  for (const group of groups.values()) {
    if (!group?.items.length) continue;
    const gate = await gateOf(group.spaceId);
    if (gate) await gate.take(app, group, runId, at);
    else await sayInGroup(app, group, groupText(group.items), group.items, { runId });
  }
  return nowhere;
}
