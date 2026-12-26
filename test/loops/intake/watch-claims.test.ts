import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dispatchLarkMessages } from "../../../src/adapters/channels/lark/messages/dispatch.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { routeWatchedMessages, watchReplyWindow } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { all, run } from "../../../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../src/core/users.ts";
import { listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { claimMessage, messageClaims } from "../../../src/kernel/runs/handling.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { prepareWatchBatch } from "../../../src/loops/intake/watch-trial.ts";
import { testApp, testHome, testLarkConfig } from "../../helpers.ts";

const chatId = "oc_project", owner = "ou_owner", name = "项目 A";
const watch = { userId: "owner", kind: "place" as const, chats: [chatId], name };
const msg = (id: string) => ({ id, text: "何时验收？", sender: "小王", time: String(Date.now()), mentions: [owner] });
let app: Awaited<ReturnType<typeof testApp>>;
const sent: string[] = [];

describe.each(["legacy", "shared"] as const)("single 认领，%s 阶梯", ladder => {
beforeEach(async () => {
  app = await testApp(await testHome({ agents: { default: "alternate", profiles: [{ id: "alternate", transport: "acp", command: process.execPath, args: ["-e", ""], model: "m1" }] } }));
  app.config.firstLook.ladder = ladder;
  Object.assign(testLarkConfig(app), { replyClaim: "single", ownerOpenId: owner });
  app.config.mentions.enabled = true;
  sent.length = 0;
  setLarkClient({ im: { message: {
    create: async ({ data }: { data: { receive_id: string } }) => ({ code: 0, data: { message_id: `om_sent_${sent.push(data.receive_id)}` } }),
    get: async () => ({ code: 0, data: { items: [{ chat_id: chatId }] } }),
  } } } as never);
});
afterEach(async () => {
  setLarkClient(null);
  await app.events.emit("close");
  app.db.close();
});

async function handler(userId: string) {
  const [batch] = await listRuns(app, { kind: "ask" });
  return (await toolContextForToken(app, issueToolToken({ userId, runId: batch.id, actor: "agent", tools: null, spaces: null,
    spaceId: personalSpaceId(userId), larkChats: [chatId], larkDraft: true })))!;
}
const claims = (messageId: string) => messageClaims(app, { channel: "lark", entry: "watch", messageId, userId: "owner" });
const waiting = { rule: { waitMs: 600_000, waiting: true }, watchMs: 30_000, mention: true };

it("原来只读关注也能再提醒一次，现在留给有人找你，关注仍收到原消息", async () => {
  const c = await saveContext(app, { ...watch, knobs: { reply: "none", firstLook: true } });
  await dispatchLarkMessages(app, { route: "personal", userId: "owner", owner, chatId, name, kind: "group", ruleEvents: async () => [],
    messages: [{ message_id: "om_ask", msg_type: "text", create_time: String(Date.now()), content: "何时验收？",
      sender: { id: "ou_wang", name: "小王", sender_type: "user" }, mentions: [{ id: owner }] }] });
  expect((await claims("om_ask").lease())?.actor).toBe("mention");
  expect(await listRuns(app, { kind: "mention" })).toHaveLength(1);
  expect(await listRuns(app, { kind: "first-look" })).toHaveLength(0);
  expect((await threadMessages(app, c.conversationId!))[0].text).toContain("何时验收");
  const tools = await handler("owner");
  expect((await callTool(tools, "notify", { title: "项目 A", body: "小王在问验收时间" })).text).toContain("别的入口");
  expect((await callTool(tools, "ask_user", { question: "项目 A 明天验收吗？", wait_seconds: 0 })).text).toContain("别的入口");
  expect(await all(app.db, "select id from notifications")).toHaveLength(0);
  expect(sent).toEqual([]);
});

it("原来等规则时整批都能回复，现在只给可答的那条出草稿，stay_quiet 只交回没告诉本人的", async () => {
  const c = await saveContext(app, watch);
  await claimMessage(app, "owner", "om_wait", waiting);
  for (const id of ["om_draft", "om_quiet"]) await claimMessage(app, "owner", id, { watchMs: 30_000, mention: true });
  await routeWatchedMessages(app, chatId, name, ["om_wait", "om_draft", "om_quiet"].map(msg));
  const rows = await threadMessages(app, c.conversationId!);
  expect((await prepareWatchBatch(app, c.conversationId!, rows)).map(m => m.meta.externalId).sort()).toEqual(["om_draft", "om_quiet"]);
  const tools = await handler("owner");
  const send = (reply_to: string) => callTool(tools, "lark_send", { reply_to, markdown: "周五验收" });
  expect((await send("om_wait")).text).toContain("别的入口");
  expect((await send("om_draft")).text).toContain("草稿");
  expect(sent).toEqual([owner]);
  expect((await callTool(tools, "stay_quiet", { reason: "已交草稿，其余不用回" })).isError).toBe(false);
  expect(await claims("om_draft").lease()).toMatchObject({ status: "done", actor: "watch" });
  expect((await claims("om_quiet").lease())?.actor).toBe("mention");
  expect((await claims("om_wait").lease())?.actor).toBe("rule");
  await messageClaims(app, { channel: "lark", messageId: "om_wait", entry: "rule", userId: "owner" }).release();
  expect((await claims("om_wait").lease())?.actor).toBe("mention");
});

it("原来规则放弃后靠整群设置让位，现在未开跑的关注接手，提醒过本人再静默也保留认领", async () => {
  const c = await saveContext(app, { ...watch, knobs: { firstLook: true } });
  await claimMessage(app, "owner", "om_wait", waiting);
  await claimMessage(app, "owner", "om_other", waiting);
  await routeWatchedMessages(app, chatId, name, ["om_wait", "om_other"].map(msg));
  expect(await listRuns(app, { kind: "first-look" })).toHaveLength(0);
  await messageClaims(app, { channel: "lark", messageId: "om_wait", entry: "rule", userId: "owner" }).release();
  const rows = await threadMessages(app, c.conversationId!);
  expect((await prepareWatchBatch(app, c.conversationId!, rows)).map(m => m.meta.externalId)).toEqual(["om_wait"]);
  const tools = await handler("owner");
  expect((await callTool(tools, "notify", { title: "验收时间", body: "小王在问验收时间", urgency: "later" })).isError).toBe(false);
  expect((await callTool(tools, "stay_quiet", { reason: "已告诉本人" })).isError).toBe(false);
  expect(await claims("om_wait").lease()).toMatchObject({ status: "done", actor: "watch" });
  expect((await claims("om_other").lease())?.actor).toBe("rule");
  expect(await all(app.db, "select message_id from handled_messages where actor='watch' and verdict='notify'")).toEqual([{ message_id: "om_wait" }]);
});

it("原来成员单独看群，现在本人的规则认领了消息，成员仍收到自己的草稿", async () => {
  await createUser(app, { id: "member", name: "小林" });
  await linkIdentity(app, "member", "lark", "ou_lin");
  await setAssist(app, { people: { member: { listen: true } } });
  await run(app.db, "insert into kv(key, value) values(?, ?)", `lark_member_cursor:member:${chatId}`, JSON.stringify({ lastTime: 0, lastIds: [] }));
  await saveContext(app, { ...watch, userId: "member" });
  const m = msg("om_member");
  expect(await watchReplyWindow(app, "owner", chatId, m, {})).toBeNull();
  await claimMessage(app, "owner", m.id, { rule: waiting.rule });
  await routeWatchedMessages(app, chatId, name, [m]);
  expect((await callTool(await handler("member"), "lark_send", { reply_to: m.id, markdown: "周五验收" })).isError).toBe(false);
  expect(sent).toEqual(["ou_lin"]);
  expect(await claims(m.id).lease()).toMatchObject({ actor: "rule", status: "waiting" });
});

it("原来按关注范围投递，现在认领也看点名、关键词、时间和批次窗口", async () => {
  await saveContext(app, { ...watch, knobs: { listen: "addressed", pattern: "验收", backlog: "off", batchMinutes: 10 } });
  const m = msg("om_project");
  const windowOf = (extra: Partial<typeof m>) => watchReplyWindow(app, "owner", chatId, { ...m, ...extra }, {});
  expect(await windowOf({})).toBe(30_000);
  expect(await windowOf({ text: "周五开会" })).toBeNull();
  expect(await windowOf({ mentions: [] })).toBeNull();
  expect(await windowOf({ time: String(Date.now() - 3600_000) })).toBeNull();
});
});
