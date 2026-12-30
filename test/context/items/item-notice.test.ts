import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { addItemEvent, getItem, itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { scopesFor } from "../../../src/kernel/identity/features.ts";
import { closeVault, storeConnection, deleteConnection } from "../../../src/kernel/identity/vault.ts";
import { addMember, linkIdentity, createUser } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { persistChatMessages, type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { handFound } from "../../../src/loops/mentions/mentions.ts";
import { citationProblem } from "../../../src/context/items/notice.ts";
import { namedCitations } from "../../../src/context/items/item-notification.ts";
import { itemNotificationCard } from "../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { recordInteraction, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { nextRunDone } from "../../../src/context/items/work/lines.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { setSelfAssist } from "../../../src/kernel/identity/member-assist.ts";
import { addPerson } from "../../../src/context/items/members/people.ts";
import { saveTracking } from "../../../src/context/items/tracking/settings.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { runNoticeSend } from "../../../src/context/items/notice-send/execute.ts";
import { answerNotice } from "../../../src/context/items/notice-actions.ts";
import { rememberPerson } from "../../../src/adapters/channels/lark/identity/lark-people.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setLarkCliForTests(null); setLarkClient(null); for (const a of apps.splice(0)) a.db.close(); });

async function fixture() {
  const app = await testApp(); apps.push(app);
  const msg = (id: string, text: string, sender = "小王"): LarkMessage => ({ message_id: id, chat_id: "oc_team", msg_type: "text", content: text, create_time: String(Date.now() - 3600_000), sender: { id: `ou_${id}`, name: sender, sender_type: "user" } });
  const chat = await persistChatMessages(app, { chatId: "oc_team", spaceId: "personal", name: "项目 A 讨论群", messages: [msg("om_a", "周三上线需要负责人点头"), msg("om_b", "白名单那批账号还没加回来")] });
  await run(app.db, "insert or replace into lark_cursors(chat_id,name,chat_mode,kind) values('oc_team','项目 A 讨论群','group','group')");
  const line = async (id: string) => (await one<{ line: number }>(app.db, "select line from lark_message_lines where message_id = ?", id))!.line;
  const ref = async (id: string) => `src:${chat.id}#L${await line(id)}`;
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://example.com/plan", title: "上线计划", text: "周三上线\n回滚预案已备好" });
  const item = await upsertItem(app, undefined, { title: "项目 A 周三上线", sourceRefs: [await ref("om_a"), await ref("om_b"), `src:${doc.id}#L2-L2`] });
  const as = async (kind: Parameters<typeof createRun>[1]["kind"]) => {
    const r = await createRun(app, { userId: "owner", kind, spaceId: "personal", title: kind, notBefore: "2999-01-01T00:00:00Z" });
    return { app, runId: r.id, spaceId: "personal", spaces: null, writable: undefined, tools: null, actor: "agent", userId: "owner", role: kind, larkChats: null } as ToolContext;
  };
  return { app, chat, ref, doc, item, as };
}

const latest = (app: Awaited<ReturnType<typeof testApp>>) => one<{ id: string; title: string; context: string }>(app.db, "select id, title, context from notifications order by rowid desc limit 1");

describe("事项通知：宿主按 need 决定推不推", () => {
  it("fyi 不推、记到时间线；result 进汇总；后台角色必须交结构", async () => {
    const { app, item, ref, as } = await fixture();
    const heartbeat = await as("heartbeat");
    // A background role must say what it is.
    const bare = await callTool(heartbeat, "notify", { entity: "item", entity_id: item.id, title: "上线有变化", body: "小王说要点头", source_refs: [await ref("om_a")] });
    expect(bare.isError).toBe(true);
    expect(bare.text).toContain("need");
    const fyi = await callTool(heartbeat, "notify", { entity: "item", entity_id: item.id, need: "fyi", title: "小王确认了回滚预案", body: "回滚预案备好了", source_refs: [await ref("om_a")] });
    expect(fyi.isError, fyi.text).toBe(false);
    expect(fyi.text).toContain("不推送");
    const n = JSON.parse((await latest(app))!.context);
    expect(n.urgency).toBe("silent");
    expect((await itemEvents(app, item.id)).some((e) => e.kind === "note" && e.text.includes("小王确认了回滚预案"))).toBe(true);
    // A result goes with the day's news, whatever urgency the agent asked for short of urgent.
    const result = await callTool(heartbeat, "notify", { entity: "item", entity_id: item.id, need: "result", urgency: "normal", title: "白名单已加回", body: "这批账号已加回", did: "查了白名单记录，已加回", source_refs: [await ref("om_b")] });
    expect(result.isError, result.text).toBe(false);
    expect(JSON.parse((await latest(app))!.context).urgency).toBe("later");
  });

  it("decide 要 ask 和选项，选项写动作；引用不能是数字或末尾的“原话：”", async () => {
    const { item, ref, as } = await fixture();
    const hb = await as("heartbeat");
    const base = { entity: "item", entity_id: item.id, title: "周三上线要你点头", body: "小王在等你点头", did: "核对了上线计划", source_refs: [await ref("om_a")] };
    expect((await callTool(hb, "notify", { ...base, need: "decide" })).text).toContain("ask");
    expect((await callTool(hb, "notify", { ...base, need: "decide", ask: "周三上线要你点头" })).text).toContain("options");
    expect((await callTool(hb, "notify", { ...base, need: "decide", ask: "周三上线要你点头", options: [{ label: "已处理" }] })).text).toContain("不是一个下一步");
    expect((await callTool(hb, "notify", { ...base, need: "act", ask: "周三上线要你点头", did: "" })).text).toContain("did");
    expect(citationProblem(`小王在等 [1](${await ref("om_a")})`)).toMatch(/数字/);
    expect(citationProblem(`小王在等。\n\n原话：「周三上线需要负责人点头」`)).toMatch(/原话/);
    expect(citationProblem(`小王在等。\n\n来源：[小王在项目群说的](${await ref("om_a")})`)).toMatch(/末尾/);
    expect(citationProblem(`小王在等你点头 [小王在项目群说的](${await ref("om_a")})。`)).toBeNull();
    // A conversation's assistant is not held to the structure.
    const chat = await callTool({ ...hb, runId: null }, "notify", { entity: "item", entity_id: item.id, title: "上线", body: "提醒一下" });
    expect(chat.isError, chat.text).toBe(false);
  });

  it("同一件事还没处理的卡片：后来的同一个问题更新它，不另发", async () => {
    const { app, item, ref, as } = await fixture();
    const hb = await as("heartbeat");
    const ask = { entity: "item", entity_id: item.id, need: "decide", ask: "周三上线要你点头", options: [{ label: "可以上", then: "回复小王周三可以上线" }, { label: "先不上" }], did: "核对了上线计划", source_refs: [await ref("om_a")] };
    expect((await callTool(hb, "notify", { ...ask, title: "周三上线要你点头", body: "小王在等" })).isError).toBe(false);
    const first = (await latest(app))!.id;
    const again = await callTool(await as("heartbeat"), "notify", { ...ask, title: "周三上线还在等你点头", body: "小王又问了" });
    expect(again.isError, again.text).toBe(false);
    expect(again.text).toContain("更新");
    expect(JSON.parse((await latest(app))!.context).replaces).toBe(first);
  });

  it("另一条路在处理这件事时，后台角色不再提醒，改记到事项上", async () => {
    const { app, item, ref, as } = await fixture();
    await createRun(app, { userId: "owner", kind: "mention", spaceId: "personal", title: "小王在「项目 A 讨论群」找你", notBefore: "2999-01-01T00:00:00Z", input: { channel: "lark", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: ["om_a"] } });
    const r = await callTool(await as("heartbeat"), "notify", { entity: "item", entity_id: item.id, need: "act", ask: "回复小王", did: "看了群消息", title: "小王在等你", body: "小王在等你回复", source_refs: [await ref("om_a")] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("upsert_item");
    expect(await one(app.db, "select 1 from notifications")).toBeUndefined();
  });
});

describe("整理不直接提醒：要本人定或做的交给“有人找你”", () => {
  it("交给有人找你的处理，同一条消息只交一次", async () => {
    const { app, item, ref, as } = await fixture();
    const ingest = await as("ingest");
    const r = await callTool(ingest, "notify", { entity: "item", entity_id: item.id, need: "decide", ask: "周三上线要你点头", options: [{ label: "可以上", then: "回复小王周三可以上线" }], did: "记成了事项", title: "周三上线要你点头", body: "小王在等你点头", source_refs: [await ref("om_a")] });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("有人找你");
    expect(await one(app.db, "select 1 from notifications")).toBeUndefined();
    const mention = (await one<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'mention'"))!;
    const input = JSON.parse(mention.input);
    expect(input.messageIds).toEqual(["om_a"]);
    expect(input.found).toMatchObject({ what: "周三上线要你点头", itemId: item.id, by: ingest.runId });
    // Handed already: the same message is not handed or told twice.
    expect(await handFound(app, { refs: [await ref("om_a")], what: "周三上线", by: "r_other" })).toMatchObject({ already: expect.any(String) });
    expect(await all(app.db, "select 1 from runs where kind = 'mention'")).toHaveLength(1);
    // A fyi from 整理 is only written down.
    const fyi = await callTool(await as("ingest"), "notify", { entity: "item", entity_id: item.id, need: "fyi", title: "小王说白名单还没加", body: "白名单还没加回来", source_refs: [await ref("om_b")] });
    expect(fyi.isError, fyi.text).toBe(false);
    expect(JSON.parse((await latest(app))!.context).urgency).toBe("silent");
  });

  it("交不过去（有人找你关着、引用的不是聊天）时照常提醒，不丢", async () => {
    const { app, item, doc, as } = await fixture();
    app.config.mentions.enabled = false;
    const r = await callTool(await as("ingest"), "notify", { entity: "item", entity_id: item.id, need: "act", ask: "确认回滚预案", did: "读了上线计划", title: "回滚预案要你确认", body: `计划里写了回滚预案 [上线计划](src:${doc.id}#L2-L2)`, source_refs: [`src:${doc.id}#L2-L2`] });
    expect(r.isError, r.text).toBe(false);
    const n = JSON.parse((await latest(app))!.context);
    expect(n.need).toBe("act");
    expect(n.urgency ?? "normal").toBe("normal");
    expect(await all(app.db, "select 1 from runs where kind = 'mention'")).toHaveLength(0);
  });
});

describe("卡片：结论、要你做、助手已经做了、具名引用、反馈", () => {
  it("decide 卡片有要你做和选项按钮，引用写成谁在哪说的，旧通知的数字引用和“原话：”换成名字", async () => {
    const { app, item, ref } = await fixture();
    const n = await notify(app, { userId: "owner", title: "周三上线要你点头", body: `小王在等你点头 [小王在项目群说的](${await ref("om_a")})。`, entity: "item", entityId: item.id, sourceRefs: [await ref("om_a")], need: "decide", ask: "周三上线要你点头", did: "核对了上线计划，回滚预案已备好", options: [{ label: "可以上", then: "回复小王周三可以上线" }, { label: "先不上" }] });
    const card = JSON.stringify(await itemNotificationCard(app, n));
    expect(card).toContain("要你定");
    expect(card).toContain("item:opt:0");
    expect(card).toContain("item:opt:1");
    expect(card).toContain("助手已经做了");
    expect(card).toContain("小王在项目群说的");
    expect(card).not.toMatch(/\[\(?1\)?\]/);
    expect(card).toContain('"name":"feedback"');
    expect(card).not.toContain("item:done:");
    // An older notice: numbered citation after 原话：, its long quote; named by who said it where.
    const old = `截止时间变了。\n原话：[1](${await ref("om_a")}) 「周三上线需要负责人点头，大家看一下有没有别的问题，没有就按这个走」`;
    const member = await createUser(app, { id: "notice-reader", name: "小林" });
    const recipient = { userId: member.id, sourceRefs: [await ref("om_a")] };
    const hidden = await namedCitations(app, recipient, old);
    expect(hidden).toContain("原文");
    expect(await namedCitations(app, recipient, old.replace(/「.*」/, "「内部消息」"))).not.toContain("内部消息");
    expect(hidden).not.toMatch(/项目 A 讨论群|src:|没有就按这个走/);
    const memberCard = JSON.stringify(await itemNotificationCard(app, { ...n, ...recipient, body: old }));
    expect(memberCard).not.toMatch(/项目 A 讨论群|oc_team|om_a|没有就按这个走/);
    const named = await namedCitations(app, { userId: "owner", sourceRefs: [await ref("om_a")] }, old);
    expect(named).not.toContain("原话");
    expect(named).not.toContain("[1]");
    expect(named).toContain("小王在「项目 A 讨论群」说的");
    expect(named).toContain(await ref("om_a"));
    expect(named).not.toContain("没有就按这个走");
  });

  it("点选项：助手接着做，结果回来作为这张卡片的结果；反馈记成结果，办完了关掉事项；旧按钮照常", async () => {
    const { app, item, ref } = await fixture();
    testLarkConfig(app).ownerOpenId = "ou_owner";
    const n = await notify(app, { userId: "owner", title: "周三上线要你点头", body: "小王在等", entity: "item", entityId: item.id, sourceRefs: [await ref("om_a")], need: "decide", ask: "周三上线要你点头", did: "核对了计划", options: [{ label: "可以上", then: "回复小王周三可以上线" }, { label: "先不上" }] });
    await recordInteraction(app, { messageId: "om_card", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id, notificationId: n.id, userId: "owner" } });
    const press = (action: Record<string, unknown>) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card" }, action } as never);
    const r = await press({ value: { action: "item:opt:0" } });
    expect(r.toast.type, r.toast.content).toBe("success");
    expect(JSON.stringify(r.card)).toContain("助手接着去做");
    const step = (await one<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'agent' order by rowid desc limit 1"))!;
    expect(JSON.parse(step.input).fromNotice).toMatchObject({ id: n.id, label: "可以上" });
    // It may answer in the chat the notice is about, only as a draft the owner confirms.
    const scope = JSON.parse(step.input).assistantScope;
    expect(scope.lark).toEqual({ chats: ["oc_team"], draft: true });
    expect(scope.denyTools).not.toContain("lark_send");
    expect(scope.denyTools).toEqual([]);
    expect((await one<{ outcome: string }>(app.db, "select outcome from notifications where id = ?", n.id))!.outcome).toBe("acted");
    // Answered once: the card is done.
    expect((await press({ value: { action: "item:opt:1" } })).toast.type).not.toBe("success");
    // Its result is this card's result, told now.
    const next = JSON.parse(step.input).lineNext as string;
    await nextRunDone(app, next, step.id, "已回复小王：周三可以上线。");
    const done = JSON.parse((await latest(app))!.context);
    expect(done).toMatchObject({ need: "result", entityId: item.id, urgency: "normal" });

    // Feedback from the list.
    const m = await notify(app, { userId: "owner", title: "小王问了上线时间", body: "小王在问", entity: "item", entityId: item.id, need: "act", ask: "回复小王", did: "查了计划" });
    await recordInteraction(app, { messageId: "om_card2", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id, notificationId: m.id, userId: "owner" } });
    const f = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card2" }, action: { name: "submit", form_value: { feedback: "done" } } } as never);
    expect(f.toast.type, f.toast.content).toBe("success");
    expect((await getItem(app, item.id)).status).toBe("done");
    expect(await one<{ outcome: string; fb: string }>(app.db, "select outcome, json_extract(context, '$.feedback.choice') fb from notifications where id = ?", m.id)).toEqual({ outcome: "acted", fb: "done" });

    // The old 已处理 button still closes an item.
    const other = await upsertItem(app, undefined, { title: "另一件事" });
    await recordInteraction(app, { messageId: "om_old", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: other.id } });
    expect((await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_old" }, action: { value: { action: `item:done:${other.id}` } } } as never)).toast.type).toBe("success");
    expect((await getItem(app, other.id)).status).toBe("done");
  });

  it("结论不对：记成负面结果并写到事项时间线", async () => {
    const { app, item } = await fixture();
    testLarkConfig(app).ownerOpenId = "ou_owner";
    const n = await notify(app, { userId: "owner", title: "上线推迟到周五", body: "小王说推迟", entity: "item", entityId: item.id, need: "result", did: "查了群消息" });
    await recordInteraction(app, { messageId: "om_c", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id, notificationId: n.id, userId: "owner" } });
    const r = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_c" }, action: { name: "submit", form_value: { feedback: "wrong" } } } as never);
    expect(r.toast.type, r.toast.content).toBe("success");
    expect((await one<{ outcome: string }>(app.db, "select outcome from notifications where id = ?", n.id))!.outcome).toBe("negative");
    expect((await itemEvents(app, item.id)).some((e) => e.actor === "user" && e.text.includes("结论不对"))).toBe(true);
    expect((await getItem(app, item.id)).status).toBe("open");
    void addItemEvent;
  });
});

describe("宿主自己发的事项通知", () => {
  it("截止时间改晚只记下；提前到一天以内才推，要你做", async ({ onTestFinished }) => {
    const { app, item, ref } = await fixture();
    const { decidedDeadline } = await import("../../../src/context/items/changes/change-deadline.ts");
    const { recordChange } = await import("../../../src/context/items/changes/changes.ts");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    onTestFinished(() => { vi.useRealTimers(); });
    const change = async (message: string, due: string, summary: string) => {
      vi.setSystemTime(Date.now() + 1000);
      const c = await recordChange(app, { itemId: item.id, type: "deadline", summary, due, origin: "follow",
        refs: [await ref(message)], decisionTime: { at: new Date().toISOString() } });
      expect(c?.created).toBe(true);
      return (await one<{ id: string; item_id: string; due: string | null; summary: string; refs: string; ask_id: string | null }>(app.db, "select id,item_id,due,summary,refs,ask_id from item_changes where id=?", c!.id))!;
    };
    const far = new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10);
    await upsertItem(app, item.id, { dueAt: new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10) });
    expect(await decidedDeadline(app, await change("om_a", far, "小王说推迟一周"))).toBe(true);
    let n = JSON.parse((await latest(app))!.context);
    expect(n.urgency).toBe("silent");
    expect((await one<{ body: string }>(app.db, "select body from notifications order by rowid desc limit 1"))!.body).not.toContain("原话");
    const soon = new Date(Date.now() + 6 * 3600_000).toISOString();
    expect(await decidedDeadline(app, await change("om_b", soon, "小王说提前到今天"))).toBe(true);
    n = JSON.parse((await latest(app))!.context);
    expect(n).toMatchObject({ need: "act", urgency: "normal" });
    expect(n.ask).toContain("提前");
  });
});

describe("事项卡片确认群提醒", () => {
  async function ready(member: boolean | "tracking" = false) {
    const { app, item: personal, ref, as } = await fixture();
    let item = personal;
    if (member) {
      await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
      await createUser(app, { id: "lin", name: "小林" });
      await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: ["space.read", "items.view", "work.view"] });
      await addMember(app, "team", "lin", "teammate");
      await linkIdentity(app, "lin", "lark", "ou_lin");
      await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values('oc_team','lin',?)", new Date().toISOString());
      item = await upsertItem(app, undefined, { title: "评审", spaceId: "team", kind: "line", sourceRefs: [await ref("om_a")] });
      if (member === "tracking") {
        await addPerson(app, item.id, "lin", {}, "owner");
        await saveTracking(app, "team", "owner", { join: { enabled: true, perDay: 10 } });
        await setSelfAssist(app, "lin", { joinGroups: true });
      }
    }
    Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_omem", ownerOpenId: "ou_owner" });
    const group = { inside: false, name: "项目 A 讨论群", pending: false };
    const writes: string[] = [];
    const undo = registerChannel(app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, send: async () => null, direct: () => null,
      inChat: async () => group.inside, chat: async () => ({ name: group.name, kind: "group" }) });
    setLarkCliForTests(async (args, _cwd, as) => {
      if (args[1] === "chats") return { data: { chat_mode: "group", name: group.name, external: false } };
      if (args[0] === "api") return { data: { is_in_chat: !member || as === "lin" } };
      if (args[1] !== "chat.members") throw new Error("不应调用其他写操作");
      const data = JSON.parse(args[args.indexOf("--data") + 1]);
      writes.push(`${as ?? "owner"} 邀请 ${data.id_list.join()}`);
      group.inside = !group.pending;
      return { data: group.pending ? { pending_approval_id_list: ["cli_omem"] } : {} };
    });
    await rememberPerson(app, { name: "小王", botOpenId: "ou_wang" });
    setLarkClient({ im: {
      chatMembers: { get: async () => ({ code: 0, data: { items: [{ name: "小王", member_id: "ou_wang" }], has_more: false } }) },
      message: { create: async ({ data }: { data: { receive_id: string; content: string } }) => {
        if (data.receive_id.startsWith("oc_")) writes.push(data.receive_id + " " + JSON.parse(data.content).text);
        return { code: 0, data: { message_id: "om_sent", chat_id: data.receive_id } };
      } },
    } } as never);
    const ctx = await as("heartbeat");
    const propose = async (chat_id: string) => callTool(ctx, "notify", { entity: "item", entity_id: item.id, title: "还差评审", body: "今天截止",
      need: "decide", did: "查过最新进度", ask: "提醒评审人吗？", source_refs: [await ref("om_a")],
      options: [{ label: "提醒评审人", send: { chat_id, text: "请看一下改动", mentions: ["小王"] } }] });
    const approve = async () => {
      const result = await propose("oc_team");
      expect(result.isError, result.text).toBe(false);
      const { id, context } = (await latest(app))!;
      expect(writes).toEqual([]);
      const card = JSON.stringify(await itemNotificationCard(app, { ...JSON.parse(context), id, title: "还差评审", body: "今天截止", userId: "owner" }));
      for (const word of ["请看一下改动", "项目 A 讨论群", "@小王", "item:opt:0:" + id, group.inside ? "确认发送" : member === true ? "请成员代拉后发送" : "确认邀请并发送"]) expect(card).toContain(word);
      await expect(answerNotice(app, id, item.id, { option: 0 }, "owner")).rejects.toThrow("核对群");
      await recordInteraction(app, { messageId: "om_send", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id, notificationId: id, userId: "owner" } });
      const press = (key: string) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_send" }, action: { value: { action: "item:opt:0:" + key } } } as never);
      expect((await press("n_old")).toast.type).toBe("warning");
      const clicked = await press(id);
      expect(clicked.toast.type, clicked.toast.content).toBe("success");
      const answer = JSON.parse((await latest(app))!.context).sendApproval;
      await expect(answerNotice(app, id, item.id, { option: 0, reviewed: id }, "owner")).rejects.toThrow("已经处理");
      return { app, run: await getRun(app, answer.runId!) };
    };
    return { app, item, ctx, ref, group, writes, undo, propose, approve };
  }

  it("普通操作选项核实群、机器人和收件人后再发卡，确认即批准这次发送", async () => {
    const { app, item, ctx, ref, group, writes, undo } = await ready();
    try {
      app.config.approvals.tools = ["lark_send"];
      const post = async (chat_id: string) => callTool(ctx, "notify", { entity: "item", entity_id: item.id, title: "进展", body: "评审完成",
        need: "decide", did: "查过进度", ask: "通知评审人吗？", source_refs: [await ref("om_a")],
        options: [{ label: "通知评审人", operations: [{ tool: "lark_send", args: { chat_id, text: "已经合入", mentions: ["小王"] } }] }] });
      expect((await post("oc_team")).isError).toBe(true);
      group.inside = true;
      expect((await post("oc_other")).isError).toBe(true);
      const result = await post("oc_team");
      expect(result.isError, result.text).toBe(false);
      const { id } = (await latest(app))!;
      expect(writes).toEqual([]);
      const answer = await answerNotice(app, id, item.id, { option: 0, reviewed: id }, "owner");
      const { executeCard } = await import("../../../src/kernel/asks/actions/execute.ts");
      const out = await executeCard({ app, run: await getRun(app, answer.runId!), signal: new AbortController().signal });
      expect(out.completed, out.summary).toBe(1);
      expect(writes).toEqual(['oc_team <at user_id="ou_wang">小王</at> 已经合入']);
      expect(await listAsks(app, { runId: answer.runId! })).toHaveLength(0);
    } finally { undo(); }
  });

  it("只读预查，按卡上身份拉自己再用机器人发，重复执行不再发", async () => {
    const { app, writes, undo, propose, approve } = await ready();
    try {
      expect((await propose("oc_other")).text).toContain("引用的群");
      const job = await approve();
      expect(job.run.kind).toBe("items-notice-send");
      const out = await runNoticeSend(job);
      expect(out.sent, out.summary).toBe(true);
      await runNoticeSend(job);
      expect(writes).toEqual(["owner 邀请 cli_omem", 'oc_team <at user_id="ou_wang">小王</at> 请看一下改动']);
      expect(await one(app.db, "select actor from audit_events where action='lark.invite-own-bot'")).toEqual({ actor: "owner" });
    } finally { undo(); }
  });

  it("群名变化时不执行，群管理员待批时不发消息", async () => {
    const { group, writes, undo, approve } = await ready();
    try {
      const job = await approve();
      group.name = "项目 B";
      expect((await runNoticeSend(job)).sent).toBe(false);
      expect(writes).toEqual([]);
    } finally { undo(); }
    const pending = await ready();
    try {
      pending.group.pending = true;
      expect((await runNoticeSend(await pending.approve())).summary).toContain("群管理员");
      expect(pending.writes).toEqual(["owner 邀请 cli_omem"]);
    } finally { pending.undo(); }
  });

  it("确认时已在群里，不邀请。旧选项后续提交的草稿也要先确认", async () => {
    const { app, item, ref, group, writes, undo, approve } = await ready();
    try {
      group.inside = true;
      const out = await runNoticeSend(await approve());
      expect(out.sent, out.summary).toBe(true);
      expect(writes).toHaveLength(1);
      group.inside = false;
      const n = await notify(app, { userId: "owner", title: "跟进", body: "待评审", entityId: item.id, sourceRefs: [await ref("om_b")],
        need: "decide", ask: "提醒吗？", options: [{ label: "提醒", then: "查完提醒" }] });
      const { runId } = await answerNotice(app, n.id, item.id, { option: 0 }, "owner");
      const draft = await callTool({ app, userId: "owner", actor: "agent", spaceId: "personal", spaces: null, runId: runId!, tools: null, larkChats: ["oc_team"], larkDraft: true },
        "lark_send", { chat_id: "oc_team", mentions: ["小王"], text: "请确认" });
      expect(draft.text).toContain("等本人确认");
      expect(JSON.parse((await latest(app))!.context).options[0].send.invite.mode).toBe("self");
      expect(writes).toHaveLength(1);
    } finally { undo(); }
  });

  it("发卡前检查工具规则，确认后规则变了也不能先邀请", async () => {
    const { app, writes, undo, propose, approve } = await ready();
    try {
      const forbid = (name: string) => app.config.security.operationRules = [{ id: "guard", revision: 1, enabled: true, action: "deny", match: { kind: "tool", name } }];
      forbid("lark_invite");
      expect((await propose("oc_team")).text).toContain("不能从提醒卡直接执行");
      app.config.security.operationRules = [];
      const job = await approve();
      forbid("lark_send");
      expect((await runNoticeSend(job)).sent).toBe(false);
      expect(writes).toEqual([]);
    } finally { undo(); }
  });

  it("成员没有拉人权限时只给他授权入口，点过授权后仍要确认", async () => {
    const { app, approve, writes, undo } = await ready(true);
    try {
      const job = await approve();
      expect((await runNoticeSend(job)).summary).toContain("正在等");
      const ask = (await listAsks(app, { status: "pending" })).find(a => a.handler === "items-notice-join")!;
      expect(ask.ui?.links?.[0].url).toContain("chat-invite");
      expect(writes).toEqual([]);
    } finally { undo(); }
  });

  it.each(["同意", "拒绝", "撤回授权"])("成员代拉需要本人和成员各自确认：%s", async mode => {
    const { app, approve, writes, undo } = await ready(true);
    try {
      const connection = await storeConnection(app, { userId: "lin", provider: "lark", accountId: "acc_lin", accountName: "小林",
        scopes: scopesFor("lark", ["messages", "chat-invite"]), accessToken: "test-token" });
      const job = await approve();
      const first = await runNoticeSend(job);
      expect(first.summary).toContain("正在等");
      expect(writes).toEqual([]);
      const ask = (await listAsks(app, { status: "pending" })).find(a => a.handler === "items-notice-join")!;
      expect(ask.userId).toBe("lin");
      expect(ask.question).not.toContain("请看一下改动");
      await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow();
      await answerAsk(app, ask.id, { choice: mode === "拒绝" ? 1 : 0, by: "lin" });
      if (mode === "撤回授权") await deleteConnection(app, connection.id);
      const r = (await one<{ id: string }>(app.db, "select id from runs where kind='items-notice-send' and id!=?", job.run.id))!;
      const result = await runNoticeSend({ app, run: await getRun(app, r.id) });
      expect(result.sent, result.summary).toBe(mode === "同意");
      expect(writes).toEqual(mode === "同意" ? ["lin 邀请 cli_omem", 'oc_team <at user_id="ou_wang">小王</at> 请看一下改动'] : []);
    } finally { undo(); closeVault(app.home); }
  });

  it.each([false, true])("自动代拉只用已授权的需求群，执行前重新检查开关（撤回 %s）", async revoke => {
    const { app, approve, writes, undo } = await ready("tracking");
    try {
      await storeConnection(app, { userId: "lin", provider: "lark", accountId: "acc_lin", accountName: "小林",
        scopes: scopesFor("lark", ["messages", "chat-invite"]), accessToken: "test-token" });
      const job = await approve();
      if (revoke) await setSelfAssist(app, "lin", { joinGroups: false });
      const result = await runNoticeSend(job);
      expect(result.sent, result.summary).toBe(!revoke);
      expect(writes).toEqual(revoke ? [] : ["lin 邀请 cli_omem", 'oc_team <at user_id="ou_wang">小王</at> 请看一下改动']);
    } finally { undo(); closeVault(app.home); }
  });
});
