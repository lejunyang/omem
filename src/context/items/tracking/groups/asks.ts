import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one, setKv, withinTx } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, webLink } from "../../../../core/util.ts";
import { createAsk, lapseAsk, registerAskHandler, setAskResult, type Ask } from "../../../../kernel/asks/asks.ts";
import { botInvitesOf } from "../../../../kernel/channels/bot-invites.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { addPost, todayIn } from "../push/posts.ts";
import { CHANNEL, seesGroup } from "../report-chats.ts";
import type { Tracking, TrackingPatch } from "../schema.ts";
import { saveTracking, trackingOf } from "../settings.ts";
import { groupsOf, noteRequirements, requirementsIn, type Found } from "./find.ts";
import { today } from "./state.ts";

/** 进群要问人的几件事：请负责人拉、有外部人员先问本人、能不能用本人的身份拉。 */
const PULL_ASK = "tracking-pull", EXTERNAL_ASK = "tracking-external", CONSENT_ASK = "tracking-as-owner";

export const titlesOf = (g: Found) => `《${g.items[0].title}》${g.items.length > 1 ? `等 ${g.items.length} 件需求` : ""}`;
const itemLink = (app: App, g: Found) => ({ text: "看这件需求", url: webLink(app, `#/${g.items[0].kind === "line" ? "work" : "items"}/${encodeURIComponent(g.items[0].id)}`) });
const spaceName = async (app: App, g: Found) => (await findSpace(app, g.space))?.name ?? g.space;
const guard = (_app: App, ask: Ask, _ctx: unknown, by: string) => { if (by !== ask.userId) throw new HttpError(403, "只有被问的人能回答"); };

/** 卡片上的一个群：`label` 是给他看的叫法，结果也照它写。 */
type Listed = { chat: string; space: string; label: string };
/** 群名只在单子上写着，或者他看得到这个群时才写。 */
const nameFor = async (app: App, g: Found, userId: string) =>
  (await groupsOf(app, g.items[0])).some(x => x.id === g.id && x.from === "ticket") || await (await seesGroup(app, g.space, userId))(g.id) ? g.name : null;
/** 请负责人用自己的身份拉，几个群合成一张卡，逐个勾。 */
export async function askToPull(app: App, groups: Found[], userId: string): Promise<Ask> {
  const port = botInvitesOf(CHANNEL)!, authorized = await port.mayInvite(app, userId), [g] = groups, single = groups.length === 1;
  const names = await seqMap(groups, x => nameFor(app, x, userId));
  const listed = groups.map((x, i): Listed => ({ chat: x.id, space: x.space, label: names[i] ? `「${names[i]}」` : `${titlesOf(x)}的群` }));
  const spaces = [...new Set(await seqMap(groups, x => spaceName(app, x)))].map(n => `「${n}」`).join("");
  return createAsk(app, {
    runId: null, conversationId: null, userId, allowText: false, options: single ? [{ label: "拉进来" }, { label: "不用" }] : [],
    question: (single
      ? `把 omem 的机器人拉进${listed[0].label}？\n\n这是${titlesOf(g)}的需求群。点“拉进来”，就用你自己的飞书身份把机器人拉进去，只拉它一个；之后群里的消息归到${spaces}。点“不用”，这个群不再问你。`
      : `把 omem 的机器人拉进你负责的 ${groups.length} 个需求群？\n\n勾上的，就用你自己的飞书身份把机器人拉进去，只拉它一个；之后群里的消息归到${spaces}。没勾的不拉，也不再问你。`)
      + (authorized ? "" : `\n\n你还没有授权“拉人进群”：先点下面的链接授权，再回来${single ? "点“拉进来”" : "提交"}。`),
    ui: {
      head: { title: "把机器人拉进需求群", subtitle: single ? g.items[0].title : `${groups.length} 个群` },
      links: [...(authorized ? [] : [{ text: "授权“拉人进群”", url: await port.authorizeLink(app) }]), ...(single ? [itemLink(app, g)] : [])],
      ...(single ? {} : { submitLabel: "拉进勾上的", fields: groups.map((x, i) => ({ type: "toggle" as const, id: `g${i}`, label: names[i] ? `${listed[i].label}：${titlesOf(x)}` : listed[i].label, required: false })) }),
    },
    context: { handler: PULL_ASK, groups: listed },
  });
}
const pickedOf = (groups: Listed[], a: Ask) => (a.value ? groups.filter((_, i) => a.value![`g${i}`] === true) : a.choice === 0 ? groups : []);
registerAskHandler(PULL_ASK, async (app, ask, ctx) => {
  const { answerPull } = await import("./join.ts"), groups = ctx.groups as Listed[];
  const results = await answerPull(app, groups.map(g => g.chat), ask.userId, new Set(pickedOf(groups, ask).map(g => g.chat)));
  await setAskResult(app, ask.id, groups.length === 1 ? results[0] : groups.map((g, i) => `${g.label}：${results[i]}`).join("\n"));
}, guard, undefined, undefined, async (app, _ask, ctx, by, answer) => {
  const picked = pickedOf(ctx.groups as Listed[], answer);
  if (!picked.length) return;
  // 一个都拉不了时卡片留着；有拉得了的，拉不了的那几个写在结果里。
  const blocked = await seqMap(picked, async g => {
    const { enabled, perDay } = (await trackingOf(app, g.space)).join;
    return !enabled ? "这个空间已经关掉了自动进群" : (await today(app, g.space)).joined >= perDay ? `今天已经进了 ${perDay} 个群，到上限了，明天再点` : null;
  });
  if (blocked.every(Boolean)) throw new HttpError(409, blocked[0]!);
  if (!await botInvitesOf(CHANNEL)?.mayInvite(app, by)) throw new HttpError(403, "先授权“拉人进群”，再点一次");
});

export const askAboutExternal = async (app: App, g: Found) => createAsk(app, {
  runId: null, conversationId: null, userId: (await hostAccount(app)).userId, allowText: false, options: [{ label: "让它进去" }, { label: "不用" }],
  question: `「${g.name ?? "一个需求群"}」里有外部人员，要让机器人进去吗？\n\n这是「${await spaceName(app, g)}」里${titlesOf(g)}的需求群。进去以后，群里的消息归到这个空间。点“不用”，之后不再自动进这个群。`,
  ui: { head: { title: "有外部人员的需求群", subtitle: g.items[0].title }, links: [itemLink(app, g)] },
  context: { handler: EXTERNAL_ASK, chat: g.id },
});
registerAskHandler(EXTERNAL_ASK, async (app, ask, ctx) => {
  const { answerExternal } = await import("./join.ts");
  await setAskResult(app, ask.id, await answerExternal(app, String(ctx.chat), ask.choice === 0));
}, guard);

/** 进群后说的一句，和别的推送一样先给人看，点了才发（../push/confirm.ts）。 */
export async function draftHello(app: App, g: Found, by: string | null) {
  await withinTx(app.db, async () => {
    await addPost(app, {
      spaceId: g.space, kind: "hello", chatId: g.id, chatName: g.name, day: todayIn(app, new Date()), why: "机器人刚进群，说明是为哪件需求来的",
      text: `我是为${titlesOf(g)}来的${by ? `，${await nameForOthers(app, by)}让我来的` : ""}；不需要的话把我移出去就行，我不会再自己进来。`,
      items: g.items.map(i => ({ itemId: i.id, text: "", key: "hello" })),
    });
  });
}

/**
 * 别人打开了自动进群，不等于本人同意用他的身份：问本人一次，之前跳过他。他自己在设置里定了，就不用再答。
 * 一个空间只问一次，提问的编号记在 kv。
 */
export async function ownerConsent(app: App, spaceId: string, by: string, before: Tracking["join"], patch: NonNullable<TrackingPatch["join"]>) {
  const key = `tracking_join_owner:${spaceId}`, host = (await hostAccount(app)).userId;
  const asked = (await one<{ value: string }>(app.db, "select value from kv where key=?", key))?.value;
  if (by === host) {
    if (asked && patch.asOwner !== undefined) await lapseAsk(app, asked, "已经在设置里定了", "已经定了");
    return;
  }
  if (asked || before.enabled || !patch.enabled || before.asOwner) return;
  const name = (await findSpace(app, spaceId))!.name;
  const { id } = await createAsk(app, {
    runId: null, conversationId: null, userId: host, allowText: false, options: [{ label: "允许" }, { label: "不用我的" }],
    question: `「${name}」打开了自动进需求群，要不要允许用你的身份拉机器人进你在的群？\n\n${await nameForOthers(app, by)}打开的。允许以后，这个空间的需求群你在里面、机器人还没进去时，就用你的飞书身份把机器人拉进去，只拉它一个，每次都有记录。有外部人员的群还是先问你。不允许就只用同意帮忙的成员和负责人的身份。之后可以在团队跟踪的设置里改。`,
    ui: { head: { title: "用你的身份拉机器人进需求群", subtitle: name }, links: [{ text: "团队跟踪的设置", url: webLink(app, `#/tracking/${encodeURIComponent(spaceId)}?tab=settings`) }] },
    context: { handler: CONSENT_ASK, space: spaceId },
  });
  await setKv(app.db, key, id);
}
registerAskHandler(CONSENT_ASK, async (app, ask, ctx) => {
  if (ask.choice !== 0) return;
  const space = String(ctx.space);
  await saveTracking(app, space, ask.userId, { join: { asOwner: true } });
  noteRequirements(app, (await requirementsIn(app, space)).map(i => i.id));
}, guard);
