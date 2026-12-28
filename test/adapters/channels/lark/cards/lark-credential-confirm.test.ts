import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { confirmCredential } from "../../../../../src/kernel/agent/credentials/credential-confirm.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { registerLarkAsks } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { rememberPerson } from "../../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { one } from "../../../../../src/core/db.ts";
import { startServer } from "../../../../../src/app/http/server.ts";
import { createApiToken, createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { rested, testApp } from "../../../../helpers.ts";

const app = await testApp();
const openId = "ou_holder";
const dm = vi.fn(), patch = vi.fn(), ephemeral = vi.fn(), members = vi.fn(), invite = vi.fn(), cli = vi.fn();

let server: Awaited<ReturnType<typeof startServer>>;
let holderToken: string;
beforeAll(async () => {
  await createUser(app, { id: "holder", name: "持有人甲" });
  await linkIdentity(app, "holder", "lark", openId);
  await rememberPerson(app, { botOpenId: openId, cliOpenId: "ou_cli_holder", name: "持有人甲" });
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  holderToken = await createApiToken(app, "holder");
  registerLarkAsks(app, () => "ou_owner");
  setLarkClient({ im: { message: { create: dm, patch }, chatMembers: { get: members, create: invite } }, request: ephemeral });
  setLarkCliForTests(cli);
});
afterAll(async () => { await server.close(); setLarkClient(null); setLarkCliForTests(null); app.db.close(); });

async function start(source: string, group: boolean) {
  const chatId = "oc_trigger";
  const thread = await createThread(app, { userId: "owner", title: source, key: chatId + "#topic", channel: source === "网页" ? "web" : "lark",
    spaceId: "personal", settings: { group } });
  const run = await createRun(app, { userId: "owner", kind: "ask", title: "核对项目", input: { conversationId: thread.id } });
  const controller = new AbortController();
  // Joining a chat leaves the request unanswered. Give each independent card scenario its own resource.
  const waiting = confirmCredential(app, run.id, "owner", "holder", "sample:key", `project:${source}`, `sample show 'project ${source}'`, controller.signal);
  return { chatId, thread, run, controller, waiting };
}
const click = (message: string, action: string, who = openId) => handleCardAction(app, { operator: { open_id: who },
  context: { open_message_id: message }, action: { value: { action } } });

it("逐条借用显示通用审批卡，只接受持有人的批准或拒绝", async () => {
  vi.clearAllMocks();
  const id = "dm-query";
  dm.mockResolvedValue({ data: { message_id: id } });
  patch.mockResolvedValue({ code: 0 });
  const task = await createRun(app, { userId: "owner", kind: "ask", title: "核对项目" });
  const controller = new AbortController();
  const waiting = confirmCredential(app, task.id, "owner", "holder", "sample:key", "view:sample", "sample show",
    controller.signal, undefined, () => true, { argsHash: "sample", unverified: true });
  try {
    await vi.waitFor(() => expect(dm).toHaveBeenCalledTimes(1));
    const content = String(dm.mock.calls[0][0].data.content);
    expect(content).toContain("需要你批准");
    expect(content).toContain("拒绝");
    expect(content).not.toContain("需要你回答");
    expect(content).not.toContain("回答会交给");
    expect((await click(id, "approve", "ou_other")).toast.type).toBe("error");
    expect((await click(id, "approve")).card).toBeTruthy();
    expect(await waiting).toBe(true);
    await vi.waitFor(() => expect(patch).toHaveBeenCalled());
  } finally { controller.abort(); await waiting; }
});

it.each([
  { source: "在群", group: true, member: true },
  { source: "不在群", group: true, member: false },
  { source: "网页", group: false, member: false },
  { source: "私聊", group: false, member: false },
])("$source：私聊卡、只在持有人已在群里时发群卡，不主动拉人", async ({ source, group, member }) => {
  vi.clearAllMocks();
  const privateId = "dm-" + source, ephemeralId = "ephemeral-" + source;
  app.config.credentials.confirm.inviteAsOwner = true;
  dm.mockResolvedValue({ data: { message_id: privateId } });
  patch.mockResolvedValue({ code: 0 });
  members.mockResolvedValue({ data: { items: member ? [{ member_id: openId }] : [], has_more: false } });
  ephemeral.mockResolvedValue({ data: { message_id: ephemeralId } });
  const { chatId, thread, controller, waiting } = await start(source, group);
  try {
    await vi.waitFor(async () => expect(await listAsks(app, { userId: "holder", status: "pending" })).toHaveLength(1));
    const ask = (await listAsks(app, { userId: "holder", status: "pending" }))[0];
    expect(ask.question).toContain("所在会话（标题）：" + source);
    expect(ask.options.map(o => o.label)).toEqual(["这一次可以", "这次任务里都可以", "不行"]);
    expect(ask.ui?.actions ?? []).toEqual(group ? [{ text: "进入群聊", action: "credential:join" }] : []);
    await vi.waitFor(() => expect(dm).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ receive_id: openId }) })));
    expect(String(dm.mock.calls[0][0].data.content).includes("进入群聊")).toBe(group);
    if (member) await vi.waitFor(() => expect(ephemeral).toHaveBeenCalledWith(expect.objectContaining({
      url: "/open-apis/ephemeral/v1/send", data: expect.objectContaining({ chat_id: chatId, open_id: openId }) })));
    await vi.waitFor(async () => expect(await one(app.db, "select text from messages where conversation_id=? limit 1", thread.id))
      .toEqual({ text: "已请 持有人甲 确认，等对方答复。" }));
    if (group) await vi.waitFor(() => expect(members).toHaveBeenCalledTimes(1));
    else expect(members).not.toHaveBeenCalled();
    // Nobody is added to a group on their behalf, by the bot or by the owner.
    expect(invite).not.toHaveBeenCalled();
    expect(cli).not.toHaveBeenCalled();
    if (member) {
      expect((await click(ephemeralId, "ask:0", "ou_other")).toast.type).toBe("error");
      expect((await click(ephemeralId, "ask:0")).card).toBeTruthy();
    } else if (source === "网页") {
      const headers = { authorization: "Bearer " + holderToken };
      const inbox = await server.inject({ url: "/api/asks?status=pending", headers });
      expect(inbox.json()).toEqual([expect.objectContaining({ id: ask.id, userId: "holder" })]);
      const response = await server.inject({ method: "POST", url: `/api/asks/${ask.id}/answer`, headers, payload: { choice: 0 } });
      expect(response.json()).toMatchObject({ status: "answered", choice: 0 });
    } else await answerAsk(app, ask.id, { by: "holder", choice: 0 });
    expect(await waiting).toBe(true);
    await vi.waitFor(() => expect(patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: privateId } })));
    expect(ephemeral).toHaveBeenCalledTimes(+member);
  } finally { controller.abort(); await waiting; }
});

it.each([
  { case: "机器人拉进", bot: "ok", owner: false, toast: "已把你拉进群", byOwner: false },
  { case: "机器人缺权限", bot: "scope", owner: false, toast: "im:chat.members:write_only", byOwner: false },
  { case: "机器人拉不进、本人身份接手", bot: "scope", owner: true, toast: "已把你拉进群", byOwner: true },
])("持有人点进入群聊：$case", async ({ case: label, bot, owner, toast, byOwner }) => {
  vi.clearAllMocks();
  const privateId = "dm-join-" + label;
  app.config.credentials.confirm.inviteAsOwner = owner;
  dm.mockResolvedValue({ data: { message_id: privateId } });
  members.mockResolvedValue({ data: { items: [], has_more: false } });
  invite.mockImplementation(async () => {
    if (bot === "ok") return { code: 0, data: {} };
    throw Object.assign(new Error("Request failed with status code 400"), { response: { data: { code: 99991672, msg: "Access denied" } } });
  });
  cli.mockResolvedValue({ data: {} });
  const { chatId, run, controller, waiting } = await start("进群-" + label, true);
  try {
    await vi.waitFor(() => expect(dm).toHaveBeenCalledTimes(1));
    const ask = (await listAsks(app, { userId: "holder", status: "pending" }))[0];
    expect((await click(privateId, "credential:join", "ou_other")).toast.type).toBe("error");
    expect(invite).not.toHaveBeenCalled();
    const reply = await click(privateId, "credential:join");
    expect(reply.toast.content).toContain(toast);
    expect(reply.toast.type).toBe(toast === "已把你拉进群" ? "success" : "error");
    expect(invite).toHaveBeenCalledWith(expect.objectContaining({ path: { chat_id: chatId }, data: { id_list: [openId] } }));
    expect(cli).toHaveBeenCalledTimes(+byOwner);
    if (byOwner) {
      expect(cli.mock.calls[0][0]).toEqual(expect.arrayContaining([chatId, JSON.stringify({ id_list: ["ou_cli_holder"] }), "--as", "user"]));
      expect(await one(app.db, "select 1 from notifications where user_id='owner' and body like ?", "%" + ask.id + "%")).toBeTruthy();
    }
    expect(await one(app.db, "select json_extract(detail,'$.by') by_ from audit_events where action='credentials.confirm.join' and json_extract(detail,'$.askId')=?", ask.id))
      .toEqual({ by_: byOwner ? "owner" : "bot" });
    expect(await one(app.db, "select 1 from run_events where run_id=? and data like '%点了进入群聊%'", run.id)).toBeTruthy();
    // The question stays open: joining the group is not an answer.
    expect((await listAsks(app, { userId: "holder", status: "pending" })).map(a => a.id)).toContain(ask.id);
  } finally { controller.abort(); await waiting; }
});

it.each([true, false])("群卡延迟更新只使用回调 token，有 token=%s", async hasToken => {
  vi.clearAllMocks();
  const messageId = "ephemeral-late-" + hasToken;
  await recordInteraction(app, { purpose: "ask", payload: { askId: "sample", ephemeral: true }, messageId, chatId: "oc_trigger",
    conversationId: null, runId: null, allowed: [openId] });
  // Hold the decision past Feishu's response deadline to exercise the delayed update transport.
  let finish!: () => void;
  const response = new Promise<{ toast: string; card: Record<string, unknown> }>(resolve => {
    finish = () => resolve({ toast: "已处理", card: { schema: "2.0" } });
  });
  const handle = vi.spyOn(await import("../../../../../src/adapters/channels/lark/cards/lark-asks.ts"), "handleAskAction").mockReturnValueOnce(response);
  try {
    const ack = await handleCardAction(app, { operator: { open_id: openId }, context: { open_message_id: messageId },
      ...(hasToken ? { token: "fixture-callback" } : {}), action: { value: { action: "ask:0" } } });
    expect(ack.toast.type).toBe("info");
    finish();
    await rested();
    if (hasToken) expect(ephemeral).toHaveBeenCalledWith({ method: "POST", url: "/open-apis/interactive/v1/card/update",
      data: { token: "fixture-callback", open_ids: [openId], card: { schema: "2.0" } } });
    else expect(ephemeral).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  } finally { handle.mockRestore(); }
});
