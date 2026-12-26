import { expect, it } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { now } from "../../../../src/core/util.ts";
import { sourceLink } from "../../../../src/kernel/agent/command-gate/requests.ts";
import { commandCard } from "../../../../src/adapters/channels/lark/cards/renderers/command-cards.ts";
import { testApp } from "../../../helpers.ts";

const conversation = (app: Awaited<ReturnType<typeof testApp>>, id: string, channel: string, external: string | null) =>
  run(app.db, "insert into conversations(id, space_id, channel, external_id, created_at, updated_at) values(?, 'personal', ?, ?, ?, ?)", id, channel, external, now(), now());
const message = (app: Awaited<ReturnType<typeof testApp>>, id: string, conv: string, meta: object) =>
  run(app.db, "insert into messages(id, conversation_id, role, text, meta, created_at) values(?, ?, 'user', '问题', ?, ?)", id, conv, JSON.stringify(meta), now());
const runRow = (app: Awaited<ReturnType<typeof testApp>>, id: string, input: object, parent: string | null = null) =>
  run(app.db, "insert into runs(id,kind,space_id,status,title,input,parent_id,created_at) values(?, 'ask', 'personal', 'running', '替小王查日志', ?, ?, ?)", id, JSON.stringify(input), parent, now());

it("an approval card links the Feishu message the run answers, else its omem conversation, else the run", async () => {
  const app = await testApp();
  await conversation(app, "c_topic", "lark", "oc_team#omt_topic");
  await message(app, "msg_lark", "c_topic", { externalId: "om_question" });
  await message(app, "msg_wake", "c_topic", {});
  await runRow(app, "r_ask", { conversationId: "c_topic", messageIds: ["msg_lark"] });
  // A message in a topic without a known position opens the topic.
  const topic = "https://applink.feishu.cn/client/chat/open?openChatId=oc_team&openThreadId=omt_topic";
  expect(await sourceLink(app, "r_ask")).toBe(topic);
  await run(app.db, "update messages set meta = ? where id = 'msg_lark'", JSON.stringify({ externalId: "om_question", larkPosition: 42 }));
  expect(await sourceLink(app, "r_ask")).toBe("https://applink.feishu.cn/client/chat/open?openChatId=oc_team&position=42");
  // A wake answers a message omem wrote itself: the parent's question is where it started.
  await runRow(app, "r_wake", { conversationId: "c_topic", messageIds: ["msg_wake"], wake: true }, "r_ask");
  expect(await sourceLink(app, "r_wake")).toBe("https://applink.feishu.cn/client/chat/open?openChatId=oc_team&position=42");

  await conversation(app, "c_web", "web", null);
  await message(app, "msg_web", "c_web", {});
  await runRow(app, "r_web", { conversationId: "c_web", messageIds: ["msg_web"] });
  expect(await sourceLink(app, "r_web")).toMatch(/#\/ask\/c_web$/);
  await runRow(app, "r_bare", {});
  expect(await sourceLink(app, "r_bare")).toMatch(/#\/runs\/r_bare$/);

  const card = JSON.stringify(await commandCard(app, { command: "demo-cli", args: [], shown: ["auth", "status"], cwd: "/w", rule: -1, ruleId: "guest/x/demo-cli",
    approverName: "本人", approverWhy: "规则指定的审批人", expiresAt: now() } as never, "r_ask"));
  expect(card).toContain("openChatId=oc_team&position=42");
});
