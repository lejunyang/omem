import { seqFilter, seqFind, seqFlatMap, seqMap, seqSome } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one, setKv, dbAfter } from "../../../../core/db.ts";
import { listSpaces } from "../../../../core/spaces.ts";
import { activeUser, findUser, listUsers, nameForOthers } from "../../../../core/users.ts";
import { now, zonedParts } from "../../../../core/util.ts";
import { chatSettings, setChatSettings } from "../../../../kernel/agent/session/threads.ts";
import { getAsk, lapseAsk } from "../../../../kernel/asks/asks.ts";
import { botInvitesOf, type BotInvites } from "../../../../kernel/channels/bot-invites.ts";
import type { ChannelInstance } from "../../../../kernel/channels/contract.ts";
import { captureRoutingOf } from "../../../../kernel/channels/points.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { chatBinding } from "../../../../kernel/identity/capture-space.ts";
import { readerChats } from "../../../../kernel/identity/chat-readers.ts";
import { selfAssist } from "../../../../kernel/identity/member-assist.ts";
import { can } from "../../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { workdayHour } from "../../../../kernel/runs/work-hours.ts";
import { findSourceByUri, upsertSource } from "../../../sources/store.ts";
import { linePeople } from "../../members/people.ts";
import { findItem, type Item } from "../../store.ts";
import { chatFollowStates, materialChat } from "../../work/chat-follow-state.ts";
import { addMaterials, itemMaterials } from "../../work/materials.ts";
import { CHANNEL } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import { askAboutExternal, askToPull, draftHello } from "./asks.ts";
import { groupsIn, stillOpen, takeNoted, type Found } from "./find.ts";
import { recordAttempt, setTrace, today, traceOf, traces, type Trace } from "./state.ts";

/**
 * 机器人自动进需求群（docs/v2/loops/team-tracking.md 5.6）。不在群里时依次试：本人的身份（他允许过才用），群里打开了
 * 开关的成员的身份，再私聊这件需求的负责人请他点一下。被移出过的群不再进；有外部人员的先问本人；要群管理员批准的不反复试。
 */
const DAY_KEY = "tracking_join_day", DAILY_FROM = 10;
/** 哪天给他发过请他拉的卡片，一个人一天最多一张。 */
const cardKey = (userId: string) => `tracking_join_card:${userId}`;
const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key=?", key))?.value;

/** 点卡片、机器人进群的事件和定时这一轮会同时来，一个一个办。 */
const turns = new WeakMap<App, Promise<unknown>>();
function inTurn<T>(app: App, fn: () => Promise<T>): Promise<T> {
  const next = (turns.get(app) ?? Promise.resolve()).catch(() => {}).then(() => dbAfter(() => fn()));
  turns.set(app, next);
  return next;
}
type Port = BotInvites & { inside(chatId: string): Promise<boolean | null> };
/** 渠道没接上、或者模块关了，整个不跑。 */
function portOf(app: App): Port | null {
  const invites = botInvitesOf(CHANNEL), bot: ChannelInstance | null = channelOf(app, CHANNEL);
  return moduleEnabled("tracking") && invites && bot?.inChat ? { ...invites, inside: id => bot.inChat!(id) } : null;
}

/** 挂在 object-poll 上：单子变了、有新群的当轮看，全部的每个工作日上午看一次。 */
export async function joinRound(app: App, at = new Date()) {
  const noted = takeNoted(app), port = portOf(app);
  if (!port) return;
  const { date } = zonedParts(at, app.config.timezone), hour = await workdayHour(app, at);
  const daily = hour !== null && hour >= DAILY_FROM && await kv(app, DAY_KEY) !== date;
  if (!daily && !noted.size) return;
  if (daily) await setKv(app.db, DAY_KEY, date);
  if (daily) await inTurn(app, async () => lapseEnded(app));
  const wanted: Wanted[] = [];
  for (const space of await listSpaces(app)) {
    if (!(await trackingOf(app, space.id)).join.enabled) continue;
    for (const g of await groupsIn(app, space.id, daily ? null : noted)) {
      if (wanted.some(w => w.g.id === g.id)) continue;
      const w = await inTurn(app, () => settle(app, port, g)).catch(e => console.warn(`[omem] 需求群 ${g.id} 这一轮没看成：${(e as Error).message}`));
      if (w) wanted.push(w);
    }
  }
  if (wanted.length) await inTurn(app, () => askPeople(app, wanted, date));
}

/** 这个群要请谁拉。 */
type Wanted = { g: Found; to: string };
async function settle(app: App, port: Port, g: Found): Promise<Wanted | void> {
  if ((await chatSettings(app, CHANNEL, g.id)).botRemovedAt) return;
  const t = await traceOf(app, g.id), inside = await port.inside(g.id);
  if (inside === null) return;
  if (inside) {
    if (await waiting(app, t)) return void await arrived(app, g, t!.state === "pending" ? t!.who! : null);
    // 群早就进了，又有一件需求用它：也挂上。
    if (t?.state === "joined" && t.space === g.space && g.items.some(i => !t.items.includes(i.id))) {
      await fileGroup(app, g);
      await setTrace(app, { ...g, items: [...await seqFlatMap(t.items, async id => await findItem(app, id) ?? []), ...g.items.filter(i => !t.items.includes(i.id))] }, "joined", { who: t.who });
    }
    return;
  }
  // 进去过、现在不在了，是断线时被移出的，那条事件没收到。
  if (t?.state === "joined") return void await setChatSettings(app, CHANNEL, g.id, { botRemovedAt: now() });
  if (await waiting(app, t) || t?.external === "no" || await asking(app, t)) return;
  return tryThenAsk(app, port, g, await helpers(app, port, g));
}
const asking = async (app: App, t: Trace | null) => !!t?.ask && (await getAsk(app, t.ask)).status === "pending";
/** 在等群管理员批准，或者请了人还没答：机器人一进群就算办成。 */
const waiting = async (app: App, t: Trace | null) => t?.state === "pending" || t?.state === "asked" && await asking(app, t);

/**
 * 不用再问就能用谁的身份：允许过的本人，和打开了“用我的身份把机器人拉进我的需求群”的成员。
 * 在不在群里先看各人自己能读到的群。omem 从没见过的群那里查不到，这时只有这件需求自己的人再用他自己的登录看一眼。
 */
async function helpers(app: App, port: Port, g: Found) {
  const host = (await hostAccount(app)).userId, own = new Set(await seqFlatMap(g.items, async i => [i.userId, ...(await linePeople(app, i.id)).map(p => p.userId)]));
  const out = (await trackingOf(app, g.space)).join.asOwner ? [host] : [];
  for (const u of await listUsers(app)) {
    if (u.id === host || u.kind !== "person" || !activeUser(u) || !await can(app, u.id, "space.read", g.space)) continue;
    if ((await selfAssist(app, u.id)).joinGroups === true && ((await readerChats(app, u.id)).has(g.id) || own.has(u.id)) && await port.mayInvite(app, u.id)) out.push(u.id);
  }
  return out;
}

/** 依次用这些人的身份试，成了就停。 */
async function tryJoin(app: App, port: Port, g: Found, users: string[]): Promise<Trace> {
  const t = await traceOf(app, g.id), { joined, failed } = await today(app, g.space), left = (await trackingOf(app, g.space)).join.perDay - joined;
  if (left <= 0) return setTrace(app, g, "limit");
  let error: string | undefined;
  for (const who of users) {
    const seen = failed(g.id, who) ? null : await port.look(app, who, g.id);
    if (!seen) continue;
    g.name = seen.name ?? g.name;
    if (seen.external && t?.external !== "ok") return setTrace(app, g, "external", { ask: (await askAboutExternal(app, g)).id });
    try {
      const result = await port.invite(app, who, g.id);
      await recordAttempt(app, g, who, result);
      if (result === "joined") return await arrived(app, g, who);
      return await setTrace(app, g, "pending", { who });
    } catch (e) {
      error = (e as Error).message;
      await recordAttempt(app, g, who, "failed", error);
    }
  }
  return setTrace(app, g, error ? "failed" : "nobody", { error });
}
async function tryThenAsk(app: App, port: Port, g: Found, users: string[]): Promise<Wanted | void> {
  const { state } = await tryJoin(app, port, g, users), to = state === "failed" || state === "nobody" ? await personToAsk(app, g, users) : null;
  if (to) return { g, to };
}
/** 请负责人拉，同一个人的几个群合成一张卡。`day` 这天已经给他发过一张的，留到下个工作日那一轮。 */
async function askPeople(app: App, wanted: Wanted[], day: string) {
  for (const who of new Set(wanted.map(w => w.to))) {
    const groups = wanted.filter(w => w.to === who).map(w => w.g);
    const ask = await kv(app, cardKey(who)) === day ? undefined : (await askToPull(app, groups, who)).id;
    if (ask) await setKv(app.db, cardKey(who), day);
    for (const g of groups) await setTrace(app, g, ask ? "asked" : "later", { who, ask });
  }
}
/** 这件需求的负责人。答过的不再问；身份刚试过的（`tried`）问了也一样，不问。 */
async function personToAsk(app: App, g: Found, tried: string[]) {
  const bot = channelOf(app, CHANNEL)!, t = await traceOf(app, g.id);
  return await seqFind([...new Set(g.items.map(i => i.userId))], async id => {
    const u = await findUser(app, id);
    return !tried.includes(id) && !t?.declined?.includes(id) && !t?.agreed?.includes(id) && activeUser(u) && u.kind === "person" && u.role !== "observer" && await can(app, id, "space.read", g.space) && !!await bot.direct(id);
  }) ?? null;
}

// ------------------------------------------------------------------ 进群以后

/** 这个群在空间里的材料。还没有人说话的先占一份空的：事项当场挂得上，之后的消息接着写进这一份。 */
async function sourceOf(app: App, g: Found) {
  const uri = captureRoutingOf(CHANNEL)!.sourceUri!(g.id), had = await findSourceByUri(app, g.space, uri);
  return had && !had.deletedAt ? had.id : (await upsertSource(app, { spaceId: g.space, uri, title: g.name ?? "需求群", kind: "chat", text: "", meta: { chatId: g.id, chatMode: "group", chatKind: "group" } })).id;
}
/** 群的内容归到这个空间，群挂到这几件需求上。已经有人把群归到别的空间时不动它。 */
export async function fileGroup(app: App, g: Found) {
  const bound = await chatBinding(app, CHANNEL, g.id);
  if (bound && bound !== g.space) return;
  await botInvitesOf(CHANNEL)!.bind(app, g.id, g.space);
  const source = await sourceOf(app, g), host = (await hostAccount(app)).userId;
  for (const { id } of g.items) {
    if ((await chatFollowStates(app, id)).get(g.id)?.state === "removed" || await seqSome(await itemMaterials(app, id), async m => await materialChat(app, m) === g.id)) continue;
    await addMaterials(app, id, [{ kind: "source", ref: source, note: "需求群" }], host, "agent");
  }
}
async function arrived(app: App, g: Found, by: string | null) {
  const t = await traceOf(app, g.id);
  if (t?.state === "pending") await recordAttempt(app, g, t.who!, "joined");
  const done = await setTrace(app, g, "joined", { who: by ?? undefined });
  // 卡片上还有别的群等他答的，卡片留着。
  if (t?.ask && !(await traces(app)).some(x => x.ask === t.ask)) await lapseAsk(app, t.ask, "机器人已经进群了", "已经进群");
  await fileGroup(app, g);
  await draftHello(app, g, by);
  return done;
}
const foundOf = async (app: App, chatId: string, t: Trace): Promise<Found | null> => {
  const items = await seqFilter(await seqMap(t.items, id => findItem(app, id)), async (i): Promise<boolean> => !!i && await stillOpen(app, i)) as Item[];
  return items.length ? { id: chatId, name: t.name, space: t.space, items } : null;
};
/** 渠道说机器人进了一个群。`by` 是把它拉进来的成员；等群管理员批准的，还算原来那个人拉的。 */
export function botArrived(app: App, chatId: string, by: string | null) {
  return inTurn(app, async () => {
    const port = portOf(app), t = await traceOf(app, chatId), g = port && await waiting(app, t) ? await foundOf(app, chatId, t!) : null;
    if (g) await arrived(app, g, t!.state === "pending" ? t!.who! : by);
  });
}

// ------------------------------------------------------------------ 提问的回答

/** 负责人答了卡片：`picked` 里的只用他的身份拉，别的不再问他；按 `chats` 的先后给出每个群写在卡上的结果。 */
export const answerPull = (app: App, chats: string[], userId: string, picked: Set<string>) => inTurn(app, async () => {
  const out: string[] = [];
  for (const id of chats) out.push(await answerOne(app, id, userId, picked.has(id)));
  return out;
});
async function answerOne(app: App, chatId: string, userId: string, yes: boolean) {
  const port = portOf(app), t = (await traceOf(app, chatId))!, g = await foundOf(app, chatId, t);
  if (t.state === "joined") return "机器人已经在群里了";
  if (!yes) {
    if (g) await setTrace(app, g, "nobody", { declined: [...t.declined ?? [], userId] });
    return "记下了，这个群不再问你";
  }
  if (!g) return "这件需求已经结束了，不用拉了";
  if (!port || !(await trackingOf(app, g.space)).join.enabled) return "自动进群现在关着，没有拉";
  // 今天的次数用完了，不算他答过，之后再请他。
  if ((await today(app, g.space)).joined >= (await trackingOf(app, g.space)).join.perDay) return resultText(app, await setTrace(app, g, "limit"));
  await setTrace(app, g, "nobody", { agreed: [...new Set([...t.agreed ?? [], userId])] });
  if (await port.inside(chatId)) { await arrived(app, g, null); return "机器人已经在群里了"; }
  const done = await tryJoin(app, port, g, [userId]);
  return done.state === "nobody" ? "没拉成：你不在这个群里，或者登录后看不到它" : await resultText(app, done);
}
/** 本人答了“有外部人员”。答应以后接着拉；之前在卡上点过“拉进来”、停在这一步的人，这时用他的身份。 */
export const answerExternal = (app: App, chatId: string, yes: boolean) => inTurn(app, async () => {
  const port = portOf(app), t = (await traceOf(app, chatId))!, g = await foundOf(app, chatId, t);
  if (!g) return "这件需求已经结束了，不用进了";
  const { agreed = [] } = await setTrace(app, g, "nobody", { external: yes ? "ok" : "no" });
  if (!yes) return "记下了，不再自动进这个群";
  if (!port || !(await trackingOf(app, g.space)).join.enabled) return "自动进群现在关着，没有拉";
  const wanted = await tryThenAsk(app, port, g, [...new Set([...await helpers(app, port, g), ...agreed])]);
  if (wanted) await askPeople(app, [wanted], zonedParts(Date.now(), app.config.timezone).date);
  return resultText(app, (await traceOf(app, chatId))!);
});
async function resultText(app: App, t: Trace) {
  switch (t.state) {
    case "joined": return "机器人进群了";
    case "pending": return "要群管理员批准，批准后机器人就进去，不用再点";
    case "external": return `群里有外部人员，先去问${await nameForOthers(app, (await hostAccount(app)).userId)}了，同意后就用你的身份拉`;
    case "asked": return `已经私聊请${await nameForOthers(app, t.who)}拉它进去`;
    case "later": return `今天已经请${await nameForOthers(app, t.who)}拉过别的群，下个工作日再请他`;
    case "limit": return "今天自动进群的次数用完了，之后再试";
    case "failed": return `没拉进去：${t.error}`;
    default: return "现在没有人能拉它进去，之后再试";
  }
}

/** 需求结束了、来源停用了，或者空间关掉了自动进群：还没答的提问一起作废。 */
async function lapseEnded(app: App) {
  const open = await seqFilter(await traces(app), t => asking(app, t));
  const over = async (t: typeof open[number]) => (!await foundOf(app, t.id, t) ? "这件需求结束了，或者不再跟踪" : (await trackingOf(app, t.space)).join.enabled ? null : "这个空间关掉了自动进需求群");
  // 一张卡上还有一个群要拉，就留着。
  for (const ask of new Set(open.map(t => t.ask!))) {
    const why = await seqMap(open.filter(t => t.ask === ask), over);
    if (why.every(Boolean)) await lapseAsk(app, ask, why[0]!);
  }
}
