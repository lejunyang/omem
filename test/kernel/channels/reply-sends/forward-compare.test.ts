// forward.ts: a rule's forward and its "back to where it was asked". Finding the target (the bot pulled
// in as the owner, the group of three made once) is untouched; only the last send changed. What Feishu got,
// with which bot and uuid, is compared with what the code produced before (fixtures/forward.json).
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { OWNER } from "../../../../src/core/users.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { forwardAction } from "../../../../src/loops/rules/forward.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import type { Rule, RuleEvent } from "../../../../src/loops/rules/types.ts";
import "../../../../src/adapters/channels/lark/hooks/sessions.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { forgetChatBots } from "../../../../src/adapters/channels/lark/identity/forward-group.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { fakeLark, matchesFixture } from "./lark-fake.ts";

let app: App;
const undo: (() => void)[] = [];
const cli: string[][] = [];
// The forwarded text carries the message's local time; the fixture was made at UTC+9.
const zone = process.env.TZ;
beforeEach(async () => {
  process.env.TZ = "Etc/GMT-9";
  undo.push(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  app = await testApp();
  rules = 0;
  syncModules({});
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).appId = "cli_bot";
  testLarkConfig(app).bots.push({ id: "helper", appId: "cli_helper", enabled: true } as never);
  setLarkCliForTests(async (args) => {
    cli.push(args);
    if (args.includes("+chat-members-list")) return { data: { bots: [{ app_id: "cli_bot", name: "omem" }] } };
    if (args.includes("+chat-create")) return { data: { chat_id: "oc_made" } };
    return {};
  });
});
afterEach(() => {
  for (const u of undo.splice(0).reverse()) u();
  setLarkCliForTests(null);
  for (const chat of ["oc_team", "oc_duty"]) forgetChatBots(chat);
  cli.length = 0;
  syncModules({});
  app.db.close();
});

const awaited = { chatId: "oc_codes", chatName: "虚拟号通知", id: "om_code", text: "验证码 4006", sender: "虚拟号通知", at: "2026-11-09T08:01:00Z" };
const event = (over: Partial<RuleEvent> = {}): RuleEvent => ({
  key: "lark:om_ask", kind: "message", at: "2026-11-09T08:00:00Z", via: "test",
  chat: { id: "oc_team", name: "项目 A 群", kind: "group" },
  sender: { id: "ou_wang", name: "小王", kind: "user" },
  message: { id: "om_ask", text: "要验证码", type: "text", mentionsOwner: false, mentionsBot: false, topicId: null, cardTitle: null },
  ...over,
});
let rules = 0;
/** A fixed id: the uuid is made from it, and the fixture keeps the uuids. */
async function rule(to: Record<string, unknown>, note = "请看"): Promise<Rule> {
  const saved = await saveRule(app, { name: "转发演示", description: "转发演示", enabled: true, conditions: { field: "chat.name", op: "contains", value: "项目" }, judge: "code",
    actions: [{ type: "forward", to, note }] } as never, "user", OWNER);
  return { ...saved, id: `rule_forward_${++rules}` };
}
const forward = async (r: Rule, e: RuleEvent, bot?: string) => {
  const go = () => forwardAction(app, r, r.actions[0] as never, e);
  return bot ? withBot(bot, go) : go();
};

it("转发和回到触发的会话：飞书收到的请求（机器人、uuid、回复位置）、记录和找目标的命令都和改动前相同", async () => {
  const lark = fakeLark({ bots: ["main", "helper"], gone: ["om_recalled"] });
  undo.push(() => lark.stop(), registerChannel(app, larkChannelInstance(app, "main")), registerChannel(app, larkChannelInstance(app, "helper")));
  await run(app.db, "insert into lark_messages(message_id, chat_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, mentions) values('om_p','oc_wang','ou_wang','小王','user','text','在吗',1,'[]')");
  const origin = await rule({ kind: "origin" }, "@小王 验证码到了");
  const toGroup = await rule({ chatId: "oc_duty", name: "值班群", kind: "group" }, "请值班同学看下 @小王");
  const toPerson = await rule({ chatId: "oc_wang", name: "小王", kind: "p2p" });
  const seen: Record<string, unknown> = {};
  for (const bot of [undefined, "helper"]) {
    const as = bot ?? "main";
    const step = async (name: string, r: Rule, e: RuleEvent) => {
      const result = await forward(r, e, bot);
      seen[`${as}:${name}`] = { result, ...lark.take(), cli: cli.splice(0).map(a => a.filter(x => x.startsWith("+") || x === "--as" || x === "user")) };
    };
    await step("originGroup", origin, event({ awaited }));
    await step("originTopic", origin, event({ awaited, message: { ...event().message!, topicId: "omt_ask" } }));
    // A retry of the same trigger carries the same uuid (Feishu posts it once).
    await step("originGroupAgain", origin, event({ awaited }));
    await step("originRecalled", origin, event({ awaited, message: { ...event().message!, id: "om_recalled" } }));
    await step("originP2p", origin, event({ awaited, chat: { id: "oc_wang", name: "小王", kind: "p2p" } }));
    await step("toGroup", toGroup, event());
    await step("toGroupAwaited", toGroup, event({ awaited }));
    await step("toPerson", toPerson, event());
  }
  matchesFixture(import.meta.dirname, "forward", seen);
});

it("机器人没连上：转发报的错和改动前 sendLark 没连上时相同，找目标照旧先做", async () => {
  const origin = await rule({ kind: "origin" });
  const toGroup = await rule({ chatId: "oc_duty", name: "值班群", kind: "group" });
  const failure = (r: Rule, e: RuleEvent, bot?: string) => forward(r, e, bot).then(() => null, (err: Error & { status?: number }) => ({ message: err.message, status: err.status }));
  const main = { message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 };
  expect(await failure(origin, event({ awaited }))).toEqual(main);
  expect(await failure(toGroup, event())).toEqual(main);
  // The main bot's instance is there, the bot the rule fired as is not connected.
  undo.push(registerChannel(app, larkChannelInstance(app, "main")));
  expect(await failure(toGroup, event(), "helper")).toEqual({ message: "飞书机器人 helper 未连接", status: 503 });
  expect(cli.filter(a => a.includes("+chat-members-list")).length).toBeGreaterThan(0);
});
