import { seqEvery, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, now } from "../../../../core/util.ts";
import { chatName as knownName } from "../../../../kernel/agent/run/run-scope.ts";
import { createAsk, getAsk, lapseAsk, registerAskHandler, setAskResult } from "../../../../kernel/asks/asks.ts";
import type { UiField, ViewComponent } from "../../../../kernel/asks/ui-blocks.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { talkingHours } from "../../members/ask-people.ts";
import { CHANNEL } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import { confirmer, directOf, guard, KIND_LABEL, suggestDirect } from "./direct.ts";
import { getPost, mine, setPost, todayIn, type Post } from "./posts.ts";
import { UNTIL_HOUR } from "./schema.ts";
import { sendPost } from "./send.ts";

/**
 * 每条要发到群里的先给人看（docs/v2/loops/team-tracking.md 5.5）：同一轮里一个空间的几条合成一张卡，逐条勾、能改字，
 * 飞书上的卡和网页的“待确认的推送”是同一条提问。当天没处理的作废，不会自己发出去。
 */
const POSTS_ASK = "tracking-posts";
/** 一张卡放得下几条，再多的另起一张。 */
const PER_CARD = 8;
const groupOf = (p: Post) => (p.chatName ? `「${p.chatName}」` : p.kind === "nudge" || p.kind === "hello" ? "需求群" : "推送的群");
export const whoOf = async (app: App, p: Post) => (p.items[0]?.userId ? await nameForOthers(app, p.items[0].userId) : null);
const whereOf = async (app: App, p: Post) => [`发到${groupOf(p)}`, await whoOf(app, p) && `@ ${await whoOf(app, p)}`].filter(Boolean).join("，");

async function askAbout(app: App, spaceId: string, posts: Post[]) {
  const n = posts.length, name = (await findSpace(app, spaceId))?.name ?? spaceId;
  const fields = await seqFlatMap(posts, async (p, i): Promise<UiField[]> => {
    const group = `${n > 1 ? `${i + 1}. ` : ""}${KIND_LABEL[p.kind]}`;
    return [
      { id: `s${i}`, type: "toggle", label: await whereOf(app, p), help: p.why, required: false, default: true, group },
      { id: `t${i}`, type: "textarea", label: "原文，可以改", required: false, default: p.text, group },
    ];
  });
  const { id } = await createAsk(app, {
    ...await confirmer(app, spaceId), runId: null, conversationId: null, allowText: false,
    question: `「${name}」有 ${n} 条要由机器人发到群里，你看过才发：\n\n${(await seqMap(posts, async p => `${await whereOf(app, p)}（${p.why}）：\n${p.text}`)).join("\n\n")}`,
    ui: {
      head: { title: n > 1 ? `要发到群里的 ${n} 条` : "要发到群里的一条", subtitle: name },
      body: `勾着的由机器人发出去，去掉勾的不发，字可以直接改。今天 ${UNTIL_HOUR} 点前没处理就作废。`,
      // 带格式的先给看发出去是什么样，原文在下面改。飞书里换一行就是换行，网页上要写明。
      view: posts.filter(p => p.kind === "status" || p.kind === "change").flatMap((p): ViewComponent[] => [
        { type: "heading", text: `${KIND_LABEL[p.kind]}，发出去是这样` }, { type: "markdown", text: p.text.replace(/([^\n])\n(?=[^\n-])/g, "$1  \n") },
      ]),
      fields, submitLabel: n > 1 ? "发勾上的" : "就这样",
    },
    context: { handler: POSTS_ASK, space: spaceId, posts: posts.map(p => p.id) },
  });
  for (const p of posts) await setPost(app, p.id, { state: "waiting", askId: id });
}
registerAskHandler(POSTS_ASK, async (app, ask, ctx) => {
  const results: string[] = [], by = ask.answeredBy!, at = new Date();
  for (const [i, id] of (ctx.posts as string[]).entries()) {
    const p = (await getPost(app, id))!;
    let said = "不发";
    if (ask.value?.[`s${i}`] === true) {
      said = await sendPost(app, id, by, at, String(ask.value[`t${i}`]));
      const done = (await getPost(app, id))!;
      if (done.state === "sent" && !done.edited) await suggestDirect(app, done);
    } else await setPost(app, id, { state: "dropped", decidedBy: by, decidedAt: now() }, ["waiting"]);
    results.push(`${KIND_LABEL[p.kind]}，${await whereOf(app, p)}：${said}`);
  }
  await app.emit({ type: "changed", entity: "space", id: String(ctx.space) });
  await setAskResult(app, ask.id, results.join("\n"));
}, guard, undefined, undefined, async (_app, _ask, ctx, _by, answer) => {
  if ((ctx.posts as string[]).some((_, i) => answer.value?.[`s${i}`] === true && !answer.value[`t${i}`])) throw new HttpError(400, "勾了要发的，原文不能是空的");
});

/** 群叫什么：见过的群有名字，没见过的问一次渠道。 */
async function chatName(app: App, chatId: string) {
  const name = await knownName(app, chatId);
  return name !== chatId ? name : (await channelOf(app, CHANNEL)?.chat?.(chatId).catch(() => null))?.name || null;
}
/** 这一轮攒下的：点过“以后直接发”的发出去，其余每个空间一张卡。 */
export async function present(app: App, at: Date) {
  const held = await mine(app, "held"), day = todayIn(app, at);
  for (const spaceId of new Set(held.map(p => p.spaceId))) {
    const ask: Post[] = [];
    for (const h of held.filter(x => x.spaceId === spaceId)) {
      const p = { ...h, day, chatName: h.chatName ?? await chatName(app, h.chatId) };
      await setPost(app, p.id, { day, chatName: p.chatName });
      const direct = await directOf(app, p);
      if (direct) await sendPost(app, p.id, direct.by, at);
      else ask.push(p);
    }
    for (let i = 0; i < ask.length; i += PER_CARD) await askAbout(app, spaceId, ask.slice(i, i + PER_CARD));
    await app.emit({ type: "changed", entity: "space", id: spaceId });
  }
}

/** 当天过了能发的时间还没处理的作废；这种推送关掉了的也作废。 */
export async function lapseWaiting(app: App, at: Date) {
  const waiting = await mine(app, "waiting"), over = !await talkingHours(app, at), day = todayIn(app, at);
  for (const ask of new Set(waiting.map(p => p.askId!))) {
    const posts = waiting.filter(p => p.askId === ask);
    const off = await seqEvery(posts, async p => p.kind !== "hello" && !(await trackingOf(app, p.spaceId)).push[p.kind].on);
    if (!off && !over && posts[0].day === day) continue;
    const why = off ? "这种推送已经关掉了" : "当天没处理";
    await lapseAsk(app, ask, why, "没有发");
    // 刚答的那张正在发，不动它。
    if (posts[0].day !== day || (await getAsk(app, ask)).status !== "answered") for (const p of posts) await setPost(app, p.id, { state: "lapsed", reason: why }, ["waiting"]);
  }
}
