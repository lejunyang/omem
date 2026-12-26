import { afterEach, expect, it } from "vitest";
import { rested, testApp, testLarkConfig, until } from "../../../../helpers.ts";
import type { App } from "../../../../../src/core/app.ts";
import { run } from "../../../../../src/core/db.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { withinChannel } from "../../../../../src/kernel/channels/points.ts";
import { channelOf, registerChannel } from "../../../../../src/kernel/channels/registry.ts";
import "../../../../../src/adapters/channels/lark/hooks/sessions.ts";
import { larkChannelInstance } from "../../../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkBotClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { startReplyProgress } from "../../../../../src/adapters/channels/lark/cards/lark-progress.ts";
import { finishCot, setCotSdk } from "../../../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { showThinking } from "../../../../../src/adapters/channels/lark/cards/lark-agent-cot.ts";

afterEach(() => { setCotSdk(null); setLarkBotClient("main", null); setLarkBotClient("helper", null); });
const settle = () => new Promise(r => setTimeout(r, 150));
const topic = { chatId: "oc_demo", topicId: "omt_demo", lastMessageId: "om_trigger" };

async function running(app: App) {
  const job = await createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", title: "演示进度" });
  await run(app.db, "update runs set status='running' where id=?", job.id);
  return job.id;
}

// jobs.ts, a separated turn in a Feishu topic: its progress before (the Feishu calls themselves) and now (the instance).
async function before(app: App, channel: string, own: boolean) {
  const runId = await running(app);
  await withinChannel(channel, async () => {
    const progress = await startReplyProgress(app, { chatId: topic.chatId, messageId: topic.lastMessageId, inThread: true }, runId, { bubble: showThinking(app, own), fallbackCard: false });
    await settle();
    finishCot(app, runId, true); await progress.close();
  });
  return runId;
}
async function now(app: App, channel: string, own: boolean) {
  const runId = await running(app);
  await withinChannel(channel, async () => {
    const progress = await channelOf(app, channel)?.progress?.({ channel, chatId: topic.chatId, kind: "group", topicId: topic.topicId, replyTo: topic.lastMessageId }, runId, { reply: { answersOwner: own } });
    await settle();
    await progress?.close(true);
  });
  return runId;
}

it.each([["lark", true], ["lark", false], ["lark:helper", true]] as const)("分开话题的回复进度：%s、回答本人=%s 时经实例和原来直接调用的飞书请求相同", async (channel, own) => {
  const app = await testApp();
  app.config.agents.progress.thinking = "own";
  testLarkConfig(app).bots.push({ id: "helper", appId: "cli_helper", enabled: true } as never);
  const requests: { bot: string; kind: string; args: unknown }[] = [];
  const client = (bot: string) => ({ im: { messageReaction: {
    create: async (args: unknown) => { requests.push({ bot, kind: "reaction", args }); return { code: 0, data: { reaction_id: "reaction-demo" } }; },
    delete: async (args: unknown) => { requests.push({ bot, kind: "unreact", args }); return { code: 0 }; },
  } } });
  setLarkBotClient("main", client("main") as never);
  setLarkBotClient("helper", client("helper") as never);
  setCotSdk({ request: async (req: { method: string; url: string; data?: unknown }) => {
    requests.push({ bot: "cot", kind: `${req.method} ${req.url}`, args: req.data });
    return { code: 0, data: { cot_id: "cot_demo", message_id: "om_cot" } };
  } } as never);
  const stops = [registerChannel(app, larkChannelInstance(app, "main")), registerChannel(app, larkChannelInstance(app, "helper"))];
  const taken = async (runId: string) => {
    await settle();
    if (own) expect(await until(() => requests.some(r => r.bot === "cot" && JSON.stringify(r.args).includes("RUN_FINISHED")))).toBe(true);
    await rested();
    return JSON.parse(JSON.stringify(requests.splice(0)).replaceAll(runId, "RUN").replace(/"timestamp":\d+/g, '"timestamp":0'));
  };
  try {
    const old = await taken(await before(app, channel, own));
    const changed = await taken(await now(app, channel, own));
    expect(changed).toEqual(old);
    expect(changed.filter((r: { kind: string }) => r.kind === "reaction").map((r: { bot: string }) => r.bot)).toEqual([channel === "lark" ? "main" : "helper"]);
    expect(changed.some((r: { bot: string }) => r.bot === "cot")).toBe(own);
  } finally { for (const stop of stops) stop(); app.db.close(); }
});
