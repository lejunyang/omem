import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { createAsk } from "../../../../src/kernel/asks/asks.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import * as util from "../../../../src/core/util.ts";
import { larkAskParts } from "../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { setupLarkBot } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkClient, setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { channelList, clearChannels, registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp, testHome, testLarkConfig } from "../../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach(stop => stop());
  clearChannels(); apps.splice(0).forEach(app => app.db.close());
  setLarkClient(null); setLarkBotClient("helper", null); vi.useRealTimers(); vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
});
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

// Requests captured from the unmodified c13919ae baseline; only ids and time are fixed.
const fixture = new URL("./fixtures/deferred-asks.json", import.meta.url);

async function patrol(app: App) {
  const job = await createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检" });
  vi.spyOn(runner, "runRole").mockResolvedValue({ text: "巡检完成。", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>);
  return __testHandlers.get("heartbeat")!({ app, run: await getRun(app, job.id), signal: new AbortController().signal, event() {}, output() {} });
}

it.each(["single", "multiple", "disconnected", "disabled"])("%s：心跳补发的卡、目标和机器人与改前一致", async mode => {
  const app = await testApp(await testHome({ modules: { disabled: mode === "disabled" ? ["lark"] : [] } })); apps.push(app);
  app.config.timezone = "Asia/Shanghai";
  testLarkConfig(app).ownerOpenId = "ou_primary";
  testLarkConfig(app).bots = [{ id: "helper", enabled: true, appId: "app-helper", ownerOpenId: "ou_helper", agent: "assistant", userId: "owner" }];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-04-01T02:00:00+08:00"));
  const serial = new Map<string, number>();
  vi.spyOn(util, "newId").mockImplementation((prefix = "") => {
    const next = (serial.get(prefix) ?? 0) + 1; serial.set(prefix, next);
    return `${prefix}example${next}`;
  });
  const requests: { bot: string; method: string; request: unknown }[] = [];
  const client = (bot: string) => ({
    request: async () => ({ bot: { open_id: `ou_bot_${bot}`, app_name: "示例机器人" } }),
    im: { message: {
      create: async (request: unknown) => { requests.push({ bot, method: "create", request }); return { code: 0, data: { message_id: `om_${requests.length}` } }; },
      reply: async (request: unknown) => { requests.push({ bot, method: "reply", request }); return { code: 0, data: { message_id: `om_${requests.length}` } }; },
      patch: async () => ({ code: 0 }),
    } },
  });
  const parts = mode === "disabled" ? undefined : larkAskParts(app, () => testLarkConfig(app).ownerOpenId);
  if (parts) stops.push(parts.unregister);
  const connected = mode === "single" || mode === "multiple";
  if (connected) {
    registerChannel(app, larkChannelInstance(app, "main", { ...parts!, notice: false }));
    const main = await setupLarkBot(app, "main", client("main")); stops.push(main.stop);
    if (mode === "multiple") {
      registerChannel(app, larkChannelInstance(app, "helper"));
      const helper = await setupLarkBot(app, "helper", client("helper")); stops.push(helper.stop);
    }
  }
  const thread = await createThread(app, { userId: "owner", channel: mode === "multiple" ? "lark:helper" : "lark", key: "oc_example", spaceId: "personal" });
  // A scheduled run makes this a background question even inside a Feishu conversation.
  const background = await createRun(app, { userId: "owner", kind: "ask", title: "后台整理", trigger: { via: "schedule" } });
  await run(app.db, "update runs set status='running' where id=?", background.id);
  const ask = await createAsk(app, { userId: "owner", runId: background.id, conversationId: thread.id, question: "采用哪个方案？", options: [{ label: "方案 A" }, { label: "方案 B" }] });
  await new Promise<void>(resolve => setImmediate(resolve));
  const deferred = async () => (await one<{ later: string | null }>(app.db, "select json_extract(context,'$.deferredUntil') later from asks where id=?", ask.id))?.later;
  if (connected) expect(await deferred()).toBe("2026-04-01T01:00:00.000Z");
  else await run(app.db, "update asks set context=json_set(coalesce(context,'{}'),'$.deferredUntil',?) where id=?", "2026-04-01T01:00:00.000Z", ask.id);
  expect(await deferred()).toBe("2026-04-01T01:00:00.000Z");
  expect(requests).toEqual([]);
  vi.setSystemTime(new Date("2026-04-01T09:00:00+08:00"));
  await Promise.all([patrol(app), patrol(app)]);
  await patrol(app);
  const actual = { requests, later: await deferred(), sent: (await one<{ sent: string | null }>(app.db, "select json_extract(context,'$.sentAt') sent from asks where id=?", ask.id))?.sent ?? null,
    interactions: await all(app.db, "select bot,allowed,status,message_id from card_interactions where purpose='ask' order by id") };
  expect(actual).toEqual(JSON.parse(readFileSync(fixture, "utf8")).cases[mode]);
  expect(requests).toHaveLength(connected ? 1 : 0);
  if (mode === "multiple") expect(channelList(app).find(inst => inst.id === "lark:helper")?.asks).toBeUndefined();
});

it("心跳按登记顺序等待各渠道，缺少可选补发方法的实例照常通过", async () => {
  const app = await testApp(await testHome({ modules: { disabled: ["lark"] } })); apps.push(app);
  const order: string[] = [];
  const instance = (id: string) => ({ id, provider: "fake", label: "示例", maxLength: 18000, caps: {}, notice: false as const,
    direct: () => null, send: async () => ({ channel: id, chatId: "room", messageId: "message" }), asks: { show: async () => false } });
  registerChannel(app, { ...instance("first"), asks: { show: async () => false, releaseDeferred: async () => {
    order.push("first:start"); await new Promise<void>(resolve => setImmediate(resolve)); order.push("first:end");
  } } });
  registerChannel(app, instance("without-release"));
  registerChannel(app, { ...instance("last"), asks: { show: async () => false, releaseDeferred: async () => { order.push("last"); } } });
  await expect(patrol(app)).resolves.toBeDefined();
  expect(order).toEqual(["first:start", "first:end", "last"]);
});
