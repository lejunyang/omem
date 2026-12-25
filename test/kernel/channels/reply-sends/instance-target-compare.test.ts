// The Feishu instance's send for the addresses that existed before the reply-under-a-message form, the
// dedupe key and posting as the caller were added: each request, receipt, the bot @names were looked up as
// and the whole target a recalled reply carried are the ones taken before (fixtures/instance-target.json).
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import type { ChatAddress, SendMeta } from "../../../../src/kernel/channels/contract.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { fakeLark, matchesFixture } from "./lark-fake.ts";

let app: App;
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).bots.push({ id: "helper", appId: "cli_helper", enabled: true } as never);
  const message = "insert into lark_messages(message_id, chat_id, thread_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, mentions) values(?,?,?,'ou_wang','小王','user','text','在吗',?,'[]')";
  await run(app.db, message, "om_topic_old", "oc_demo", "omt_t", 1);
  await run(app.db, message, "om_topic_new", "oc_demo", "omt_t", 2);
});
afterEach(() => app.db.close());

it("已有的地址经飞书实例发出的请求和改动前逐字段相同", async () => {
  const lark = fakeLark({ bots: ["main", "helper"], gone: ["om_gone"] });
  try {
    const main = larkChannelInstance(app, "main"), helper = larkChannelInstance(app, "helper");
    const at = (chatId: string, more: Partial<ChatAddress> = {}, channel = "lark"): ChatAddress => ({ channel, chatId, kind: "group", ...more });
    const meta: SendMeta = { runId: "run_demo", conversationId: "c_demo", purpose: "answer" };
    const cases: Record<string, [typeof main, ChatAddress, SendMeta]> = {
      group: [main, at("oc_demo"), meta],
      groupNoMeta: [main, at("oc_demo"), {}],
      plain: [main, at("oc_demo"), { ...meta, plain: true }],
      person: [main, { channel: "lark", chatId: "ou_person", kind: "p2p" }, { runId: "run_demo" }],
      quoted: [main, at("oc_demo", { replyTo: "om_q" }), meta],
      topicWithReply: [main, at("oc_demo", { topicId: "omt_t", replyTo: "om_q" }), meta],
      topicLookup: [main, at("oc_demo", { topicId: "omt_t" }), { purpose: "progress" }],
      recalledQuoted: [main, at("oc_demo", { replyTo: "om_gone" }), meta],
      recalledTopic: [main, at("oc_demo", { topicId: "omt_t", replyTo: "om_gone" }), meta],
      helperGroup: [helper, at("oc_demo", {}, "lark:helper"), meta],
      helperTopic: [helper, at("oc_demo", { topicId: "omt_t", replyTo: "om_q" }, "lark:helper"), meta],
    };
    const seen: Record<string, unknown> = {};
    // Whoever the caller speaks as, an instance posts as its own bot.
    for (const caller of ["main", "helper"])
      for (const [name, [inst, to, m]] of Object.entries(cases)) {
        const ref = await withBot(caller, () => inst.send(to, "结论：@小王 请确认 [记录](src:s_demo#L1-L2)", m));
        seen[`${caller}:${name}`] = { ref, ...lark.take() };
      }
    matchesFixture(import.meta.dirname, "instance-target", seen);
    await expect(main.send(at("oc_demo", { topicId: "omt_none" }), "你好", {})).rejects.toThrow("飞书话题需要一条可回复的消息");
  } finally { lark.stop(); }
});
