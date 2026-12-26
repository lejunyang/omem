// jobs.ts: a rule's answer replied under its triggering message (replyAt). The requests, receipts, the bot
// @names were looked up as and the target a recalled message's fallback saw are pinned in
// fixtures/rule-answer.json, including the context switch for an explicitly selected bot.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { __testHandlers, createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { withDefaultChannels } from "../../../../src/kernel/channels/points.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import "../../../../src/kernel/agent/jobs.ts";
import "../../../../src/adapters/channels/lark/hooks/sessions.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { fakeLark, matchesFixture } from "./lark-fake.ts";

let app: App;
const undo: (() => void)[] = [];
beforeEach(async () => {
  app = await testApp();
  syncModules({});
  testLarkConfig(app).bots.push({ id: "helper", appId: "cli_helper", enabled: true } as never);
  saveAgentSpec(app, { name: "topic-helper", description: "话题回复", prompt: "按材料回答" }, "user");
});
afterEach(() => {
  for (const u of undo.splice(0).reverse()) u();
  vi.restoreAllMocks();
  syncModules({});
  app.db.close();
});

function answering(text: string) {
  vi.spyOn(runner, "runRole").mockResolvedValue({ text, profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
}

/** The rule's run as the scheduler runs it (runs.ts: as every channel's default identity), or inside `within`. */
async function ruleRun(input: { replyAt: { chatId: string; messageId: string; inThread?: boolean }; bot?: string }, within?: string) {
  const job = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "规则回复", input: {
    spec: "topic-helper", task: "回复触发消息", rule: { id: "rule_demo", name: "演示规则" }, replyAt: input.replyAt,
    lark: { chats: [input.replyAt.chatId], ...(input.bot ? { bot: input.bot } : {}) },
  } });
  await run(app.db, "update runs set status='running' where id=?", job.id);
  const handle = async () => __testHandlers.get("agent")!({ app, run: await getRun(app, job.id), signal: new AbortController().signal, event() {}, output() {} });
  await (within ? withBot(within, handle) : withDefaultChannels(handle));
  return job.id;
}

function instances() {
  undo.push(registerChannel(app, larkChannelInstance(app, "main")), registerChannel(app, larkChannelInstance(app, "helper")));
}

it("规则答案回到触发消息时，按规则的机器人设置查人并保留发送记录和撤回回退位置", async () => {
  const lark = fakeLark({ bots: ["main", "helper"], gone: ["om_gone"] });
  undo.push(() => lark.stop());
  instances();
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/Guide", title: "操作说明", text: "申请后需确认\n完成后可删除" });
  answering(`结论见[操作说明](src:${doc.id}#L1-L1)，@小王 请确认。`);
  const cases = {
    mainInTopic: { replyAt: { chatId: "oc_demo", messageId: "om_trigger" } },
    mainExplicitTopic: { replyAt: { chatId: "oc_demo", messageId: "om_trigger", inThread: true } },
    mainNotInTopic: { replyAt: { chatId: "oc_demo", messageId: "om_trigger", inThread: false } },
    helperBot: { replyAt: { chatId: "oc_demo", messageId: "om_trigger" }, bot: "helper" },
    recalled: { replyAt: { chatId: "oc_demo", messageId: "om_gone" } },
    recalledHelper: { replyAt: { chatId: "oc_demo", messageId: "om_gone", inThread: false }, bot: "helper" },
  };
  const seen: Record<string, unknown> = {};
  for (const [name, input] of Object.entries(cases)) seen[name] = lark.take([await ruleRun(input)]);
  // Not how the scheduler runs it: a caller speaking as another bot, with lark.bot unset, posts as that bot.
  seen.callerHelper = lark.take([await ruleRun({ replyAt: { chatId: "oc_demo", messageId: "om_trigger" } }, "helper")]);
  matchesFixture(import.meta.dirname, "rule-answer", seen);
});

it("机器人没连上：运行失败，报的错和改动前 sendLark 没连上时相同", async () => {
  answering("结论：可以发布。");
  const failure = (input: Parameters<typeof ruleRun>[0]) => ruleRun(input).then(() => null, (e: Error & { status?: number }) => ({ message: e.message, status: e.status }));
  expect(await failure({ replyAt: { chatId: "oc_demo", messageId: "om_trigger" } }))
    .toEqual({ message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 });
  expect(await failure({ replyAt: { chatId: "oc_demo", messageId: "om_trigger" }, bot: "helper" }))
    .toEqual({ message: "飞书机器人 helper 未连接", status: 503 });
  syncModules({ modules: { disabled: ["lark"] } });
  expect(await failure({ replyAt: { chatId: "oc_demo", messageId: "om_trigger" } }))
    .toEqual({ message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 });
});
