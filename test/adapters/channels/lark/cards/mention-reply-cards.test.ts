import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { askCard } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import "../../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { answeredSpec } from "../../../../../src/adapters/channels/lark/messages/mention-reply.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { forgetChatBots } from "../../../../../src/adapters/channels/lark/identity/forward-group.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { addressedAsk, answerAsk, createAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";
import { mentionChannel, type MentionInfo } from "../../../../../src/loops/mentions/channel.ts";
import { replyMode, replyToAsker } from "../../../../../src/loops/mentions/handling.ts";
import { decideMentionReply, draftAsk, draftMentionReply, keepDrafting } from "../../../../../src/loops/mentions/mention-reply.ts";
import { replyRest } from "../../../../../src/loops/mentions/reply-ladder.ts";
import { noteAsk, noteHandling } from "../../../../../src/loops/mentions/reply-learn.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

/** The cards the code before the move made for the same input (generated from it, test/…/fixtures). */
const before = JSON.parse(readFileSync(new URL("./fixtures/mention-reply-cards.json", import.meta.url), "utf8")) as Record<string, {
  mention: MentionInfo; text?: string; head?: { title: string; markdown: string } | null; cfg?: Record<string, string>; reason?: string | null; note?: string | null; card: Record<string, unknown>;
}>;
/** Run ids differ between runs: the links to them are compared without the id. */
const face = (card: unknown) => JSON.parse(JSON.stringify(card).replace(/#\/runs\/[a-z0-9_]+/gi, "#/runs/RUN"));

/** What the bot sent: new messages, replies under a message, card patches. */
const sent: { to: string; content: string }[] = [];
let failReply = 0;
/** A reply that takes this long (ms): longer than a card's callback waits for the answer. */
let slowReply = 0;
beforeAll(() => {
  setLarkClient({ im: { message: {
    create: async ({ data }: any) => { sent.push({ to: data.receive_id, content: data.content }); return { code: 0, data: { message_id: `om_bot${sent.length}`, chat_id: data.receive_id } }; },
    reply: async ({ path, data }: any) => {
      if (failReply > 0) { failReply--; throw new Error("网络断了"); }
      if (slowReply) await new Promise((ok) => setTimeout(ok, slowReply));
      sent.push({ to: `reply:${path.message_id}`, content: data.content });
      return { code: 0, data: { message_id: `om_bot${sent.length}`, thread_id: "omt_new" } };
    },
    patch: async ({ path, data }: any) => { sent.push({ to: `patch:${path.message_id}`, content: data.content }); return { code: 0, data: {} }; },
  } } } as never);
  // omem's bot is already in the asker's group: nobody is invited.
  setLarkCliForTests(async (args) => (args.includes("+chat-members-list") ? { data: { bots: [{ app_id: "cli_demo", name: "omem" }] } } : { data: {} }));
});
afterAll(() => {
  setLarkClient(null);
  setLarkCliForTests(null);
});

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
beforeEach(() => {
  sent.length = 0;
  failReply = 0;
  slowReply = 0;
  forgetChatBots("oc_team");
  vi.useFakeTimers({ now: new Date("2026-12-10T06:30:00Z"), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  setDisabledModules([]);
  for (const app of apps.splice(0)) app.db.close();
});

/** The owner (ou_owner), a member 小林 (ou_member) and an admin 老周 (ou_admin), as the main bot knows them. */
async function setup(cfg: Record<string, string> = {}) {
  const app = await testApp();
  apps.push(app);
  Object.assign(app.config, { webUrl: "https://omem.example.com", timezone: "Asia/Shanghai" });
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_demo", ownerOpenId: "ou_owner" });
  Object.assign(app.config.mentions.reply.lark, cfg);
  await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner')");
  await linkIdentity(app, "owner", "lark", "ou_owner", { kind: "alias" });
  await createUser(app, { id: "xiaolin", name: "小林" });
  await createUser(app, { id: "laozhou", name: "老周", role: "admin" });
  await linkIdentity(app, "xiaolin", "lark", "ou_member", { kind: "alias" });
  await linkIdentity(app, "laozhou", "lark", "ou_admin", { kind: "alias" });
  return app;
}
const handling = async (app: Awaited<ReturnType<typeof testApp>>, m: MentionInfo) =>
  (await createRun(app, { userId: "owner", kind: "agent", title: "处理", notBefore: new Date(Date.now() + 3600_000).toISOString(), input: { spec: "assistant", task: "", mention: m } })).id;
const cardOf = (s: { content: string }) => JSON.parse(s.content) as Record<string, unknown>;
const click = (app: Awaited<ReturnType<typeof testApp>>, messageId: string, openId: string, action: Record<string, unknown>) =>
  handleCardAction(app, { operator: { open_id: openId }, context: { open_message_id: messageId }, action }) as Promise<{ toast: { type: string; content: string }; card?: { data: Record<string, unknown> } }>;
const askOf = async (app: Awaited<ReturnType<typeof testApp>>, interaction: string) => (await one<{ askId: string }>(app.db, "select json_extract(payload, '$.askId') askId from card_interactions where id = ?", interaction))!.askId;
const group = before["draft-group"].mention;

describe("有人找你的草稿卡改成提问：卡面不变", () => {
  for (const name of ["draft-group", "draft-group-head", "draft-group-long", "draft-p2p-group", "draft-p2p-signed", "draft-p2p-doubao-head"]) {
    it(`${name}：发出的卡和渲染器对提问画的卡都和搬家前一样`, async () => {
      const f = before[name];
      const app = await setup(f.cfg);
      const id = await handling(app, f.mention);
      const r = await draftMentionReply(app, id, f.mention, f.text!, f.head ?? undefined);
      expect(face(cardOf(sent[0]))).toEqual(face(f.card));
      expect(sent[0].to).toBe("oc_owner");
      const ask = await getAsk(app, await askOf(app, r.id));
      expect(face(await askCard(app, ask))).toEqual(face(f.card));
      // A question only for the owner, kept off the web's list (its card is where it is answered).
      expect(ask).toMatchObject({ status: "pending", handler: "mention-reply", userId: "owner", runId: id });
      expect(await one(app.db, "select json_extract(context, '$.notificationOnly') n from asks where id = ?", ask.id)).toEqual({ n: 1 });
    });
  }

  for (const [name, action] of [
    ["drop-wrong-head", { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "wrong", why: "排期改到下周了" } }],
    ["drop-none", { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "", why: "" } }],
    ["drop-verbose", { tag: "button", name: "submit", form_value: { f_send: "不发", f_reason: "太啰嗦" } }],
    ["drop-unfit", { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "unfit", why: "太生硬" } }],
    ["drop-other-head", { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "other", why: "" } }],
    ["drop-noreason", { tag: "button", name: "submit", form_value: { reply: "" } }],
  ] as const) {
    it(`${name}：点了以后回给飞书的卡和搬家前一样，提示“不回复”`, async () => {
      const f = before[name];
      const app = await setup({ group: "draft", p2p: "draft" });
      const id = await handling(app, f.mention);
      const r = await draftMentionReply(app, id, f.mention, "周四可以上线。", f.head ?? undefined);
      const done = await click(app, r.messageId, "ou_owner", action as never);
      expect(done.toast).toEqual({ type: "success", content: "不回复" });
      expect(face(done.card!.data)).toEqual(face(f.card));
      // Kept with the question: drawn again, the card is the same.
      const ask = await getAsk(app, await askOf(app, r.id));
      expect(ask).toMatchObject({ status: "answered", answeredBy: "owner", result: "不回复" });
      expect(face(await askCard(app, ask))).toEqual(face(f.card));
      expect(await one(app.db, "select count(*) n from audit_events where action = 'lark.mention-reply.drop' and json_extract(detail, '$.runId') = ?", id)).toEqual({ n: 1 });
      expect(await one(app.db, "select status from card_interactions where id = ?", r.id)).toEqual({ status: "done" });
    });
  }

  it("升级前发的草稿提问仍能点，交互载荷里的 legacyPurpose 不作失效标记", async () => {
    const app = await setup({ group: "draft", p2p: "draft" });
    const id = await handling(app, group);
    const r = await draftMentionReply(app, id, group, "周四可以上线。");
    await run(app.db, "update card_interactions set payload=json_set(payload,'$.legacyPurpose','mention-reply') where id=?", r.id);
    const done = await click(app, r.messageId, "ou_owner", { tag: "button", name: "drop", value: {}, form_value: { reason: "wrong" } });
    expect(done.toast).toEqual({ type: "success", content: "不回复" });
    expect(await getAsk(app, await askOf(app, r.id))).toMatchObject({ status: "answered", answeredBy: "owner", result: "不回复" });
  });

  it("本人自己回了、还是继续拟：卡面和搬家前一样", async () => {
    for (const name of ["self-group", "self-head"]) {
      const f = before[name];
      const app = await setup();
      const id = await handling(app, f.mention);
      const spec = await answeredSpec(app, f.mention, { runId: id, text: "周四可以上线。", ...(f.head ? { head: f.head } : {}) }, { text: "周四吧，我  确认过了" }, { line: "这条作为例子" });
      const { buildCard } = await import("../../../../../src/adapters/channels/lark/messages/lark-send.ts");
      expect(face(buildCard(spec))).toEqual(face(f.card));
    }
    const app = await setup();
    expect(await keepDrafting(app, "owner", { channel: "lark", kind: "group", card: { title: "没有回复", color: "grey", blocks: [{ markdown: "x" }] } })).toEqual(before["keep-drafting"].card);
  });
});

describe("有人找你的草稿：谁能发、发到哪、记不记审计", () => {
  it("只有本人能点发送：成员、管理员点卡被拒，网页上也看不到这个提问；本人点了才发，发到触发的那条消息下，记审计", async () => {
    const app = await setup({ group: "draft" });
    const id = await handling(app, group);
    const r = await draftMentionReply(app, id, group, "周四可以上线。");
    const askId = await askOf(app, r.id);
    for (const who of ["ou_member", "ou_admin"]) {
      const denied = await click(app, r.messageId, who, { tag: "button", name: "submit", form_value: { reply: "周四可以上线。", reason: "", why: "" } });
      expect(denied.toast.type).toBe("error");
      expect(denied.toast.content).toMatch(/^只有 .+ 可以处理/);
    }
    for (const user of ["xiaolin", "laozhou"]) await expect(() => addressedAsk(app, askId, user)).rejects.toThrow(/没有这个提问/);
    expect((await getAsk(app, askId)).status).toBe("pending");
    expect(sent.filter((s) => s.to.startsWith("reply:"))).toHaveLength(0);

    const ok = await click(app, r.messageId, "ou_owner", { tag: "button", name: "submit", form_value: { reply: "周四下午可以上线。", reason: "", why: "" } });
    expect(ok.toast).toEqual({ type: "success", content: "已回复" });
    expect(JSON.stringify(ok.card)).toContain("周四下午可以上线。");
    expect(sent.filter((s) => s.to.startsWith("reply:")).map((s) => s.to)).toEqual([`reply:${group.lastMessageId}`]);
    const a = await all<{ actor: string; target: string }>(app.db, "select actor, target from audit_events where action = 'lark.mention-reply' and json_extract(detail, '$.runId') = ?", id);
    expect(a).toEqual([{ actor: "owner", target: group.chatId }]);
    expect(await getAsk(app, askId)).toMatchObject({ status: "answered", answeredBy: "owner", result: "已回复" });
    expect((await getRun(app, id)).output.mentionReply).toMatchObject({ via: "group", by: "owner", chatId: group.chatId });
    // A second click: the card is done.
    const again = await click(app, r.messageId, "ou_owner", { tag: "button", name: "submit", form_value: { reply: "再发一次", reason: "", why: "" } });
    expect(again.toast.content).toBe("已经处理过了");
    expect(sent.filter((s) => s.to.startsWith("reply:"))).toHaveLength(1);
  });

  it("发送目标只来自触发的会话：卡片表单、按钮值和网页回答里塞别的会话都没用", async () => {
    const app = await setup({ group: "draft" });
    const id = await handling(app, group);
    const r = await draftMentionReply(app, id, group, "周四可以上线。");
    await click(app, r.messageId, "ou_owner", { tag: "button", name: "submit", value: { action: "send", chatId: "oc_other", replyTo: "om_other" }, form_value: { reply: "好的", chat_id: "oc_other", receive_id: "oc_other", to: "oc_other" } });
    const id2 = await handling(app, { ...group, lastMessageId: "om_q2" });
    const r2 = await draftMentionReply(app, id2, { ...group, lastMessageId: "om_q2" }, "周五可以。");
    await answerAsk(app, await askOf(app, r2.id), { value: { send: "发送", chatId: "oc_other", to: "oc_other" }, text: "周五下午可以。", by: "owner" });
    const out = sent.filter((s) => !s.to.startsWith("patch:") && s.to !== "oc_owner").map((s) => s.to);
    expect(out).toEqual([`reply:${group.lastMessageId}`, "reply:om_q2"]);
    expect(sent.some((s) => s.to.includes("oc_other") || s.to.includes("om_other"))).toBe(false);
    // Answered on the web: the card turns into the result there.
    expect(sent.find((s) => s.to === `patch:${r2.messageId}`)?.content).toContain("周五下午可以。");
  });

  it("发送失败：提问还开着、卡还能点，第二次发出，只发一次", async () => {
    const app = await setup({ group: "draft" });
    const id = await handling(app, group);
    const r = await draftMentionReply(app, id, group, "周四可以上线。");
    failReply = 1;
    const failed = await click(app, r.messageId, "ou_owner", { tag: "button", name: "submit", form_value: { reply: "周四可以上线。", reason: "", why: "" } });
    expect(failed.toast.type).toBe("error");
    expect(failed.toast.content).toMatch(/^没有发出去：/);
    expect((await getAsk(app, await askOf(app, r.id))).status).toBe("pending");
    expect(await one(app.db, "select status, handled_by from card_interactions where id = ?", r.id)).toEqual({ status: "open", handled_by: null });
    const ok = await click(app, r.messageId, "ou_owner", { tag: "button", name: "submit", form_value: { reply: "周四可以上线。", reason: "", why: "" } });
    expect(ok.toast.content).toBe("已回复");
    expect(sent.filter((s) => s.to.startsWith("reply:"))).toHaveLength(1);
    expect(await one(app.db, "select count(*) n from audit_events where action = 'lark.mention-reply'")).toEqual({ n: 1 });
  });

  it("发送比卡片回调等得久：先回“正在处理”，发完后卡片改成结果，没有表单，回复和审计各一次", async () => {
    const app = await setup({ group: "draft" });
    const id = await handling(app, group);
    const r = await draftMentionReply(app, id, group, "周四可以上线。");
    slowReply = 1200;
    const quick = await click(app, r.messageId, "ou_owner", { tag: "button", name: "submit", form_value: { reply: "周四下午可以上线。", reason: "", why: "" } });
    expect(quick.toast.content).toBe("收到，正在处理，完成后卡片会更新");
    await vi.waitFor(() => expect(sent.some((s) => s.to === `patch:${r.messageId}`)).toBe(true), { timeout: 5000 });
    const patches = sent.filter((s) => s.to === `patch:${r.messageId}`);
    expect(patches).toHaveLength(1);
    const card = patches[0].content;
    expect(card).toContain("已回复");
    expect(card).toContain("周四下午可以上线。");
    expect(card).not.toContain('"tag":"form"');
    expect(card).not.toContain("mention_reply");
    expect(sent.filter((s) => s.to.startsWith("reply:"))).toHaveLength(1);
    expect(await one(app.db, "select count(*) n from audit_events where action = 'lark.mention-reply' and json_extract(detail, '$.runId') = ?", id)).toEqual({ n: 1 });
    expect(await getAsk(app, await askOf(app, r.id))).toMatchObject({ status: "answered", result: "已回复" });
  });

  it("自动回复只在处理的 reply 是 auto（本人的持续授权且分诊放行）时发出", async () => {
    const app = await setup({ group: "auto" });
    const lark = mentionChannel("lark");
    const drafted = await handling(app, { ...group, reply: "draft" });
    await expect(lark.reply!.send(app, drafted, "周四可以上线。", "auto")).rejects.toThrow(/没有允许/);
    expect(sent).toHaveLength(0);
    const auto = await handling(app, { ...group, reply: "auto" });
    expect(await replyToAsker(app, auto, "周四可以上线。")).toContain("已回复对方");
    expect(sent.map((s) => s.to)).toEqual([`reply:${group.lastMessageId}`]);
    expect(await one(app.db, "select actor from audit_events where action = 'lark.mention-reply'")).toEqual({ actor: "agent" });
  });

  it("飞书模块关着：不回复，也不抛未处理的异常，结果和没配飞书时一样", async () => {
    const app = await setup({ group: "auto", p2p: "draft" });
    setDisabledModules(["lark"]);
    const lark = mentionChannel("lark");
    expect(await replyMode(app, "owner", lark, { chatKind: "group" })).toBe("off");
    expect(await replyMode(app, "owner", lark, { chatKind: "p2p" })).toBe("off");
    const auto = await handling(app, { ...group, reply: "auto" });
    await expect(replyToAsker(app, auto, "周四可以上线。")).rejects.toThrow(/没有配置飞书机器人，没法回复/);
    const id = await handling(app, group);
    await expect(draftMentionReply(app, id, group, "周四可以上线。")).rejects.toThrow(/没有配置飞书机器人，没法回复/);
    expect(await one(app.db, "select count(*) n from asks where status = 'pending'")).toEqual({ n: 0 });
    await expect(decideMentionReply(app, { runId: id, text: "周四可以上线。" }, true, null, "本人")).rejects.toThrow(/没有配置飞书机器人，没法回复/);
    // A question left from before the module was turned off: answering it sends nothing.
    const ask = await createAsk(app, draftAsk(group, { runId: id, text: "周四可以上线。" }, "owner"));
    await expect(answerAsk(app, ask.id, { value: { send: "发送" }, by: "owner" })).rejects.toThrow(/没有发出去：没有配置飞书机器人/);
    expect((await getAsk(app, ask.id)).status).toBe("pending");
    expect(sent).toHaveLength(0);
    expect(await one(app.db, "select count(*) n from audit_events where action = 'lark.mention-reply'")).toEqual({ n: 0 });
  });
});

describe("还是继续拟改成提问", () => {
  /** Five drafts in a row turned down (不用回): the fifth's card says drafts rest, with 还是继续拟. */
  async function rested(app: Awaited<ReturnType<typeof setup>>) {
    let last!: { r: { id: string; messageId: string }; card: Record<string, unknown> };
    for (let i = 1; i <= 5; i++) {
      const m = { ...group, lastMessageId: `om_q${i}` };
      const id = await handling(app, m);
      // What later drafts learn from (reply-learn.ts): the ask and its handling, as the mention run notes them.
      await noteAsk(app, "owner", `m${i}`, mentionChannel("lark"), m, [{ id: m.lastMessageId, sender: "小王", senderId: "ou_wang", atMs: Date.now(), text: "周四能上线吗？", topicId: null, quoted: null, sourceId: null, ref: null }]);
      await noteHandling(app, `m${i}`, id, "问上线时间");
      const r = await draftMentionReply(app, id, m, "周四可以上线。");
      // Decided a moment after the card went out: a click finds the newest record on the message.
      vi.setSystemTime(Date.now() + 1000);
      const done = await click(app, r.messageId, "ou_owner", { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "", why: "" } });
      last = { r, card: done.card!.data };
    }
    expect(await replyRest(app, "owner", "lark", "group")).toBeTruthy();
    const rest = (await one<{ id: string; askId: string }>(app.db, "select id, json_extract(payload, '$.askId') askId from card_interactions where message_id = ? and (select json_extract(context,'$.handler') from asks where id=json_extract(card_interactions.payload,'$.askId')) = 'mention-reply-rest'", last.r.messageId))!;
    return { ...last, rest };
  }
  const keepClick = { tag: "button", value: { action: "keep-drafting" } };

  it("第五次不发：卡上的“还是继续拟”是只问本人的提问，不进网页列表，卡面和画出来的一样", async () => {
    const app = await setup({ group: "draft" });
    const { card, rest } = await rested(app);
    const blocks = JSON.stringify(card);
    expect(blocks).toContain("还是继续拟");
    expect(blocks).toContain("keep-drafting");
    const ask = await getAsk(app, rest.askId);
    expect(ask).toMatchObject({ status: "pending", handler: "mention-reply-rest", userId: "owner", options: [{ label: "还是继续拟" }] });
    expect(await one(app.db, "select json_extract(context, '$.notificationOnly') n from asks where id = ?", ask.id)).toEqual({ n: 1 });
    expect(face(await askCard(app, ask))).toEqual(face(card));
    expect(await one(app.db, "select purpose, allowed from card_interactions where id = ?", rest.id)).toEqual({ purpose: "ask", allowed: JSON.stringify(["ou_owner"]) });
  });

  it("只有本人能点：成员、管理员被拒，网页上看不到；本人点了照常拟回复，卡和搬家前一样改，只做一次", async () => {
    const app = await setup({ group: "draft" });
    const { r, rest } = await rested(app);
    for (const who of ["ou_member", "ou_admin"]) expect((await click(app, r.messageId, who, keepClick)).toast.content).toMatch(/^只有 .+ 可以处理/);
    for (const user of ["xiaolin", "laozhou"]) await expect(() => addressedAsk(app, rest.askId, user)).rejects.toThrow(/没有这个提问/);
    expect(await replyRest(app, "owner", "lark", "group")).toBeTruthy();
    sent.length = 0;
    const done = await click(app, r.messageId, "ou_owner", keepClick);
    expect(done.toast).toEqual({ type: "success", content: "照常拟回复" });
    const back = JSON.stringify(done.card);
    expect(back).toContain("已改回：群里找你的消息照常拟回复");
    expect(back).not.toContain("keep-drafting");
    expect(await replyRest(app, "owner", "lark", "group")).toBeNull();
    expect(await getAsk(app, rest.askId)).toMatchObject({ status: "answered", answeredBy: "owner", result: "照常拟回复" });
    expect(face(await askCard(app, await getAsk(app, rest.askId)))).toEqual(face(done.card!.data));
    expect(sent.filter((s) => s.to === `patch:${r.messageId}`).map((s) => face(cardOf(s)))).toEqual([face(done.card!.data)]);
    expect((await click(app, r.messageId, "ou_owner", keepClick)).toast.content).toBe("已经处理过了");
    expect(await one(app.db, "select count(*) n from audit_events where action = 'mention-reply.rest-end'")).toEqual({ n: 1 });
  });

  it("网页上答：照常拟回复，飞书卡跟着改成结果", async () => {
    const app = await setup({ group: "draft" });
    const { r, rest } = await rested(app);
    sent.length = 0;
    const done = await answerAsk(app, rest.askId, { choice: 0, by: "owner" });
    expect(done).toMatchObject({ status: "answered", result: "照常拟回复" });
    expect(await replyRest(app, "owner", "lark", "group")).toBeNull();
    const patched = sent.filter((s) => s.to === `patch:${r.messageId}`);
    expect(patched).toHaveLength(1);
    expect(patched[0].content).toContain("已改回：群里找你的消息照常拟回复");
    expect(patched[0].content).not.toContain("keep-drafting");
    expect(await one(app.db, "select status from card_interactions where id = ?", rest.id)).toEqual({ status: "done" });
  });

  it("飞书模块关着时网页上答：不照常拟回复，提问还开着，卡不改", async () => {
    const app = await setup({ group: "draft" });
    const { rest } = await rested(app);
    setDisabledModules(["lark"]);
    sent.length = 0;
    await expect(answerAsk(app, rest.askId, { choice: 0, by: "owner" })).rejects.toThrow(/没有配置飞书机器人/);
    expect(await replyRest(app, "owner", "lark", "group")).toBeTruthy();
    expect((await getAsk(app, rest.askId)).status).toBe("pending");
    expect(await one(app.db, "select status from card_interactions where id = ?", rest.id)).toEqual({ status: "open" });
    expect(sent).toHaveLength(0);
    expect(await one(app.db, "select count(*) n from audit_events where action = 'mention-reply.rest-end'")).toEqual({ n: 0 });
  });
});
