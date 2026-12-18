import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import * as larkBot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { startLark } from "../../../../../src/adapters/channels/lark/module/bind.ts";
import { migrateLegacyCards } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import "../../../../../src/adapters/channels/lark/hooks/mentions.ts";
import { forgetChatBots } from "../../../../../src/adapters/channels/lark/identity/forward-group.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { persistChatMessages, type LarkMessage } from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import "../../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import * as larkReply from "../../../../../src/adapters/channels/lark/messages/mention-reply.ts";
import { getInteraction, recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { workOverview } from "../../../../../src/context/items/work/work-http.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { addressedAsk, answerAsk, createAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import type { MentionInfo } from "../../../../../src/loops/mentions/channel.ts";
import { draftAsk, draftMentionReply, restAsk, settleAnsweredDrafts } from "../../../../../src/loops/mentions/mention-reply.ts";
import * as ladder from "../../../../../src/loops/mentions/reply-ladder.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

/** The cards the code before the move made (test/…/cards/fixtures): a rebound card answers with the same. */
const before = JSON.parse(readFileSync(new URL("../cards/fixtures/mention-reply-cards.json", import.meta.url), "utf8")) as Record<string, { card: Record<string, unknown> }>;
const face = (card: unknown) => JSON.parse(JSON.stringify(card).replace(/#\/runs\/[a-z0-9_]+/gi, "#/runs/RUN"));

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
  setLarkCliForTests(async (args) => (args.includes("+chat-members-list") ? { data: { bots: [{ app_id: "cli_demo", name: "omem" }] } } : { data: {} }));
});
afterAll(() => {
  setLarkClient(null);
  setLarkCliForTests(null);
});
const apps: ReturnType<typeof testApp>[] = [];
beforeEach(() => {
  sent.length = 0;
  failReply = 0;
  slowReply = 0;
  forgetChatBots("oc_team");
  vi.useFakeTimers({ now: new Date("2026-12-10T06:30:00Z"), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

const group: MentionInfo = { channel: "lark", from: "r_t", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: ["om_q"], lastMessageId: "om_q", senderId: "ou_wang", senderName: "小王", refs: [], reply: "draft", urgency: "normal", what: "问上线时间" };
const head = { title: "小王问上线时间：周四可以", markdown: "查了排期，周四下午能上。" };

function setup() {
  const app = testApp();
  apps.push(app);
  Object.assign(app.config, { webUrl: "https://omem.example.com", timezone: "Asia/Shanghai" });
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_demo", ownerOpenId: "ou_owner" });
  Object.assign(app.config.mentions.reply.lark, { group: "draft", p2p: "draft" });
  linkIdentity(app, "owner", "lark", "ou_owner", { kind: "alias" });
  createUser(app, { id: "xiaolin", name: "小林" });
  linkIdentity(app, "xiaolin", "lark", "ou_member", { kind: "alias" });
  return app;
}
type App = ReturnType<typeof setup>;
const handling = (app: App, m: MentionInfo = group) =>
  createRun(app, { userId: "owner", kind: "agent", title: "处理", notBefore: new Date(Date.now() + 3600_000).toISOString(), input: { spec: "assistant", task: "", mention: m } }).id;
let cardNo = 0;
/** A draft card as the code before drafts were questions posted it (messages/mention-reply.ts at the move). */
function oldCard(app: App, o: { runId?: string; allowed?: readonly string[]; payload?: Record<string, unknown> } = {}) {
  const runId = o.runId ?? handling(app);
  const messageId = `om_old_${++cardNo}`;
  const id = recordInteraction(app, { messageId, chatId: "oc_owner", conversationId: null, runId, purpose: "mention-reply", allowed: [...(o.allowed ?? ["ou_owner"])], payload: o.payload ?? { runId, text: "周四可以上线。", head }, bot: "main" });
  return { id, messageId, runId };
}
const legacyAsks = (app: App, card: string) => all<{ id: string; status: string }>(app.db, "select id, status from asks where json_extract(context, '$.legacyCard') = ? order by created_at, id", card);
const click = (app: App, messageId: string, openId: string, action: Record<string, unknown>) =>
  handleCardAction(app, { operator: { open_id: openId }, context: { open_message_id: messageId }, action }) as Promise<{ toast: { type: string; content: string }; card?: { data: Record<string, unknown> } }>;
const dropWrong = { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "wrong", why: "排期改到下周了" } };
const send = (reply = "周四可以上线。") => ({ tag: "button", name: "submit", form_value: { reply, reason: "", why: "" } });
const replies = () => sent.filter((s) => s.to.startsWith("reply:"));
const drops = (app: App) => one<{ n: number }>(app.db, "select count(*) n from audit_events where action = 'lark.mention-reply.drop'")!.n;

describe("有人找你的旧草稿卡换绑成提问", () => {
  it("换绑只做一次：同一条消息、同一行，原有的键都在，只有一条提问，不发飞书请求", () => {
    const app = setup();
    const card = oldCard(app);
    expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 0 });
    expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 0, failed: 0 });
    const asks = legacyAsks(app, card.id);
    expect(asks).toHaveLength(1);
    const inter = getInteraction(app, card.id)!;
    expect(inter).toMatchObject({ id: card.id, messageId: card.messageId, purpose: "ask", status: "open", allowed: ["ou_owner"] });
    expect(inter.payload).toEqual({ runId: card.runId, text: "周四可以上线。", head, askId: asks[0].id, legacyPurpose: "mention-reply" });
    expect(getAsk(app, asks[0].id)).toMatchObject({ status: "pending", handler: "mention-reply", userId: "owner", runId: card.runId });
    expect(sent).toEqual([]);
  });

  it("旧按钮照常生效：不发（表单和更早的 drop:<原因> 按钮）、发送，回的卡和今天一样，处理只跑一次", async () => {
    const app = setup();
    const a = oldCard(app);
    const b = oldCard(app, { payload: undefined });
    const c = oldCard(app);
    migrateLegacyCards(app);
    const done = await click(app, a.messageId, "ou_owner", dropWrong);
    expect(done.toast).toEqual({ type: "success", content: "不回复" });
    expect(face(done.card!.data)).toEqual(face(before["drop-wrong-head"].card));
    const verbose = await click(app, b.messageId, "ou_owner", { tag: "button", value: { action: "drop:verbose" } });
    expect(JSON.stringify(verbose.card)).toContain("决定不发（太啰嗦）");
    expect(drops(app)).toBe(2);
    const sentOk = await click(app, c.messageId, "ou_owner", send("周四下午可以上线。"));
    expect(sentOk.toast.content).toBe("已回复");
    expect(replies().map((s) => s.to)).toEqual([`reply:${group.lastMessageId}`]);
    expect(one(app.db, "select actor from audit_events where action = 'lark.mention-reply'")).toEqual({ actor: "owner" });
    expect((await click(app, c.messageId, "ou_owner", send())).toast.content).toBe("已经处理过了");
    expect(replies()).toHaveLength(1);
  });

  it("权限一样：别人点被拒、网页上别人答不了；本人网页先答再点旧按钮是“已经处理过了”，只发一次", async () => {
    const app = setup();
    const card = oldCard(app);
    migrateLegacyCards(app);
    const askId = legacyAsks(app, card.id)[0].id;
    const denied = await click(app, card.messageId, "ou_member", send());
    expect(denied.toast.content).toMatch(/^只有 .+ 可以处理/);
    expect(() => addressedAsk(app, askId, "xiaolin")).toThrow(/没有这个提问/);
    await answerAsk(app, askId, { value: { send: "发送" }, by: "owner" });
    expect(replies()).toHaveLength(1);
    expect((await click(app, card.messageId, "ou_owner", send())).toast.content).toBe("已经处理过了");
    expect(replies()).toHaveLength(1);
  });

  it("失败能再试：第一次没发出，卡还能点，第二次发出", async () => {
    const app = setup();
    const card = oldCard(app);
    migrateLegacyCards(app);
    failReply = 1;
    const failed = await click(app, card.messageId, "ou_owner", send());
    expect(failed.toast.content).toMatch(/^没有发出去：/);
    expect(getInteraction(app, card.id)?.status).toBe("open");
    expect((await click(app, card.messageId, "ou_owner", send())).toast.content).toBe("已回复");
    expect(replies()).toHaveLength(1);
  });

  it("发送比卡片回调等得久：旧按钮先回“正在处理”，发完后卡片改成结果，没有表单，回复和审计各一次", async () => {
    const app = setup();
    const card = oldCard(app);
    migrateLegacyCards(app);
    slowReply = 1200;
    const quick = await click(app, card.messageId, "ou_owner", send("周四下午可以上线。"));
    expect(quick.toast.content).toBe("收到，正在处理，完成后卡片会更新");
    await vi.waitFor(() => expect(sent.some((s) => s.to === `patch:${card.messageId}`)).toBe(true), { timeout: 5000 });
    const patches = sent.filter((s) => s.to === `patch:${card.messageId}`);
    expect(patches).toHaveLength(1);
    expect(patches[0].content).toContain("已回复");
    expect(patches[0].content).toContain("周四下午可以上线。");
    expect(patches[0].content).not.toContain('"tag":"form"');
    expect(replies()).toHaveLength(1);
    expect(one(app.db, "select count(*) n from audit_events where action = 'lark.mention-reply'")).toEqual({ n: 1 });
    expect(getAsk(app, legacyAsks(app, card.id)[0].id).status).toBe("answered");
  });

  it.each([
    ["缺键的 payload", { payload: { text: "周四可以上线。" } }],
    ["allowed 里有换不出用户的 open_id", { allowed: ["ou_owner", "ou_stranger"] }],
    ["allowed 为空（谁都能点）", { allowed: [] }],
  ] as const)("还原不了的留在旧分支（%s）：记录原样，点击照今天的分支处理一次", async (_name, o) => {
    const app = setup();
    const runId = handling(app);
    const card = oldCard(app, { runId, ...o });
    const row = getInteraction(app, card.id);
    expect(migrateLegacyCards(app).moved).toBe(0);
    expect(migrateLegacyCards(app).moved).toBe(0);
    expect(getInteraction(app, card.id)).toEqual(row);
    expect(one(app.db, "select count(*) n from asks")).toEqual({ n: 0 });
    const r = await click(app, card.messageId, "ou_owner", dropWrong);
    if ("payload" in o) {
      // Today's branch cannot find the handling either: the card stays usable, as before.
      expect(r.toast.content).toMatch(/^没有发出去：/);
      expect(getInteraction(app, card.id)?.status).toBe("open");
    } else {
      expect(r.toast.content).toBe("不回复");
      expect(face(r.card!.data)).toEqual(face(before["drop-wrong-head"].card));
      expect(drops(app)).toBe(1);
      expect(getInteraction(app, card.id)?.status).toBe("done");
    }
  });

  it("换绑失败下次再试：第一次启动这一行原样、同批另一行照换；第二次换好", () => {
    const app = setup();
    const bad = oldCard(app);
    const good = oldCard(app);
    const real = larkReply.legacyDraftAsk;
    let calls = 0;
    vi.spyOn(larkReply, "legacyDraftAsk").mockImplementation((a, row) => {
      if (row.id === bad.id && calls++ === 0) throw new Error("读不到运行");
      return real(a, row);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 1 });
    warn.mockRestore();
    expect(getInteraction(app, bad.id)?.purpose).toBe("mention-reply");
    expect(getInteraction(app, good.id)?.purpose).toBe("ask");
    expect(migrateLegacyCards(app)).toEqual({ moved: 1, kept: 0, failed: 0 });
    expect(one(app.db, "select count(*) n from asks")).toEqual({ n: 2 });
  });

  it("别的设备换绑过：复用拉回来的提问，不再建；点旧按钮由它回答", async () => {
    const app = setup();
    const card = oldCard(app);
    const pulled = createAsk(app, { ...draftAsk(group, { runId: card.runId, text: "周四可以上线。", head }, "owner"), context: { ...draftAsk(group, { runId: card.runId, text: "周四可以上线。", head }, "owner").context, legacyCard: card.id } });
    migrateLegacyCards(app);
    migrateLegacyCards(app);
    expect(legacyAsks(app, card.id).map((a) => a.id)).toEqual([pulled.id]);
    expect(getInteraction(app, card.id)?.payload).toMatchObject({ askId: pulled.id, legacyPurpose: "mention-reply" });
    await click(app, card.messageId, "ou_owner", dropWrong);
    expect(getAsk(app, pulled.id).status).toBe("answered");
    expect(drops(app)).toBe(1);
  });

  it("复用的提问回答名单对不上：不换绑，点击进旧分支", async () => {
    const app = setup();
    const card = oldCard(app);
    const pulled = draftAsk(group, { runId: card.runId, text: "周四可以上线。", head }, "xiaolin");
    createAsk(app, { ...pulled, context: { ...pulled.context, legacyCard: card.id } });
    expect(migrateLegacyCards(app).kept).toBe(1);
    expect(migrateLegacyCards(app).kept).toBe(1);
    expect(getInteraction(app, card.id)?.purpose).toBe("mention-reply");
    const r = await click(app, card.messageId, "ou_owner", dropWrong);
    expect(r.toast.content).toBe("不回复");
    expect(drops(app)).toBe(1);
  });

  it("两台设备都换绑过：留更早的一条，另一条失效，卡指向更早的；处理只跑一次", async () => {
    const app = setup();
    const card = oldCard(app);
    migrateLegacyCards(app);
    const mine = legacyAsks(app, card.id)[0].id;
    const other = draftAsk(group, { runId: card.runId, text: "周四可以上线。", head }, "owner");
    const earlier = createAsk(app, { ...other, context: { ...other.context, legacyCard: card.id } });
    run(app.db, "update asks set created_at = '2000-01-01T00:00:00.000Z' where id = ?", earlier.id);
    migrateLegacyCards(app);
    expect(getAsk(app, mine).status).toBe("cancelled");
    expect(getInteraction(app, card.id)?.payload).toMatchObject({ askId: earlier.id });
    await click(app, card.messageId, "ou_owner", dropWrong);
    expect(getAsk(app, earlier.id).status).toBe("answered");
    expect(drops(app)).toBe(1);
  });

  it("按 purpose 查卡的地方不丢卡：等发送的草稿数换绑前后一样", async () => {
    const app = setup();
    oldCard(app);
    const drafts = async () => (await workOverview(app, "owner")).waiting.drafts;
    const was = await drafts();
    migrateLegacyCards(app);
    expect(await drafts()).toEqual(was);
  });
});

describe("本人自己回了：旧卡、换绑过的旧卡和新提问都关掉", () => {
  it("三张卡都变灰、两条提问失效，之后点卡是“已经处理过了”", async () => {
    const app = setup();
    const at = Date.now() - 10 * 60_000;
    const asked: LarkMessage = { message_id: "om_q", chat_id: "oc_team", msg_type: "text", content: JSON.stringify({ text: "@本人 周四能上线吗？" }), create_time: String(at), sender: { id: "ou_wang", name: "小王", sender_type: "user" }, mentions: [{ id: "ou_owner" }] } as never;
    persistChatMessages(app, { chatId: "oc_team", spaceId: "personal", name: "项目 A 讨论群", messages: [asked], owner: "ou_owner" });
    const kept = oldCard(app, { allowed: [] });
    const rebound = oldCard(app);
    migrateLegacyCards(app);
    const id = handling(app);
    const fresh = await draftMentionReply(app, id, group, "周四可以上线。");
    const freshAsk = one<{ a: string }>(app.db, "select json_extract(payload, '$.askId') a from card_interactions where id = ?", fresh.id)!.a;
    const reboundAsk = legacyAsks(app, rebound.id)[0].id;
    expect(getInteraction(app, kept.id)?.purpose).toBe("mention-reply");
    sent.length = 0;
    const mine: LarkMessage = { message_id: "om_mine", chat_id: "oc_team", msg_type: "text", content: JSON.stringify({ text: "周四吧" }), create_time: String(at + 60_000), sender: { id: "ou_owner", name: "本人", sender_type: "user" }, mentions: [] } as never;
    persistChatMessages(app, { chatId: "oc_team", spaceId: "personal", name: "项目 A 讨论群", messages: [mine], owner: "ou_owner" });
    expect(await settleAnsweredDrafts(app, "oc_team")).toBe(3);
    for (const c of [kept.id, rebound.id, fresh.id]) expect(getInteraction(app, c)?.status).toBe("done");
    for (const a of [reboundAsk, freshAsk]) expect(getAsk(app, a)).toMatchObject({ status: "cancelled", lapsedAs: "你已经自己回了" });
    for (const m of [kept.messageId, rebound.messageId, fresh.messageId]) {
      const patched = sent.filter((s) => s.to === `patch:${m}`).at(-1);
      expect(patched?.content).toContain("你已经自己回了");
      expect(patched?.content).toContain("周四吧");
    }
    // Drawn again (the question's card after it lapsed): the same grey card.
    const { askCard } = await import("../../../../../src/adapters/channels/lark/cards/lark-asks.ts");
    expect(JSON.stringify(askCard(app, getAsk(app, freshAsk)))).toContain("你已经自己回了");
    // Nothing else to settle; a click afterwards finds the card done.
    expect(await settleAnsweredDrafts(app, "oc_team")).toBe(0);
    expect((await click(app, fresh.messageId, "ou_owner", send())).toast.content).toBe("已经处理过了");
    expect(replies()).toHaveLength(0);
  });
});

describe("有人找你的旧“还是继续拟”卡换绑成提问（经飞书模块的启动）", () => {
  /** The Feishu module started (its bot connection faked) and stopped: old cards are rebound on the way. */
  async function boot(app: App) {
    vi.spyOn(larkBot, "startLarkBot").mockResolvedValue({ stop() {} } as never);
    const stop = await startLark({ app, background: true });
    stop();
  }
  const ended = { title: "没有回复", color: "grey", blocks: [{ markdown: "x" }] };
  /** A 还是继续拟 card as the code before it was a question posted it, on the card of the draft that began the rest. */
  function oldRest(app: App, o: { allowed?: readonly string[]; payload?: Record<string, unknown> } = {}) {
    const runId = handling(app);
    const messageId = `om_rest_${++cardNo}`;
    const id = recordInteraction(app, { messageId, chatId: null, conversationId: null, runId, purpose: "mention-reply-rest", allowed: [...(o.allowed ?? ["ou_owner"])], payload: o.payload ?? { runId, channel: "lark", kind: "group", card: ended }, bot: "main" });
    return { id, messageId, runId };
  }
  const keep = { tag: "button", value: { action: "keep-drafting" } };
  /** Drafts for group chats rest (reply-ladder.ts), so 还是继续拟 has one to end. */
  const resting = (app: App) => run(app.db, "insert into kv(key,value) values('reply_rest:lark:group', ?)", JSON.stringify({ since: new Date().toISOString(), until: new Date(Date.now() + 7 * 86400_000).toISOString(), why: "最近 5 条没用上" }));
  const restEnds = (app: App) => one<{ n: number }>(app.db, "select count(*) n from audit_events where action = 'mention-reply.rest-end'")!.n;

  it("换绑只做一次：启动、停、再启动，同一条消息、同一行，只有一条提问，不发飞书请求", async () => {
    const app = setup();
    const card = oldRest(app);
    await boot(app);
    await boot(app);
    const asks = legacyAsks(app, card.id);
    expect(asks).toHaveLength(1);
    expect(getInteraction(app, card.id)).toMatchObject({ id: card.id, messageId: card.messageId, purpose: "ask", status: "open", allowed: ["ou_owner"] });
    expect(getInteraction(app, card.id)!.payload).toEqual({ runId: card.runId, channel: "lark", kind: "group", card: ended, askId: asks[0].id, legacyPurpose: "mention-reply-rest" });
    expect(getAsk(app, asks[0].id)).toMatchObject({ status: "pending", handler: "mention-reply-rest", userId: "owner", runId: card.runId });
    expect(sent).toEqual([]);
  });

  it("旧按钮照常生效：回的卡和今天一样，处理只跑一次", async () => {
    const app = setup();
    const card = oldRest(app);
    await boot(app);
    const done = await click(app, card.messageId, "ou_owner", keep);
    expect(done.toast).toEqual({ type: "success", content: "照常拟回复" });
    expect(done.card!.data).toEqual(before["keep-drafting"].card);
    expect(getAsk(app, legacyAsks(app, card.id)[0].id)).toMatchObject({ status: "answered", result: "照常拟回复" });
    expect((await click(app, card.messageId, "ou_owner", keep)).toast.content).toBe("已经处理过了");
  });

  it("权限一样：别人点被拒、网页上别人答不了；本人网页先答再点旧按钮是“已经处理过了”，只跑一次", async () => {
    const app = setup();
    resting(app);
    const card = oldRest(app);
    await boot(app);
    const askId = legacyAsks(app, card.id)[0].id;
    expect((await click(app, card.messageId, "ou_member", keep)).toast.content).toMatch(/^只有 .+ 可以处理/);
    expect(() => addressedAsk(app, askId, "xiaolin")).toThrow(/没有这个提问/);
    await answerAsk(app, askId, { choice: 0, by: "owner" });
    expect(restEnds(app)).toBe(1);
    expect((await click(app, card.messageId, "ou_owner", keep)).toast.content).toBe("已经处理过了");
    expect(restEnds(app)).toBe(1);
  });

  it("失败能再试：第一次没做成，卡还能点，第二次照常拟回复", async () => {
    const app = setup();
    resting(app);
    const card = oldRest(app);
    await boot(app);
    vi.spyOn(ladder, "endReplyRest").mockImplementationOnce(() => { throw new Error("库忙"); });
    const failed = await click(app, card.messageId, "ou_owner", keep);
    expect(failed.toast.type).toBe("error");
    expect(getInteraction(app, card.id)?.status).toBe("open");
    expect(getAsk(app, legacyAsks(app, card.id)[0].id).status).toBe("pending");
    const ok = await click(app, card.messageId, "ou_owner", keep);
    expect(ok.toast.content).toBe("照常拟回复");
    expect(JSON.stringify(ok.card)).toContain("已改回：群里找你的消息照常拟回复");
    expect(restEnds(app)).toBe(1);
  });

  it.each([
    ["缺键的 payload", { payload: { kind: "group", card: ended } }],
    ["allowed 里有换不出用户的 open_id", { allowed: ["ou_owner", "ou_stranger"] }],
    ["allowed 为空（谁都能点）", { allowed: [] }],
  ] as const)("还原不了的留在旧分支（%s）：记录原样，点击照今天的分支处理一次", async (_name, o) => {
    const app = setup();
    resting(app);
    const card = oldRest(app, o);
    const row = getInteraction(app, card.id);
    await boot(app);
    await boot(app);
    expect(getInteraction(app, card.id)).toEqual(row);
    expect(one(app.db, "select count(*) n from asks")).toEqual({ n: 0 });
    const r = await click(app, card.messageId, "ou_owner", keep);
    expect(r.toast.content).toBe("照常拟回复");
    expect(JSON.stringify(r.card)).toContain("已改回：群里找你的消息照常拟回复");
    expect(getInteraction(app, card.id)?.status).toBe("done");
    expect(restEnds(app)).toBe(1);
  });

  it("换绑失败下次再试：第一次启动这一行原样、同批另一行照换；第二次换好", async () => {
    const app = setup();
    const bad = oldRest(app);
    const good = oldRest(app);
    const real = larkReply.legacyRestAsk;
    let calls = 0;
    vi.spyOn(larkReply, "legacyRestAsk").mockImplementation((a, row) => {
      if (row.id === bad.id && calls++ === 0) throw new Error("读不到运行");
      return real(a, row);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await boot(app);
    warn.mockRestore();
    expect(getInteraction(app, bad.id)?.purpose).toBe("mention-reply-rest");
    expect(getInteraction(app, good.id)?.purpose).toBe("ask");
    await boot(app);
    expect(getInteraction(app, bad.id)?.purpose).toBe("ask");
    expect(one(app.db, "select count(*) n from asks")).toEqual({ n: 2 });
  });

  it("别的设备换绑过：复用拉回来的提问，不再建；点旧按钮由它回答", async () => {
    const app = setup();
    const card = oldRest(app);
    const plan = restAsk({ runId: card.runId, channel: "lark", kind: "group", card: ended }, "owner");
    const pulled = createAsk(app, { ...plan, context: { ...plan.context, legacyCard: card.id } });
    await boot(app);
    await boot(app);
    expect(legacyAsks(app, card.id).map((a) => a.id)).toEqual([pulled.id]);
    expect(getInteraction(app, card.id)?.payload).toMatchObject({ askId: pulled.id, legacyPurpose: "mention-reply-rest" });
    expect((await click(app, card.messageId, "ou_owner", keep)).toast.content).toBe("照常拟回复");
    expect(getAsk(app, pulled.id).status).toBe("answered");
  });

  it("复用的提问回答名单对不上：不换绑，点击进旧分支", async () => {
    const app = setup();
    resting(app);
    const card = oldRest(app);
    const plan = restAsk({ runId: card.runId, channel: "lark", kind: "group", card: ended }, "xiaolin");
    createAsk(app, { ...plan, context: { ...plan.context, legacyCard: card.id } });
    await boot(app);
    await boot(app);
    expect(getInteraction(app, card.id)?.purpose).toBe("mention-reply-rest");
    expect((await click(app, card.messageId, "ou_owner", keep)).toast.content).toBe("照常拟回复");
    expect(restEnds(app)).toBe(1);
  });

  it("两台设备都换绑过：留更早的一条，另一条失效，卡指向更早的；处理只跑一次", async () => {
    const app = setup();
    resting(app);
    const card = oldRest(app);
    await boot(app);
    const mine = legacyAsks(app, card.id)[0].id;
    const plan = restAsk({ runId: card.runId, channel: "lark", kind: "group", card: ended }, "owner");
    const earlier = createAsk(app, { ...plan, context: { ...plan.context, legacyCard: card.id } });
    run(app.db, "update asks set created_at = '2000-01-01T00:00:00.000Z' where id = ?", earlier.id);
    await boot(app);
    expect(getAsk(app, mine).status).toBe("cancelled");
    expect(getInteraction(app, card.id)?.payload).toMatchObject({ askId: earlier.id });
    await click(app, card.messageId, "ou_owner", keep);
    expect(getAsk(app, earlier.id).status).toBe("answered");
    expect(restEnds(app)).toBe(1);
  });
});
