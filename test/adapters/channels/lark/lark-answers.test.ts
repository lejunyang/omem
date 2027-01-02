import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { __testHandlers, createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { createThread, setChatSettings, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { setOwnerInChatForTests } from "../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { newId } from "../../../../src/core/util.ts";
import { one, run } from "../../../../src/core/db.ts";
import { setupLarkBot } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setCotSdk } from "../../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { sendLark, setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome, testLarkConfig } from "../../../helpers.ts";

const fake = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

type Reply = { to: string; inThread: boolean; content: string };
/** The bot's SDK client: records replies; any other call answers with an empty success. */
function fakeClient(replies: Reply[], deleted: string[] = []) {
  const overrides: Record<string, (...a: any[]) => Promise<unknown>> = {
    request: async (o: { url: string }) => {
      if (o.url.includes("/bot/v3/info")) return { bot: { open_id: "ou_bot", app_name: "助手" } };
      if (o.url.endsWith("/messages/om_quoted")) return { code: 0, data: { items: [
        { msg_type: "text", body: { content: JSON.stringify({ text: "/new 项目 A 的排期" }) } },
      ] } };
      return { code: 0, data: {} };
    },
    "im.message.reply": async ({ path, data }: any) => {
      replies.push({ to: path.message_id, inThread: !!data.reply_in_thread, content: data.content });
      return { code: 0, data: { message_id: `om_reply_${replies.length}` } };
    },
    "im.message.delete": async ({path}: any) => { deleted.push(path.message_id); return { code: 0 }; },
    "im.messageReaction.create": async () => ({ code: 0, data: { reaction_id: "r1" } }),
    // A PNG header: enough for the importer to take it as an image.
    "im.messageResource.get": async () => ({ writeFile: async (file: string) => writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) }),
    "im.message.create": async ({ data }: any) => {
      replies.push({ to: data.receive_id, inThread: false, content: data.content });
      return { code: 0, data: { message_id: `om_new_${replies.length}` } };
    },
  };
  const make = (path: string): any =>
    new Proxy(function () {}, {
      get: (_t, k) => (typeof k !== "string" || k === "then" ? undefined : make(path ? `${path}.${k}` : k)),
      apply: (_t, _this, args) => (overrides[path] ?? (async () => ({ code: 0, data: {} })))(...args),
    });
  return make("");
}

const event = (o: { id: string; chat: string; type?: "group" | "p2p"; text: string; sender: string; topic?: string; atBot?: boolean }) => ({
  sender: { sender_type: "user", sender_id: { open_id: o.sender } },
  message: {
    message_id: o.id, chat_id: o.chat, chat_type: o.type ?? "group", message_type: "text", create_time: String(Date.now()),
    content: JSON.stringify({ text: o.atBot === false ? o.text : `@_user_1 ${o.text}` }),
    ...(o.topic ? { thread_id: o.topic } : {}),
    mentions: o.atBot === false ? [] : [{ key: "@_user_1", name: "助手", id: { open_id: "ou_bot" } }],
  },
});

describe("answers in groups and where thinking bubbles go", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-answers-"));
  const promptLog = join(home, "prompts.jsonl");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      lark: { ownerOpenId: "ou_owner", appId: "cli_bot", guests: { enabled: true, ownerPresent: "guest" } },
      agents: { default: "fake", roles: { gatekeeper: "gate-yes" }, profiles: [fake("fake", { FAKE_MODE: "thread", FAKE_PROMPT_LOG: promptLog }), fake("gate-yes", { FAKE_SAY: '{"verdict":"answer","reason":"项目相关的提问"}' }), fake("quiet", { FAKE_SAY: "看过了，不是新问题。", FAKE_QUIET: "同一个告警已经在处理" })] },
      sessions: { mergeMs: 0, contentWaitMs: 0 },
    }),
  );
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  vi.spyOn(console, "info").mockImplementation(() => {});
  const replies: Reply[] = [];
  // The bubble API: records what each bubble was created with; message lookups say which ids sit in a topic.
  const cots: { origin?: string; inThread: boolean }[] = [];
  const recalled: string[] = [];
  const inTopic = new Set(["om_became_root"]);
  setCotSdk({
    request: async (r: { method: string; url: string; data?: any }) => {
      if (r.method === "GET") {
        const id = decodeURIComponent(r.url.split("/").pop()!);
        return { code: 0, data: { items: [{ message_id: id, ...(inTopic.has(id) ? { thread_id: "omt_progress" } : {}) }] } };
      }
      if (r.method === "DELETE") recalled.push(decodeURIComponent(r.url.split("/").pop()!));
      if (r.method === "POST" && r.url.endsWith("/message_cot")) {
        cots.push({ origin: r.data.origin_message_id, inThread: r.data.reply_in_thread });
        return { code: 0, data: { cot_id: `cot_${cots.length}`, message_id: `om_cot_${cots.length}` } };
      }
      return { code: 0, data: {} };
    },
  });
  const deleted: string[] = [];
  const bot = await setupLarkBot(app, "main", fakeClient(replies, deleted));
  afterAll(async () => {
    vi.restoreAllMocks();
    setCotSdk(null);
    setLarkBotClient("main", null);
    await releaseAll();
    await server.close();
  });
  const send = async (e: ReturnType<typeof event>) => {
    await bot.message(e);
    await bot.settled();
  };
  const answerTo = (id: string) => replies.find((r) => r.to === id);

  it("withdrawal stops only the request started by this message, including its children and posts", async () => {
    const chat = "oc_withdraw", id = "om_request", sender = "ou_owner";
    const recall = (message_id: string, chat_id = chat) => bot.recalled({ chat_id, message_id });
    const ask = __testHandlers.get("ask")!;
    let started: (() => void) | undefined;
    const ready = new Promise<void>(ok => { started = ok; });
    let runId = "";
    __testHandlers.set("ask", async ctx => {
      if (!ctx.run.title.includes("撤回这项任务")) return ask(ctx);
      runId = ctx.run.id;
      started!();
      if (!ctx.signal.aborted) await new Promise<void>(ok => ctx.signal.addEventListener("abort", () => ok(), { once: true }));
      return { answer: "不应补发到群里" };
    });
    try {
      await bot.message(event({ id, chat, sender, topic: "omt_shared", text: "撤回这项任务" }));
      const settled = bot.settled();
      await ready;
      const later = new Date(Date.now()+600_000).toISOString();
      const child = await createRun(app, { kind: "agent", userId: "owner", title: "有关的任务", parentId: runId, notBefore: later });
      const other = await createRun(app, { kind: "ask", userId: "owner", title: "同话题的另一轮", lane: (await getRun(app, runId)).lane, notBefore: later });
      const askCard = await createAsk(app, { runId, userId: "owner", question: "等确认", context: { noCard:true } });
      const post = await sendLark({chatId: chat, runId}, {text:"正在处理"});
      const sibling = await sendLark({chatId: chat, runId:other.id}, {text:"另一轮还在处理"});
      await bot.recalled({ chat_id: chat, message_id: id, app_id:"cli_other" });
      await bot.recalled({ chat_id: chat, message_id: id, tenant_key:"tenant_other" });
      await recall(id, "oc_another_chat");
      await recall("om_another_message");
      expect((await getRun(app, runId)).status).toBe("running");
      await recall(id);
      await settled;
      expect((await getRun(app, runId)).status).toBe("cancelled");
      expect((await getRun(app, child.id)).status).toBe("cancelled");
      expect((await getAsk(app, askCard.id)).status).toBe("cancelled");
      await recall(id);
      expect(deleted.filter(x => x === post.messageId)).toHaveLength(1);
      expect((await getRun(app, other.id)).status).toBe("queued");
      expect((await createRun(app, { kind:"agent", userId:"owner", title:"迟到的子任务", parentId:child.id, notBefore:later })).status).toBe("cancelled");
      expect(deleted).toContain(post.messageId);
      expect(deleted).not.toContain(sibling.messageId);
      expect(deleted).not.toContain(id);
      expect(replies.filter(r => r.to === id && /不应补发|已停止/.test(r.content))).toEqual([]);
      await recall("om_recall_first");
      await send(event({ id:"om_recall_first", chat, sender, text:"先收到撤回，不应启动" }));
      expect(await one(app.db,"select 1 from runs where title like '%先收到撤回，不应启动%'")).toBeUndefined();
    } finally {
      __testHandlers.set("ask", ask);
    }
  }, 30_000);

  it("does not retract a completed answer when the triggering mention is later withdrawn", async () => {
    const chat = "oc_recall_late", id = "om_done_recall";
    await send(event({ id, chat, text:"已经完成的提问", sender:"ou_owner" }));
    const row = (await one<{ id:string; status:string }>(app.db, "select r.id,r.status from messages m join runs r on r.id=m.run_id where json_extract(m.meta,'$.externalId')=?", id))!;
    expect(row.status).toBe("done");
    const before = deleted.length;
    await bot.recalled({message_id:id, chat_id:chat});
    expect(deleted.length).toBe(before);
    expect((await getRun(app, row.id)).output.larkRecall).toBeUndefined();
  }, 30_000);

  it("@s whoever asked in a group, a colleague in guest mode too, but not the owner in the private chat", async () => {
    await send(event({ id: "om_owner_group", chat: "oc_team", text: "查一下上次的发布记录", sender: "ou_owner" }));
    expect(answerTo("om_owner_group")?.content).toContain("<at id=ou_owner></at>");
    await send(event({ id: "om_guest", chat: "oc_team", text: "部署文档在哪", sender: "ou_colleague" }));
    const guest = answerTo("om_guest");
    expect(guest?.content).toContain("<at id=ou_colleague></at>");
    expect(guest?.content).toContain("受限模式");
    await send(event({ id: "om_dm", chat: "oc_dm", type: "p2p", text: "今天有什么要做的", sender: "ou_owner", atBot: false }));
    const dm = answerTo("om_dm");
    expect(dm).toBeTruthy();
    expect(dm!.content).not.toContain("<at");
  }, 60_000);

  it("@s the person the answer is for as well, each person once", async () => {
    // The owner asks the bot to look at something for a colleague: the answer names them (the fake agent
    // answers with what it was sent, `@小王` included).
    const e = event({ id: "om_for_wang", chat: "oc_team", text: "帮 @_user_2 看下这个，查到了告诉 @_user_2", sender: "ou_owner" });
    e.message.mentions.push({ key: "@_user_2", name: "小王", id: { open_id: "ou_wang" } });
    await send(e);
    const content = answerTo("om_for_wang")!.content;
    expect(content.split("<at id=ou_wang></at>")).toHaveLength(2);
    expect(content.split("<at id=ou_owner></at>")).toHaveLength(2);
    expect(content).not.toContain("@小王");
  }, 60_000);

  it("the owner's own name written as @ becomes the one @ to them (their omem name is “本人”)", async () => {
    await run(app.db, "insert or replace into kv(key, value) values('owner_lark_name', '小林')");
    await send(event({ id: "om_owner_named", chat: "oc_team", text: "回复时写上 @小林 已改好", sender: "ou_owner" }));
    const content = answerTo("om_owner_named")!.content;
    expect(content.split("<at id=ou_owner></at>")).toHaveLength(2);
    expect(content).not.toContain("@小林");
    expect(content).not.toMatch(/<\/at>\s*小林/);
  }, 60_000);

  it("keeps who a message @-s by name in the chat's record, not the event's placeholder", async () => {
    // The owner turns a question over to a colleague: the next turn's context has to show it went to 小李.
    const toLi = event({ id: "om_to_li", chat: "oc_team", text: "@_user_2 你要的是只看那几个账号吗", sender: "ou_owner", atBot: false });
    toLi.message.mentions.push({ key: "@_user_2", name: "小李", id: { open_id: "ou_li" } });
    await send(toLi);
    const text = (await one<{ text: string }>(app.db, "select text from sources where uri = 'lark:oc_team' and deleted_at is null"))?.text ?? "";
    expect(text).toContain("@小李 你要的是只看那几个账号吗");
    expect(text).not.toContain("@_user_2");
  }, 60_000);

  it("an image or file sent on its own goes with the request: right after asking in a group, always in the private chat", async () => {
    const attachment = (o: { id: string; chat: string; type?: "group" | "p2p"; sender: string; file?: boolean }) => {
      const e = event({ ...o, text: "" });
      Object.assign(e.message, o.file ? { message_type: "file", content: JSON.stringify({ file_key: "file_v3_csv", file_name: "订单.csv" }) } : { message_type: "image", content: JSON.stringify({ image_key: "img_v3_err" }) }, { mentions: [] });
      return e;
    };
    await send(event({ id: "om_ask_pic", chat: "oc_pics", text: "看下这个报错", sender: "ou_owner" }));
    await send(attachment({ id: "om_pic", chat: "oc_pics", sender: "ou_owner" }));
    const said = async (id: string) => (await one<{ text: string }>(app.db, "select text from messages where json_extract(meta, '$.externalId') = ?", id))?.text ?? "";
    expect(answerTo("om_pic")?.content).toContain("[图片]");
    expect(await said("om_pic")).toContain("message_id=om_pic，file_key=img_v3_err");
    // Someone who did not ask, or no recent request: only kept in the chat's record.
    await send(attachment({ id: "om_pic_other", chat: "oc_pics", sender: "ou_colleague" }));
    await send(attachment({ id: "om_pic_elsewhere", chat: "oc_quiet", sender: "ou_owner" }));
    expect(answerTo("om_pic_other")).toBeUndefined();
    expect(answerTo("om_pic_elsewhere")).toBeUndefined();
    // A second attachment is still part of the request, even if someone else posted in between.
    await send(attachment({ id: "om_more", chat: "oc_pics", sender: "ou_owner", file: true }));
    expect(await said("om_more")).toContain("订单.csv");
    const other = event({ id: "om_switch", chat: "oc_pics", sender: "ou_owner", text: "@_user_2 你在用哪个版本", atBot: false });
    other.message.mentions.push({ key: "@_user_2", name: "小李", id: { open_id: "ou_li" } });
    await send(other);
    await send(attachment({ id: "om_unrelated", chat: "oc_pics", sender: "ou_owner" }));
    expect(await said("om_unrelated")).toBe("");
    expect(answerTo("om_unrelated")).toBeUndefined();
    await send(attachment({ id: "om_dm_csv", chat: "oc_dm", type: "p2p", sender: "ou_owner", file: true }));
    expect(answerTo("om_dm_csv")?.content).toContain("订单.csv");
    expect(await said("om_dm_csv")).toContain("file_key=file_v3_csv");
  }, 60_000);

  it("an image pasted into a rich-text message is kept when it arrives, where reading it later finds it", async () => {
    const e = event({ id: "om_post_pic", chat: "oc_team", text: "", sender: "ou_colleague", atBot: false });
    Object.assign(e.message, { message_type: "post", content: JSON.stringify({ title: "", content: [[{ tag: "text", text: "参考这张图" }], [{ tag: "img", image_key: "img_v3_ref" }]] }) });
    await send(e);
    const uri = "lark:oc_team/om_post_pic/img_v3_ref/img_v3_ref";
    await expect.poll(() => one<{ id: string }>(app.db, "select id from sources where uri = ? and deleted_at is null", uri), { timeout: 10_000 }).toBeTruthy();
    const s = (await one<{ id: string; kind: string; space_id: string }>(app.db, "select id, kind, space_id from sources where uri = ?", uri))!;
    expect(s.kind).toBe("image");
    // 附件材料先入库，随后才把资源引用写回消息。
    await expect.poll(async () => {
      const message = await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id = 'om_post_pic'");
      return JSON.parse(message!.resources).img_v3_ref;
    }, { timeout: 10_000 }).toMatchObject({ type: "image", sourceId: s.id });
  }, 60_000);

  it("a message @-ing the bot in a watched chat is answered once, by the conversation it was asked in", async () => {
    const { unwatchChat, watchChat, watchPurpose } = await import("../../../../src/adapters/channels/lark/messages/lark-watch.ts");
    const { saveContext } = await import("../../../../src/loops/intake/listen.ts");
    const watched = await watchChat(app, "oc_watched", { spec: "assistant", on: "all", reply: "auto" });
    await saveContext(app, { id: watched.id, kind: "place", note: "有人要查审核单号就帮着查" });
    await send(event({ id: "om_watched_at", chat: "oc_watched", text: "查一下这个账号", sender: "ou_owner" }));
    // Answered where it was asked, knowing what the owner wants from this chat…
    expect(answerTo("om_watched_at")?.content).toContain("<at id=ou_owner></at>");
    expect(await watchPurpose(app, "oc_watched")).toContain("有人要查审核单号就帮着查");
    // …and not handed to the watch as well.
    expect((await one<{ rule: string }>(app.db, "select rule from handled_messages where channel = 'lark' and message_id = 'om_watched_at'"))?.rule).toBe("direct");
    expect((await one<{ n: number }>(app.db, "select count(*) n from messages where conversation_id = ?", watched.conversationId))?.n).toBe(0);
    await unwatchChat(app, "oc_watched");
  }, 60_000);

  it("a meeting's conclusion goes to the private chat itself, not the topic the owner last wrote in", async () => {
    const { deliverToThread } = await import("../../../../src/kernel/agent/session/inbox.ts");
    const { getThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const t = await createThread(app, { channel: "lark", key: "oc_owner_dm", spaceId: "personal", userId: "owner" });
    await updateThread(app, t.id, { settings: { lastMessageId: "om_in_other_task", lastTopicId: "omt_other_task" } });
    await deliverToThread(app, t.id, "会议结论：下周二上线", { topLevel: true });
    await expect.poll(() => replies.find((r) => r.content.includes("下周二上线")), { timeout: 5_000 }).toBeTruthy();
    expect(replies.find((r) => r.content.includes("下周二上线"))).toMatchObject({ to: "oc_owner_dm", inThread: false });
    expect((await getThread(app, t.id)).settings).toMatchObject({ lastTopicId: null, lastMessageId: expect.stringMatching(/^om_new_/) });
  }, 30_000);

  it("a meeting run (it carries the rule that brought the bot in) posts its conclusion in the private chat itself", async () => {
    const { waitForRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const t = await createThread(app, { channel: "lark", key: "oc_owner_dm2", spaceId: "personal", userId: "owner" });
    // The main stream last replied to a message that is now another task's topic root.
    await updateThread(app, t.id, { settings: { lastMessageId: "om_old_root", lastTopicId: null } });
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "assistant（会议「周会」，会后）", input: { spec: "assistant", assistantScope: { spaces: ["personal"], userId: "owner", denyTools: [], lark: { chats: [], draft: false } }, task: "# 会议结束\n\n周会结论", threadId: t.id, topLevel: true, rule: { id: "rule_meet", name: "入会拉机器人" } } });
    const done = await waitForRun(app, r.id);
    expect(done.error).toBeNull();
    await expect.poll(() => replies.find((x) => x.to === "oc_owner_dm2"), { timeout: 10_000 }).toBeTruthy();
    expect(replies.some((x) => x.to === "om_old_root")).toBe(false);
  }, 60_000);

  it("a reply in a topic gets its thinking bubble in that topic, with the answer", async () => {
    await send(event({ id: "om_in_topic", chat: "oc_team", topic: "omt_t1", text: "那就按第二个方案", sender: "ou_owner" }));
    // The bubble and the answer come from the turn after `send` returns: wait for them.
    await expect.poll(() => cots.find((c) => c.origin === "om_in_topic"), { timeout: 10_000 }).toEqual({ origin: "om_in_topic", inThread: true });
    await expect.poll(() => answerTo("om_in_topic")?.inThread, { timeout: 10_000 }).toBe(true);
  }, 60_000);

  it("a background turn whose anchor has since become a topic's root shows its bubble inside that topic", async () => {
    // Background turns have bubbles only with settings → 思考气泡 = all (the default shows the owner's own turns).
    app.config.agents.progress = { ...app.config.agents.progress, thinking: "all" };
    const turn = async (anchor: string) => {
      const t = await createThread(app, { channel: "lark", key: `oc_chat_${anchor}`, spaceId: "personal", userId: "owner" });
      await updateThread(app, t.id, { settings: { lastMessageId: "om_unrelated_meeting", lastTopicId: null } });
      // A delegation's result handed to the assistant (no worker picks it: it is already running).
      const id = newId("r");
      // The work's own latest message in this chat is the anchor (agents/home.ts), not whatever the chat said last.
      await run(app.db, "insert into runs(id,kind,space_id,status,title,input,output,created_at) values(?,?,?,?,?,?,?,?)", id, "ask", "personal", "running", "编码交办的结果", JSON.stringify({ conversationId: t.id, messageIds: [], handoff: { kind: "code", workId: "r_work" } }), JSON.stringify({ home: { conversationId: t.id, anchor } }), new Date().toISOString());
      await app.emit({ type: "run", runId: id, status: "running" });
      await expect.poll(() => cots.find((c) => c.origin === anchor), { timeout: 5_000 }).toBeTruthy();
      await app.emit({ type: "run", runId: id, status: "done" });
      return cots.find((c) => c.origin === anchor)!;
    };
    // A coding progress card opened a topic under the request: the answer lands there, so does the bubble.
    expect(await turn("om_became_root")).toEqual({ origin: "om_became_root", inThread: true });
    // Still in the main stream: stays there.
    expect(await turn("om_plain")).toEqual({ origin: "om_plain", inThread: false });
    app.config.agents.progress = { ...app.config.agents.progress, thinking: "own" };
  }, 30_000);

  it("a rule's agent that stays quiet posts nothing, and its bubble does not stay", async () => {
    saveAgentSpec(app, { name: "alert-checker", description: "看告警", agent: "quiet", prompt: "看告警是不是新的" }, "user");
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "看告警", input: { spec: "alert-checker", task: "看这条告警", rule: { id: "rule_alert", name: "告警" }, replyAt: { chatId: "oc_team", messageId: "om_alert" }, lark: { chats: ["oc_team"] } } });
    const { waitForRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const done = await waitForRun(app, r.id);
    expect(done.output).toMatchObject({ quiet: true, stayQuiet: "同一个告警已经在处理" });
    expect(answerTo("om_alert")).toBeUndefined();
    // Either never created (it ended before the first push) or created and then recalled.
    const created = () => cots.filter((c) => c.origin === "om_alert").length;
    await expect.poll(() => recalled.filter((id) => id.startsWith("om_cot_")).length >= created() && created() <= 1, { timeout: 5_000 }).toBe(true);
    if (created()) expect(recalled).toContain(`om_cot_${cots.findIndex((c) => c.origin === "om_alert") + 1}`);
  }, 60_000);

  const guestRunId = async (message: string) => (await one<{ id: string }>(app.db,
    "select id from runs where kind='guest' and json_extract(input,'$.messageId')=?", message))?.id;
  const guestRun = async (message: string) => getRun(app, (await guestRunId(message))!);

  it("只 @ 机器人时带上最近的群聊，引用原文只作参考，访客仍由门卫把关", async () => {
    const chat = "oc_mention_only", sender = "ou_owner";
    const log = () => (existsSync(promptLog) ? readFileSync(promptLog, "utf8").split("\n").filter(Boolean) : []);
    let seen = log().length;
    /** All that was asked since the last look: the summary of another conversation may come after it. */
    const asked = () => {
      const all = log(), now = all.slice(seen);
      seen = all.length;
      return now.map((l) => JSON.parse(l) as string).join("\n");
    };
    await send(event({ chat, sender, id: "om_context", text: "测试环境什么时候恢复？", atBot: false }));
    await send(event({ chat, sender, id: "om_bare", text: " \n " }));
    expect(asked()).toContain("测试环境什么时候恢复");
    expect(answerTo("om_bare")?.content).toContain("追问");
    for (const [id, from] of [["om_bare_reply", sender], ["om_bare_guest", "ou_bare_guest"]]) {
      const e = event({ id, chat, sender: from, text: "" });
      Object.assign(e.message, { parent_id: "om_quoted" });
      await send(e);
      expect(answerTo(id)?.content).toContain(`<at id=${from}></at>`);
      expect(asked()).toContain("/new 项目 A 的排期");
    }
    const guest = await guestRun("om_bare_guest");
    expect(guest.input.context).toContain("/new 项目 A 的排期");
    expect(guest.input.text).not.toContain("/new");
    expect(guest.output.verdict).toBe("answer");
  }, 30_000);

  it("不回应其他机器人的空 @ 和没有 @ 的空白消息", async () => {
    const chat = "oc_empty";
    const other = event({ chat, sender: "ou_other_bot", id: "om_bot_empty", text: "" });
    other.sender.sender_type = "app";
    await send(other);
    expect(await guestRunId("om_bot_empty")).toBeUndefined();
    await send(event({ chat, sender: "ou_owner", id: "om_empty", text: " ", atBot: false }));
    expect(answerTo("om_empty")).toBeUndefined();
  });
  const duty = { name: "help-desk", description: "值班答疑", tools: ["search", "read_source"], prompt: "请查阅值班手册。" };

  it("访客按群和档案续聊，声明只加在首次回答，空闲续开后重发", async () => {
    const chat = "oc_duty";
    const notice = "访客模式，仅查值班资料。";
    const guests = testLarkConfig(app).guests;
    setOwnerInChatForTests(chat, true);
    testLarkConfig(app).guests = { ...guests, ownerPresent: "free", fullAccess: true, spaces: ["personal"] };
    await createSpace(app, { id: "duty", name: "值班资料" });
    await createSpace(app, { id: "project", name: "项目 A" });
    saveAgentSpec(app, { ...duty, space: "duty", guest: { notice } }, "user");
    await setChatSettings(app, "lark", chat, { idleHours: 1, spaceId: "project" });
    const ask = (id: string, text: string, sender = "ou_visitor") => send(event({ id, chat, text, sender }));
    try {
      await ask("om_bind", "/guest help-desk", "ou_owner");
      expect(answerTo("om_bind")?.content).toContain(duty.name);
      await ask("om_help", "/help");
      expect(answerTo("om_help")?.content).toContain("/stop");
      expect(answerTo("om_help")?.content).not.toContain("/new");
      await ask("om_stop", "/stop");
      expect(answerTo("om_stop")?.content).toContain("没有正在运行的任务");
      for (const [id, cmd] of [["om_rebind", "/guest off"], ["om_bad", "/new /as help-desk"], ["om_unknown", "/abc-123"]]) {
        await ask(id, cmd);
        expect(answerTo(id)?.content).toContain("访客模式下不能使用这条指令");
      }
      expect(await one(app.db, "select id from runs where kind='guest' and json_extract(input,'$.chatId')=?", chat)).toBeUndefined();
      await ask("om_first", "值班手册写了什么？");
      const first = await guestRun("om_first");
      expect(first).toMatchObject({ status: "done", input: { guestSpec: duty.name, spaces: ["duty", "project"], fullAccess: false } });
      expect(first.title).toContain("访客档案 help-desk 的回答");
      expect(first.lane).toBe(first.input.threadId);
      expect(answerTo("om_first")?.content).toContain(notice);
      expect(first.output.answer).toMatch(/^访客模式，仅查值班资料。\n\n/);
      const initial = JSON.parse(String(first.output.answer).slice(notice.length + 2));
      expect(initial).toMatchObject({ role: duty.description, resumed: false });
      const audit = (await one<{ target: string; detail: string }>(app.db, "select target,detail from audit_events where action='lark.guest-answer' and target=?", chat))!;
      expect(audit.target).toBe(chat);
      expect(JSON.parse(audit.detail)).toEqual({ senderId: "ou_visitor", guestSpec: duty.name, runId: first.id });
      await ask("om_second", "再说说第二条。");
      const next = await guestRun("om_second");
      expect(next.lane).toBe(first.lane);
      expect(answerTo("om_second")?.content).not.toContain(notice);
      expect(JSON.parse(String(next.output.answer))).toMatchObject({ session: initial.session, resumed: true });
      await ask("om_another", "周末谁值班？", "ou_other");
      expect(JSON.parse(String((await guestRun("om_another")).output.answer))).toMatchObject({ resumed: false });
      await linkIdentity(app, (await createUser(app, { id: "duty-member", name: "小林" })).id, "lark", "ou_member");
      for (const sender of ["ou_owner", "ou_member"]) {
        const id = "om_duty_" + sender;
        await ask(id, "今天有何安排？", sender);
        expect(await guestRunId(id)).toBeUndefined();
        expect(answerTo(id)?.content).toContain("<at id=" + sender + ">");
        expect(answerTo(id)?.content).not.toContain(duty.description);
      }
      await run(app.db, "update conversations set updated_at=? where id=?", new Date(Date.now() - 7200_000).toISOString(), first.lane);
      await ask("om_again", "继续问个问题。");
      expect((await guestRun("om_again")).lane).not.toBe(first.lane);
      expect(answerTo("om_again")?.content).toContain(notice);
    } finally {
      testLarkConfig(app).guests = guests;
    }
  }, 120_000);

  it("个人提问和全群回答分别按日计数，达到上限就直接回话", async () => {
    const chat = "oc_limits";
    const name = "duty-limits";
    saveAgentSpec(app, { ...duty, name, guest: { perDay: 1, perChatDay: 2, commands: ["help"] } }, "user");
    await setChatSettings(app, "lark", chat, { guestSpec: name });
    const ask = (id: string, sender: string, text = "今天怎么值班？") => send(event({ id, chat, sender, text }));
    await ask("om_no_stop", "ou_a", "/stop");
    expect(answerTo("om_no_stop")?.content).toContain("访客模式下不能使用这条指令");
    await ask("om_a", "ou_a");
    await ask("om_a_more", "ou_a");
    await ask("om_b", "ou_b");
    await ask("om_c", "ou_c");
    for (const id of ["om_a", "om_b"]) expect((await guestRun(id)).output.verdict).toBe("answer");
    for (const id of ["om_a_more", "om_c"]) {
      expect(await guestRunId(id)).toBeUndefined();
      expect(answerTo(id)?.content).toContain("访客提问次数已达上限");
    }
    await run(app.db, "update runs set created_at=? where id=?", new Date(Date.now() - 2 * 86400_000).toISOString(), (await guestRun("om_a")).id);
    await ask("om_new_day", "ou_a");
    expect((await guestRun("om_new_day")).output.verdict).toBe("answer");
  }, 90_000);

  it("话题群里声明默认整个群只带一次，noticeEvery 设为 topic 时每个话题的第一次回答都带", async () => {
    const notice = "访客模式，仅查值班资料。";
    const guests = testLarkConfig(app).guests;
    testLarkConfig(app).guests = { ...guests, ownerPresent: "free", fullAccess: true, spaces: ["personal"] };
    await createSpace(app, { id: "duty-topics", name: "值班资料（话题群）" });
    const ask = (id: string, chat: string, topic: string) => send(event({ id, chat, text: "值班手册写了什么？", sender: "ou_visitor", topic }));
    try {
      for (const [chat, name, every, repeated] of [["oc_topics_once", "help-desk-once", undefined, false], ["oc_topics_each", "help-desk-each", "topic", true]] as const) {
        saveAgentSpec(app, { ...duty, name, space: "duty-topics", guest: { notice, ...(every && { noticeEvery: every }) } }, "user");
        await setChatSettings(app, "lark", chat, { guestSpec: name });
        await ask(`om_${name}_a`, chat, "omt_a");
        expect(answerTo(`om_${name}_a`)?.content).toContain(notice);
        await ask(`om_${name}_b`, chat, "omt_b");
        expect((await guestRun(`om_${name}_b`)).lane).not.toBe((await guestRun(`om_${name}_a`)).lane);
        expect(!!answerTo(`om_${name}_b`)?.content.includes(notice)).toBe(repeated);
      }
    } finally {
      testLarkConfig(app).guests = guests;
    }
  }, 120_000);

  it("生成回答时档案收回了空间，旧范围里的回答不发出，也不消耗首次声明", async () => {
    const chat = "oc_revoke";
    const name = "duty-revoked";
    await createSpace(app, { id: "manual", name: "项目 A 手册" });
    app.config.agents.profiles.push({ ...app.config.agents.profiles[0], id: "hold", env: { FAKE_MODE: "thread", FAKE_FRONT_GATE: home } });
    saveAgentSpec(app, { ...duty, name, agent: "hold", spaces: ["manual"], guest: { notice: "仅供访客查阅" } }, "user");
    await setChatSettings(app, "lark", chat, { guestSpec: name, spaceId: "personal" });
    const pending = send(event({ chat, text: "查一下手册 @hold revoke", sender: "ou_reader", id: "om_revoke" }));
    try {
      await expect.poll(() => existsSync(join(home, "revoke.ready")), { timeout: 30_000 }).toBe(true);
      saveAgentSpec(app, { name, spaces: [] }, "user");
    } finally {
      writeFileSync(join(home, "revoke.go"), "");
      await pending;
    }
    expect(await guestRun("om_revoke")).toMatchObject({ input: { spaces: ["manual"] }, output: { verdict: "ignore" } });
    expect(answerTo("om_revoke")).toBeUndefined();
    await send(event({ chat, text: "现在可以查什么？", sender: "ou_reader", id: "om_after" }));
    expect((await guestRun("om_after")).input.spaces).toEqual([]);
    expect(answerTo("om_after")?.content).toContain("仅供访客查阅");
  }, 90_000);
});
