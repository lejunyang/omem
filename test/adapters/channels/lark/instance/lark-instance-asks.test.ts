import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { createProgressAsk } from "../../../../../src/context/items/members/member-progress.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { deliverToThread } from "../../../../../src/kernel/agent/session/inbox.ts";
import { answerAsk, createAsk, getAsk, lapseAsk, LARK_SUGGESTION_FALLBACK_MS, reviseAsk, showSuggestions } from "../../../../../src/kernel/asks/asks.ts";
import { inQuietHours, notify, notificationCardOf } from "../../../../../src/kernel/asks/notify.ts";
import { setSelfAssist } from "../../../../../src/kernel/identity/member-assist.ts";
import { channelOf, clearChannels } from "../../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { startLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { releaseDeferredAsks } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { onLarkSent, setLarkBotClient, setMentionResolver, setReplyFallback } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import * as larkSend from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

const sdk = vi.hoisted(() => ({ clients: new Map<string, unknown>(), fail: false }));
vi.mock("@larksuiteoapi/node-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@larksuiteoapi/node-sdk")>(),
  Client: class { constructor(opts: { appId: string }) { return sdk.clients.get(opts.appId) as never; } },
  WSClient: class { close() {} async start() { if (sdk.fail) throw new Error("演示连接失败"); } },
}));

type Request = { method: string; args: any };
function fakeClient(bot: string, requests: Request[]) {
  const record = async (method: string, args: any) => {
    requests.push({ method, args });
    return { code: 0, data: { message_id: `om_${bot}_${requests.length}`, chat_id: "oc_demo" } };
  };
  const handlers: Record<string, (...args: any[]) => Promise<unknown>> = {
    request: async () => ({ bot: { open_id: `ou_${bot}`, app_name: "演示机器人" } }),
    "im.message.create": args => record("create", args),
    "im.message.reply": args => record("reply", args),
    "im.message.patch": args => record("patch", args),
  };
  // The same empty-success SDK fixture as lark-instance.test.ts; no platform calls leave the test.
  const at = (path: string): any => new Proxy(function () {}, {
    get: (_t, key) => typeof key !== "string" || key === "then" ? undefined : at(path ? `${path}.${key}` : key),
    apply: (_t, _this, args) => (handlers[path] ?? (async () => ({ code: 0, data: {} })))(...args),
  });
  return at("");
}

let app: Awaited<ReturnType<typeof testApp>>;
let requests: Request[];
let extraRequests: Request[];
let restoreChannels: () => void;
const stops: (() => void)[] = [];
const sent = () => requests.filter(r => r.method === "create" || r.method === "reply");
const patched = () => requests.filter(r => r.method === "patch");
const start = async (bot = "main") => { const connection = await startLarkBot(app, bot); stops.push(connection.stop); return connection; };
const ask = (question = "项目 A 选哪个方案？") => createAsk(app, {
  userId: "owner", runId: null, question, options: [{ label: "方案 A" }, { label: "方案 B" }],
});
const viewRun = async () => {
  const thread = await createThread(app, { userId: "owner", channel: "lark", key: "oc_demo", spaceId: "personal" });
  const task = await createRun(app, { userId: "owner", kind: "ask", title: "项目 A", input: { conversationId: thread.id } });
  await run(app.db, "insert into ui_views(id,run_id,conversation_id,user_id,title,components,created_at) values(?,?,?,?,?,?,?)",
    `view_${task.id}`, task.id, thread.id, "owner", "项目 A 的结果", JSON.stringify([{ type: "markdown", text: "检查完成" }]), new Date().toISOString());
  return task.id;
};

beforeEach(async () => {
  restoreChannels = clearChannels();
  app = await testApp(); requests = []; extraRequests = [];
  app.config.timezone = "Asia/Shanghai";
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  testLarkConfig(app).appId = "cli_demo"; testLarkConfig(app).ownerOpenId = "ou_owner";
  testLarkConfig(app).bots = [{ id: "extra", appId: "cli_extra", agent: "assistant", enabled: true, ownerOpenId: "ou_extra_owner" }];
  sdk.clients.set("cli_demo", fakeClient("main", requests)); sdk.clients.set("cli_extra", fakeClient("extra", extraRequests)); sdk.fail = false;
  vi.stubEnv(testLarkConfig(app).appSecretEnv, "demo-secret"); vi.stubEnv("OMEM_LARK_APP_SECRET_EXTRA", "demo-secret");
  setLarkCliForTests(async () => ({ data: {} }));
  // Capture the existing five-minute deferred notification timer, without waiting in real time.
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-04-01T10:00:00+08:00"));
});
afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  syncModules({ modules: { disabled: [] } });
  clearChannels(); restoreChannels(); vi.clearAllTimers(); vi.useRealTimers();
  setLarkBotClient("main", null); setLarkBotClient("extra", null);
  onLarkSent(null); setMentionResolver(null); setReplyFallback(null); setLarkCliForTests(null);
  vi.unstubAllEnvs(); sdk.clients.clear(); app.db.close();
});

it("真实启动只给主实例接上提问、展示和通知，建议回退仍为 60 秒", async () => {
  await start(); await start("extra");
  const main = channelOf(app, "lark")!; const extra = channelOf(app, "lark:extra")!;
  expect(main.asks?.show).toBeTypeOf("function"); expect(main.view).toBeTypeOf("function"); expect(main.notice).toBeTypeOf("function");
  expect(main.suggestionFallbackMs).toBe(LARK_SUGGESTION_FALLBACK_MS);
  expect(extra.asks).toBeUndefined(); expect(extra.view).toBeUndefined(); expect(extra.notice).toBe(false);
  await ask();
  const n = await notify(app, { userId: "owner", title: "需要确认", body: "项目 A 检查完成", urgency: "urgent", plain: true });
  await expect.poll(() => sent().length).toBe(2);
  expect(sent().every(r => r.args.data.msg_type === "interactive")).toBe(true);
  expect(sent().filter(r => r.args.data.content.includes("opt_0"))).toHaveLength(1);
  expect((await notificationCardOf(app, n.id))?.messageId).toMatch(/^om_main_/);
  expect(extraRequests).toHaveLength(0);
});

it("表单提问发一张卡，修订、回答和失效只更新原卡", async () => {
  await start();
  const form = await createAsk(app, { userId: "owner", runId: null, question: "项目 A 的负责人？", ui: { fields: [{ id: "person", type: "text", label: "负责人", required: true }] } });
  await expect.poll(() => sent().length).toBe(1);
  expect(sent()[0].args.data.content).toContain("f_person");
  await reviseAsk(app, form.id, "项目 A 的负责人和备份？");
  expect(patched()).toHaveLength(1); expect(patched()[0].args.data.content).toContain("负责人和备份");
  await answerAsk(app, form.id, { value: { person: "小林" }, by: "owner", viaMessage: true });
  await expect.poll(() => patched().length).toBe(2);
  expect((await getAsk(app, form.id)).status).toBe("answered");
  const second = await ask("项目 A 还要继续？");
  await expect.poll(() => sent().length).toBe(2);
  await lapseAsk(app, second.id, "已结束");
  await expect.poll(() => patched().length).toBe(3);
  expect((await getAsk(app, second.id)).status).toBe("cancelled");
  expect(patched().map(r => r.args.path.message_id)).toEqual(["om_main_1", "om_main_1", "om_main_4"]);
});

it("deliverTo 仍覆盖会话，command-gate 已有审批卡时不另发卡", async () => {
  await start();
  const thread = await createThread(app, { userId: "owner", channel: "lark", key: "oc_original", spaceId: "personal" });
  await createAsk(app, { userId: "owner", runId: null, conversationId: thread.id, question: "项目 A 选哪个方案？", context: { deliverTo: { channel: "lark", chatId: "oc_target", kind: "group" } } });
  await expect.poll(() => sent().length).toBe(1);
  expect(sent()[0].args.data.receive_id).toBe("oc_target");
  const held = await createAsk(app, { userId: "owner", runId: null, question: "批准项目 A 的命令？", kind: "approval", context: { handler: "command-gate", lark: { id: "card_demo" } } });
  await expect.poll(async () => (await getAsk(app, held.id)).shownAt).not.toBeNull();
  expect(sent()).toHaveLength(1);
});

it("团队线按成员时段选好的私聊卡直接由主机器人发出，手动进展提问仍按全局时段补发", async () => {
  app.config.notify.quietStart = 22; app.config.notify.quietEnd = 9;
  app.config.work.teamLines.ask = "group-and-private";
  vi.setSystemTime(new Date("2026-04-01T08:00:00+08:00"));
  const member = await createUser(app, { name: "小林", id: "member" });
  await linkIdentity(app, member.id, "lark", "ou_member");
  await setSelfAssist(app, member.id, { quietStart: 22, quietEnd: 7 });
  expect(await inQuietHours(app, new Date(), member.id)).toBe(false);
  await start(); await start("extra");
  await createProgressAsk(app, "item_group", member.id, "已经在群里问过了", { teamLineId: "line_a", noCard: true });
  await createProgressAsk(app, "item_a", member.id, "联调现在到哪了？", { teamLineId: "line_a" });
  await createProgressAsk(app, "item_b", member.id, "评审通过了吗？", { askedBy: "owner", toName: member.name });
  await expect.poll(() => sent().length).toBe(1);
  expect(sent()[0].args).toMatchObject({ params: { receive_id_type: "open_id" }, data: {
    receive_id: "ou_member", msg_type: "interactive", content: expect.stringContaining("联调现在到哪了？"),
  } });
  expect(sent()[0].args.data.content).toContain("现在说不了");
  vi.setSystemTime(new Date("2026-04-01T09:00:00+08:00"));
  await releaseDeferredAsks(app);
  expect(sent()).toHaveLength(2);
  expect(sent()[1].args.data.content).toContain("评审通过了吗？");
  expect(extraRequests).toEqual([]);
});

it("夜间提问由生产登记补发一次，已回答或失效的卡不补发", async () => {
  app.config.notify.quietStart = 22; app.config.notify.quietEnd = 9;
  vi.setSystemTime(new Date("2026-04-01T02:00:00+08:00"));
  await start();
  const waiting = await ask(); const answered = await ask("项目 A 要继续？"); const lapsed = await ask("项目 A 要重试？");
  expect(await one(app.db, "select json_extract(context,'$.deferredUntil') later from asks where id=?", waiting.id)).toEqual({ later: "2026-04-01T01:00:00.000Z" });
  expect(sent()).toHaveLength(0);
  await answerAsk(app, answered.id, { text: "不用", by: "owner" }); await lapseAsk(app, lapsed.id, "已结束");
  vi.setSystemTime(new Date("2026-04-01T09:00:00+08:00"));
  await Promise.all([releaseDeferredAsks(app), releaseDeferredAsks(app)]); await releaseDeferredAsks(app);
  expect(sent()).toHaveLength(1);
  expect(await one(app.db, "select json_extract(context,'$.deferredUntil') later, json_extract(context,'$.sentAt') sent from asks where id=?", waiting.id)).toEqual({ later: null, sent: "2026-04-01T01:00:00.000Z" });
});

it("停用模块或停止主实例后延后提问静默保留，重新启动后只补发一次", async () => {
  app.config.notify.quietStart = 22; app.config.notify.quietEnd = 9;
  vi.setSystemTime(new Date("2026-04-01T02:00:00+08:00"));
  const connection = await start();
  const waiting = await ask();
  const deferred = () => one(app.db, "select json_extract(context,'$.deferredUntil') later from asks where id=?", waiting.id);
  expect(await deferred()).toEqual({ later: "2026-04-01T01:00:00.000Z" });
  connection.stop(); connection.stop();
  expect(channelOf(app, "lark")).toBeNull();
  vi.setSystemTime(new Date("2026-04-01T09:00:00+08:00"));
  const send = vi.spyOn(larkSend, "sendLark");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await releaseDeferredAsks(app); await releaseDeferredAsks(app);
    expect(send).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(sent()).toHaveLength(0);
    expect((await getAsk(app, waiting.id)).status).toBe("pending");
    expect(await deferred()).toEqual({ later: "2026-04-01T01:00:00.000Z" });
    await start();
    app.config.modules.disabled = ["lark"]; syncModules(app.config);
    await releaseDeferredAsks(app); await releaseDeferredAsks(app);
    expect(send).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(sent()).toHaveLength(0);
    expect(await deferred()).toEqual({ later: "2026-04-01T01:00:00.000Z" });
    app.config.modules.disabled = []; syncModules(app.config);
    await releaseDeferredAsks(app); await releaseDeferredAsks(app);
    expect(send).toHaveBeenCalledTimes(1); expect(warn).not.toHaveBeenCalled(); expect(sent()).toHaveLength(1);
    expect(await deferred()).toEqual({ later: null });
  } finally { send.mockRestore(); warn.mockRestore(); }
});

it("show 的展示块在真实会话出口发一张卡", async () => {
  await start();
  const task = await viewRun();
  await showSuggestions(app, task); await showSuggestions(app, task);
  expect(sent()).toHaveLength(1); expect(sent()[0].args.data.msg_type).toBe("interactive");
  expect(sent()[0].args.data.content).toContain("项目 A 的结果");
  expect(sent()[0].args.data.content).toContain("检查完成");
});

it.each(["setup", "connection"])("%s 启动失败后延后提问静默保留，成功启动后补发一次", async failure => {
  app.config.notify.quietStart = 22; app.config.notify.quietEnd = 9;
  vi.setSystemTime(new Date("2026-04-01T02:00:00+08:00"));
  const connection = await start(); const waiting = await ask(); connection.stop();
  const event = failure === "setup" ? vi.spyOn(app.events, "on").mockImplementationOnce(() => { throw new Error("演示设置失败"); }) : undefined;
  sdk.fail = failure === "connection";
  try { await expect(start()).rejects.toThrow(failure === "setup" ? "演示设置失败" : "演示连接失败"); }
  finally { event?.mockRestore(); sdk.fail = false; }
  expect(channelOf(app, "lark")).toBeNull();
  vi.setSystemTime(new Date("2026-04-01T09:00:00+08:00"));
  const send = vi.spyOn(larkSend, "sendLark"); const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await releaseDeferredAsks(app); await releaseDeferredAsks(app);
    expect(send).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(sent()).toHaveLength(0);
    expect((await getAsk(app, waiting.id)).status).toBe("pending");
    expect(await one(app.db, "select json_extract(context,'$.deferredUntil') later from asks where id=?", waiting.id)).toEqual({ later: "2026-04-01T01:00:00.000Z" });
    await start(); await releaseDeferredAsks(app); await releaseDeferredAsks(app);
    expect(send).toHaveBeenCalledTimes(1); expect(warn).not.toHaveBeenCalled(); expect(sent()).toHaveLength(1);
  } finally { send.mockRestore(); warn.mockRestore(); }
});

it("替换通知更新原卡，额外机器人不再发一份", async () => {
  await start(); await start("extra");
  const first = await notify(app, { userId: "owner", title: "项目 A", body: "等待检查", urgency: "urgent", plain: true });
  await expect.poll(() => notificationCardOf(app, first.id)).not.toBeNull();
  const second = await notify(app, { userId: "owner", title: "项目 A", body: "检查完成", urgency: "urgent", plain: true, replaces: first.id });
  await expect.poll(() => patched().length).toBe(1);
  expect(sent()).toHaveLength(1); expect(patched()[0].args.path.message_id).toBe("om_main_1");
  expect((await notificationCardOf(app, second.id))?.messageId).toBe((await notificationCardOf(app, first.id))?.messageId);
  expect(extraRequests).toHaveLength(0);
});

it("夜间 later 通知保留五分钟补发路径且只补发一次", async () => {
  app.config.notify.quietStart = 22; app.config.notify.quietEnd = 9;
  app.config.notify.laterTimes = [];
  vi.setSystemTime(new Date("2026-04-01T02:00:00+08:00"));
  await start();
  const n = await notify(app, { userId: "owner", title: "项目 A", body: "早上检查结果", urgency: "later", plain: true });
  await expect.poll(async () => (await one<{ deferred: number | null }>(app.db, "select json_extract(context,'$.deferred') deferred from notifications where id=?", n.id))?.deferred).toBe(1);
  expect(sent()).toHaveLength(0);
  vi.setSystemTime(new Date("2026-04-01T09:00:00+08:00"));
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await expect.poll(() => sent().length).toBe(1);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(sent()).toHaveLength(1); expect((await notificationCardOf(app, n.id))?.messageId).toBe("om_main_1");
});

it("停止飞书时实例与三项出口一起撤掉，重新启动后只登记一次", async () => {
  const connection = await start();
  const old = await ask(); await expect.poll(() => sent().length).toBe(1);
  connection.stop(); connection.stop(); app.config.modules.disabled = ["lark"];
  expect(channelOf(app, "lark")).toBeNull();
  const snapshot = requests.length;
  await reviseAsk(app, old.id, "停止后的项目 A"); await answerAsk(app, old.id, { text: "完成", by: "owner" });
  await ask("停止后的新问题"); await showSuggestions(app, await viewRun());
  const n = await notify(app, { userId: "owner", title: "停止后的通知", body: "项目 A", urgency: "urgent", plain: true });
  await new Promise(resolve => setImmediate(resolve));
  expect(requests).toHaveLength(snapshot); expect(await notificationCardOf(app, n.id)).toBeNull();
  app.config.modules.disabled = []; await start(); await ask("重启后的项目 A");
  await expect.poll(() => sent().length).toBe(2);
});

it("实例接管卡片后，会话后续结果仍带 larkMessageId", async () => {
  await start();
  const thread = await createThread(app, { userId: "owner", channel: "lark", key: "oc_demo", spaceId: "personal" });
  await deliverToThread(app, thread.id, "项目 A 的检查完成");
  expect(sent()).toHaveLength(1);
  const row = (await one<{ meta: string }>(app.db, "select meta from messages where conversation_id=? order by rowid desc limit 1", thread.id))!;
  expect(JSON.parse(row.meta).larkMessageId).toBe("om_main_1");
});

it("连接失败时撤销实例带的三项出口", async () => {
  sdk.fail = true; await expect(start()).rejects.toThrow("演示连接失败");
  expect(channelOf(app, "lark")).toBeNull();
  await ask(); const n = await notify(app, { userId: "owner", title: "连接失败后", body: "项目 A", urgency: "urgent", plain: true });
  await new Promise(resolve => setImmediate(resolve));
  expect(requests).toHaveLength(0); expect(await notificationCardOf(app, n.id)).toBeNull();
});
