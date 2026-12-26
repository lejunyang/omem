import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { answerAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, getThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { expireDuplicateDrafts } from "../../../src/adapters/channels/lark/cards/situation-drafts.ts";
import { getInteraction, interactionForMessage, recordInteraction, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { saveContext, type ListenKnobs } from "../../../src/loops/intake/listen.ts";
import { registerListenRoutes } from "../../../src/loops/intake/listen-http.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { itemMaterials } from "../../../src/context/items/work/materials.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import { ruleInputSchema } from "../../../src/loops/rules/types.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { requireInstance, startSituation } from "../../../src/loops/situations/instances.ts";
import { situationPrompt } from "../../../src/loops/situations/prompt.ts";
import { requireSituation, saveSituation, situationRuleId } from "../../../src/loops/situations/settings.ts";

const FIRST = "oc_testAlpha";
const NEXT = "oc_testBeta";
const OWNER_ID = "ou_owner";

async function setup(reply?: ListenKnobs["reply"]) {
  const app = await testApp();
  testLarkConfig(app).appId = "cli_omem";
  testLarkConfig(app).ownerOpenId = OWNER_ID;
  const context = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A 演练", recognize: "群里说演练开始", note: "进展发到这一次的群", spaceId: "personal", knobs: { batchMinutes: 0, ...(reply && { reply }) } });
  await saveRule(app, { ...ruleInputSchema.parse({ name: context.name, description: context.recognize, trigger: { event: "message" },
    conditions: { field: "message.text", op: "contains", value: "演练开始" }, actions: [{ type: "context", context: context.id }] }), id: situationRuleId(context.id) },
    "user", "owner", { origin: { kind: "situation", contextId: context.id, name: context.name } });
  const { instance, runId } = await startSituation(app, "owner", context.id, "核对项目 A 的本次演练");
  const ctx: ToolContext = { app, userId: "owner", actor: "agent", role: "assistant", runId, spaceId: "personal", spaces: null, tools: null, larkChats: [], larkDraft: true };
  const cli = vi.fn(async (args: string[]) => {
    if (args[1] === "chats" && args[2] === "get") {
      const chat = args[args.indexOf("--chat-id") + 1];
      return { code: 0, data: { name: "项目 A 演练群", chat_mode: chat === "oc_private" ? "p2p" : chat === NEXT ? "topic" : "group" } };
    }
    if (args[0] === "api" && args[1] === "GET" && args[2].endsWith("/members/is_in_chat") && args.includes("user")) {
      if (args[2].includes("oc_unreadable")) throw new Error("不能读取成员身份");
      return { code: 0, data: { is_in_chat: !args[2].includes("oc_outside") } };
    }
    if (args[1] === "chat.members" && args[2] === "create") return { code: 0, data: {} };
    throw new Error(`意外的调用：${args.join(" ")}`);
  });
  setLarkCliForTests(cli);
  let messageCount = 0;
  const send = vi.fn(async ({ data }: { data: { receive_id: string } }) => ({ code: 0, data: { message_id: `om_${++messageCount}`, chat_id: data.receive_id } }));
  setLarkClient({ im: { message: { create: send } } });
  return { app, context, instance, ctx, cli, send, read: () => requireInstance(app, "owner", instance.id),
    bind: (chat: string) => callTool(ctx, "update_situation", { chat }), post: (chat: string) => callTool(ctx, "lark_send", { chat_id: chat, text: "已核对本轮范围" }),
    approve: (id: string) => handleCardAction(app, { operator: { open_id: OWNER_ID }, context: { open_message_id: id }, action: { value: { action: "send" } } }),
  };
}

afterEach(() => { setLarkCliForTests(null); setLarkClient(null); });

describe("持续跟进这一次的群", () => {
  it("同一次跟进只保留一条当前回复，改稿更新卡面，旧版按钮和重复点击都不生效", async () => {
    const { app, ctx, send, bind, approve } = await setup("draft");
    await bind(FIRST);
    const patch = vi.fn(async (_req: { data: { content: string } }) => ({ code: 0 }));
    const reply = vi.fn(async (_req: { data: { content: string }; path: { message_id: string } }) => ({ code: 0, data: { message_id: "om_result" } }));
    setLarkClient({ im: { message: { create: send, patch, reply } } } as never);
    for (const id of ["om_question", "om_other"]) await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,content,create_ms) values(?,?,'小林','user','怎么处理？',?)", id, FIRST, Date.now());
    const write = (text: string, reply_to = "om_question", in_thread = true, explicit = false) => callTool(ctx, "lark_send",
      { ...(explicit && { chat_id: FIRST }), reply_to, in_thread, text });
    const click = (action: string) => handleCardAction(app, { operator: { open_id: OWNER_ID }, context: { open_message_id: "om_1" }, action: { value: { action } } });
    expect((await write("先检查订单")).isError).toBe(false);
    expect((await write("先检查订单", "om_question", true, true)).text).toContain("未重复");
    expect(patch).not.toHaveBeenCalled();
    expect((await write("已核对，请刷新订单")).text).toContain("更新");
    expect(send).toHaveBeenCalledOnce();
    expect(patch).toHaveBeenCalledOnce();
    const preview = patch.mock.calls[0][0].data.content;
    expect(preview).toContain("回复已更新");
    expect(preview).not.toContain("先检查订单");
    const version = (await interactionForMessage(app, "om_1"))!.payload.revision;
    expect(preview).toContain(`send:${version}`);
    expect((await approve("om_1")).toast.type).toBe("warning");
    expect((await click("drop")).toast.type).toBe("warning");
    expect(reply).not.toHaveBeenCalled();
    expect((await write("另一个问题", "om_other")).isError).toBe(false);
    expect((await write("主消息区", "om_question", false)).isError).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
    const result = await Promise.all([click(`send:${version}`), click(`send:${version}`)]);
    expect(result.filter(x => x.toast.type === "success")).toHaveLength(1);
    expect(reply).toHaveBeenCalledOnce();
    expect(reply.mock.calls[0][0]).toMatchObject({ path: { message_id: "om_question" }, data: { reply_in_thread: true, content: JSON.stringify({ text: "已核对，请刷新订单" }) } });
    expect(await all(app.db, "select message_id from card_interactions where purpose='draft' and status='open' order by message_id")).toEqual([{ message_id: "om_2" }, { message_id: "om_3" }]);
  });

  it("更新失败补发新卡，旧卡不能发，并发改稿完成前的点击不能批准新版", async () => {
    const { app, ctx, send, bind, post, approve } = await setup("draft");
    await bind(FIRST);
    await post(FIRST);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const patch = vi.fn(async () => { await pending; throw new Error("不能更新这张卡"); });
    setLarkClient({ im: { message: { create: send, patch } } } as never);
    const replacement = callTool(ctx, "lark_send", { chat_id: FIRST, text: "更新了结论" });
    await vi.waitFor(() => expect(patch).toHaveBeenCalledOnce());
    expect((await approve("om_1")).toast.type).toBe("warning");
    finish();
    expect((await replacement).text).toContain("旧草稿已失效");
    expect((await interactionForMessage(app, "om_1"))?.status).toBe("expired");
    expect((await approve("om_1")).toast.type).toBe("warning");
    expect((await approve("om_2")).toast.type).toBe("success");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("不能用无效按钮确认，发送失败可重试，不能把回复改发到群主消息区", async () => {
    const { app, ctx, bind, send, approve } = await setup("draft");
    await bind(FIRST);
    const reply = vi.fn().mockRejectedValueOnce(new Error("暂时无法连接"))
      .mockResolvedValueOnce({ code: 0, data: { message_id: "om_delivered" } });
    setLarkClient({ im: { message: { create: send, reply } } } as never);
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,content,create_ms) values('om_question',?,'小林','user','怎么处理？',?)", FIRST, Date.now());
    expect((await callTool(ctx, "lark_send", { reply_to: "om_question", text: "结果已出" })).isError).toBe(false);
    const invalid = await handleCardAction(app, { operator: { open_id: OWNER_ID }, context: { open_message_id: "om_1" }, action: { value: { action: "send:expired" } } });
    expect(invalid.toast.type).toBe("warning");
    expect(reply).not.toHaveBeenCalled();
    expect((await approve("om_1")).toast.type).toBe("error");
    expect((await interactionForMessage(app, "om_1"))?.status).toBe("open");
    expect((await approve("om_1")).toast.type).toBe("success");
    expect((await interactionForMessage(app, "om_1"))?.status).toBe("done");
    expect(reply).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("升级后同一收件人和目标的历史卡只留最新一张，独享范围不同和普通草稿分开", async () => {
    const { app, ctx, instance, send, bind } = await setup("draft");
    await bind(FIRST);
    const add = async (n: number, extra = {}, person = OWNER_ID) => {
      const id = await recordInteraction(app, { messageId: `om_prev${n}`, chatId: null, allowed: [person], runId: ctx.runId, conversationId: instance.conversationId,
        purpose: "draft", payload: { situationChat: FIRST, target: { chatId: FIRST }, content: { text: `第${n}版` }, ...extra } });
      await run(app.db, "update card_interactions set created_at=? where id=?", new Date(n * 1000).toISOString(), id);
      return id;
    };
    const first = await add(1), second = await add(2), third = await add(3, { delivery: { onlyTo: [{ id: "ou_a" }] } }), ordinary = await add(4, { situationChat: undefined }), member = await add(5, {}, "ou_b");
    await expireDuplicateDrafts(app);
    await expireDuplicateDrafts(app);
    expect(await seqMap([first, second, third, ordinary, member], async id => (await getInteraction(app, id))?.status)).toEqual(["expired", "open", "open", "open", "open"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("默认不发，不查群、不绑定，提示只私下通知", async () => {
    const { app, context, read, bind, cli } = await setup();
    expect(context.knobs.reply).toBe("none");
    expect(await bind(FIRST)).toMatchObject({ isError: true, text: expect.stringContaining("只能私下告诉本人") });
    expect(cli).not.toHaveBeenCalled();
    expect((await read()).chatId).toBeNull();
    const prompt = await situationPrompt(app, await read(), "新线索", false, true);
    expect(prompt).toContain("不允许在群里发。有要本人知道的用 notify 私下说");
    expect(prompt).not.toContain("用 lark_send");
  });

  it("拒绝单聊、话题 ID、未加入或无法确认的群，以及不是本回处理的运行", async () => {
    const { app, ctx, instance, read, bind } = await setup("auto");
    for (const [chat, reason] of [["oc_private", "是单聊"], ["om_topic", "不是群的 chat_id"], ["oc_outside", "无法确认本人在群"], ["oc_unreadable", "无法确认本人在群"]]) {
      expect(await bind(chat)).toMatchObject({ isError: true, text: expect.stringContaining(reason) });
    }
    const unrelated = await createRun(app, { userId: "owner", kind: "ask", title: "另一轮", lane: "other", input: { conversationId: instance.conversationId } });
    expect(await callTool({ ...ctx, runId: unrelated.id }, "update_situation", { chat: FIRST })).toMatchObject({ isError: true, text: expect.stringContaining("只能更新本次运行") });
    expect((await read()).chatId).toBeNull();
  });

  it.each(["draft", "auto"] as const)("%s：绑定后本轮立刻可用，换群只留新范围并记时间线", async reply => {
    const { app, ctx, instance, read, bind, post, approve, send } = await setup(reply);
    const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${FIRST}`, title: "项目 A 演练群", text: "演练消息" });
    const archive = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${NEXT}@2026-10`, title: "项目 A 演练群历史", text: "先前的消息" });
    const prompt = await situationPrompt(app, await read(), "新线索", false, true);
    expect(prompt).toContain("还没绑定这一次的群");
    expect(prompt).toContain("update_situation(chat=");
    expect(prompt).toContain("找不到或拿不准是哪个群就不绑");
    expect(await post(FIRST)).toMatchObject({ isError: true });
    expect(await bind(FIRST)).toMatchObject({ isError: false, text: expect.stringContaining("未发消息") });
    expect(send).not.toHaveBeenCalled();
    expect(await itemMaterials(app, instance.itemId)).toContainEqual(expect.objectContaining({ kind: "source", ref: source.id }));
    expect(await all(app.db, "select distinct run_id from situation_feedback where instance_id=?", instance.id)).toEqual([{ run_id: ctx.runId }]);
    expect((await read()).chatId).toBe(FIRST);
    expect((await getThread(app, instance.conversationId)).settings.lark).toEqual({ chats: [FIRST], draft: reply === "draft" });
    const boundPrompt = await situationPrompt(app, await read(), "新线索", false, true);
    expect(boundPrompt).toContain(`这一次的群是 ${FIRST}`);
    expect(boundPrompt).toContain("用 lark_send 发到这一次的群");
    expect(boundPrompt.includes("先变成给本人的确认卡片")).toBe(reply === "draft");
    expect(await post(FIRST)).toMatchObject({ isError: false });
    expect(send.mock.calls[0][0].data.receive_id).toBe(reply === "draft" ? OWNER_ID : FIRST);
    if (reply === "draft") expect(send.mock.calls[0][0].data).toMatchObject({ content: expect.stringContaining("来自持续跟进「项目 A 演练」") });
    expect(await bind(NEXT)).toMatchObject({ isError: false });
    expect(await itemMaterials(app, instance.itemId)).toContainEqual(expect.objectContaining({ kind: "source", ref: archive.id }));
    expect((await getThread(app, instance.conversationId)).settings.lark).toEqual({ chats: [NEXT], draft: reply === "draft" });
    expect(await post(FIRST)).toMatchObject({ isError: true });
    if (reply === "draft") expect(await approve("om_1")).toMatchObject({ toast: { type: "error", content: expect.stringContaining("群或回复档已改") } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await post(NEXT)).toMatchObject({ isError: false });
    if (reply === "draft") {
      expect(await approve("om_2")).toMatchObject({ toast: { type: "success" } });
      expect(send.mock.calls[2][0].data.receive_id).toBe(NEXT);
    }
    const history = await all<{ text: string; run_id: string }>(app.db, "select text,run_id from item_events where item_id=? and kind='situation-chat' order by id", instance.itemId);
    expect(history).toEqual([
      { text: expect.stringContaining(FIRST), run_id: ctx.runId },
      { text: expect.stringContaining(`${FIRST} 换成「项目 A 演练群」（${NEXT}）`), run_id: ctx.runId },
    ]);
    const beforeClose = send.mock.calls.length;
    expect(await situationPrompt(app, await read(), "已有材料", true, true)).toContain("结束本身不发群消息");
    expect(await callTool(ctx, "update_situation", { summary: "演练已结束" })).toMatchObject({ isError: false });
    expect(send).toHaveBeenCalledTimes(beforeClose);
    expect(await post(NEXT)).toMatchObject({ isError: true });
  });

  it("发送时报机器人不在群的处理方法，只允许邀请自己的机器人到本回群", async () => {
    const { app, ctx, bind, post, cli, send } = await setup("auto");
    expect(await bind(FIRST)).toMatchObject({ isError: false });
    send.mockResolvedValueOnce({ code: 230002, data: { message_id: "", chat_id: FIRST } });
    expect(await post(FIRST)).toMatchObject({ isError: true, text: expect.stringContaining('lark_invite（bots: ["self"]）') });
    send.mockResolvedValueOnce({ code: 230002, data: { message_id: "", chat_id: FIRST } });
    expect(await callTool({ ...ctx, tools: new Set(["lark_send"]) }, "lark_send", { chat_id: FIRST, text: "本回进展" })).toMatchObject({ isError: true, text: expect.stringContaining("本次运行没有 lark_invite") });
    const invite = (chat_id: string, people?: string[]) => callTool(ctx, "lark_invite", { invites: [{ chat_id, bots: ["self"], people }], reason: "向本回群发进展" });
    expect(await invite(NEXT)).toMatchObject({ isError: true });
    expect(await invite(FIRST, ["小王"])).toMatchObject({ isError: true });
    expect(await invite(FIRST)).toMatchObject({ isError: false });
    expect(cli.mock.calls.filter(([args]) => args[1] === "chat.members" && args[2] === "create")).toHaveLength(1);
    expect(await one(app.db, "select 1 from audit_events where action='lark.invite' and target=?", FIRST)).toBeTruthy();
  });

  it("本人明确要求才直接改回复档，否则只在卡片批准后改；关闭马上拦本轮", async () => {
    const { app, ctx, context, bind, post, send } = await setup("draft");
    expect(await bind(FIRST)).toMatchObject({ isError: false });
    const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
    const messageId = await addMessage(app, thread.id, "user", "请改这条持续跟进的回复档");
    const ownerRun = await createRun(app, { userId: "owner", kind: "ask", title: "设置持续跟进", lane: thread.id, input: { conversationId: thread.id, messageIds: [messageId] } });
    const owner = { ...ctx, runId: ownerRun.id };
    expect(await callTool(owner, "save_situation", { id: context.id, reply: "auto" })).toMatchObject({ isError: false, text: expect.stringContaining("先给你看 → 直接发") });
    expect((await requireSituation(app, "owner", context.id)).knobs.reply).toBe("draft");
    const ask = (await one<{ id: string; question: string }>(app.db, "select id,question from asks where run_id=? and status='pending'", ownerRun.id))!;
    expect(ask.question).toContain("在这一次的群里：先给你看 → 直接发");
    await answerAsk(app, ask.id, { choice: 0, by: "owner" });
    expect((await requireSituation(app, "owner", context.id)).knobs.reply).toBe("auto");
    expect(await post(FIRST)).toMatchObject({ isError: false });
    expect(send.mock.calls[0][0].data.receive_id).toBe(FIRST);
    expect(await callTool(owner, "save_situation", { id: context.id, reply: "none", owner_requested: true })).toMatchObject({ isError: false });
    expect((await requireSituation(app, "owner", context.id)).knobs.reply).toBe("none");
    expect(await post(FIRST)).toMatchObject({ isError: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await saveSituation(app, "owner", { id: context.id, note: "另写说明" })).toMatchObject({ context: { knobs: { reply: "none" } } });
  });

  it("save_situation 能改上限和窗口：卡片列出原值和新值，null 经卡片批准后恢复默认", async () => {
    const { app, ctx, context } = await setup();
    const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
    const messageId = await addMessage(app, thread.id, "user", "上线这条同时进行的上限调到 5");
    const ownerRun = await createRun(app, { userId: "owner", kind: "ask", title: "设置持续跟进", lane: thread.id, input: { conversationId: thread.id, messageIds: [messageId] } });
    const owner = { ...ctx, runId: ownerRun.id };
    expect(await callTool(owner, "save_situation", { id: context.id, max_active: 5, window_minutes: 1440, owner_requested: true }))
      .toMatchObject({ isError: false, text: expect.stringContaining("同时进行上限：3 回 → 5 回；每一回窗口：240 分钟 → 1440 分钟") });
    expect((await requireSituation(app, "owner", context.id)).knobs).toMatchObject({ maxActive: 5, windowMinutes: 1440, maxPerDay: 12 });
    expect(await callTool(owner, "save_situation", { id: context.id, max_active: 51, owner_requested: true })).toMatchObject({ isError: true });
    // Proposed without the owner asking: the card shows the change, and only its approval applies it.
    expect(await callTool(owner, "save_situation", { id: context.id, max_active: null })).toMatchObject({ isError: false });
    expect((await requireSituation(app, "owner", context.id)).knobs.maxActive).toBe(5);
    const ask = (await one<{ id: string; question: string }>(app.db, "select id,question from asks where run_id=? and status='pending'", ownerRun.id))!;
    expect(ask.question).toContain("同时进行上限：5 回 → 3 回");
    await answerAsk(app, ask.id, { choice: 0, by: "owner" });
    expect((await requireSituation(app, "owner", context.id)).knobs).toMatchObject({ maxActive: 3, windowMinutes: 1440 });
  });

  it("本人用 save_situation 的 space 把持续跟进的规则放进业务空间，写不了的空间被拒", async () => {
    const { app, ctx, context } = await setup();
    await createSpace(app, { id: "project-a", name: "退款改造" });
    const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
    const messageId = await addMessage(app, thread.id, "user", "把这条持续跟进放到退款改造空间");
    const ownerRun = await createRun(app, { userId: "owner", kind: "ask", title: "设置持续跟进", lane: thread.id, input: { conversationId: thread.id, messageIds: [messageId] } });
    const owner = { ...ctx, runId: ownerRun.id };
    expect(await callTool({ ...owner, spaces: ["personal"], writable: ["personal"] }, "save_situation", { id: context.id, space: "project-a", owner_requested: true })).toMatchObject({ isError: true });
    expect((await requireSituation(app, "owner", context.id)).spaceId).toBe("personal");
    expect(await callTool(owner, "save_situation", { id: context.id, space: "project-a", owner_requested: true })).toMatchObject({ isError: false });
    expect((await requireSituation(app, "owner", context.id)).spaceId).toBe("project-a");
  });

  it("网页设置经关注接口保存并读回回复档，不把群写成固定关注", async () => {
    const { app, context } = await setup();
    const server = Fastify();
    registerListenRoutes(server, app, () => "owner");
    try {
      for (const reply of ["draft", "auto", "none"]) {
        const changed = await server.inject({ method: "PUT", url: `/api/listen/${context.id}`, payload: { knobs: { reply }, chats: [FIRST] } });
        expect(changed.statusCode).toBe(200);
        const detail = await server.inject({ method: "GET", url: `/api/listen/${context.id}` });
        expect(detail.json()).toMatchObject({ context: { chats: [], knobs: { reply } } });
      }
    } finally { await server.close(); }
  });
});
