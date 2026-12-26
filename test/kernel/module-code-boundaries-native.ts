// Keep production's native ESM initialization order; Vitest's transform changes it.
import "../../src/main.ts";
import assert from "node:assert/strict";
import { callTool, toolList, type ToolContext } from "../../src/agents/tools.ts";
import { prepareRun } from "../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, type Run } from "../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../src/kernel/agent/session/threads.ts";
import { saveAgentSpec } from "../../src/kernel/agent/prompt/specs.ts";
import { startHandling } from "../../src/loops/mentions/mentions.ts";
import { registerMentionChannel, type MentionChannel, type MentionMessage } from "../../src/loops/mentions/channel.ts";
import { handlers } from "../../src/kernel/runs/handlers.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { all } from "../../src/core/db.ts";
import { testApp } from "../helpers.ts";

const app = await testApp();
app.baseUrl = "http://127.0.0.1:4317";
const design = saveAgentSpec(app, { name: "design-reader", description: "读取设计", prompt: "读取材料", status: "active", tools: ["group:read", "group:uidesign-proto", "group:uidesign-fix"] }, "user");
const coding = ["uidesign_fix", "uidesign_proto_promote"];
const errors: string[] = [];
const message: MentionMessage = { id: "message-a", sender: "小王", senderId: "sender-a", atMs: Date.now(), text: "退款如何处理？", topicId: null, quoted: null, sourceId: null, ref: null };
const channel: MentionChannel = {
  id: "test-cold-start", label: "测试消息", messages: () => [message], inChat: () => true, spaceOf: () => "personal", ownerSeen: async () => false,
  takenElsewhere: () => false, ruleKey: id => `test-cold-start:${id}`, talkAround: () => "", senderLine: () => "小王", handedLines: () => [], ownerConversation: () => null, readHint: "读取材料",
};
registerMentionChannel(channel);
async function checkRun(r: Run, handler: string, state: string) {
  const scope = r.input.assistantScope as { denyTools: string[] } | undefined;
  const prepared = await prepareRun(app, {
    actor: handler === "assistant" ? { role: "assistant" } : { spec: design }, spaceId: "personal", runId: r.id,
    denyTools: [...(scope?.denyTools ?? []), ...((r.input.denyTools as string[] | undefined) ?? [])],
  });
  assert(prepared.tools.has("read_source"));
  for (const tool of coding) if (prepared.tools.has(tool)) errors.push(`${state} ${r.title} 漏拦 ${tool}`);
}
try {
  for (const off of [false, true, false]) {
    syncModules({ modules: { disabled: off ? ["coding"] : [] } });
    for (const kind of ["code", "review", "req-split"]) assert.equal(handlers.has(kind), !off, kind);
    for (const tool of ["delegate_code", "code_ci", "code_workspace"]) {
      assert.equal(toolList().some(t => t.name === tool && t.module === "coding"), !off, tool);
    }
    assert(toolList().some(t => t.name === "req_tree"));
  }
  for (const [state, disabled] of [["开启", []], ["关闭", ["uidesign"]], ["重开", []]] as const) {
    syncModules({ modules: { disabled: [...disabled] } });
    for (const handler of ["assistant", "design-reader"]) {
      const from = await createRun(app, { userId: "owner", kind: "mention", spaceId: "personal", title: "有人提问", input: {} });
      const handling = await startHandling(app, channel, from, { chatId: "chat-a", chatName: "项目 A", chatKind: "group", topicId: null, messageIds: [message.id] }, [message],
        { action: "handle", handler, what: "退款口径", urgency: "normal", canProgress: true, reason: "查材料即可回复", by: "设置" }, null);
      await checkRun(await getRun(app, handling.id), handler, state);
    }
    const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const lender = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "读取设计", input: { conversationId: thread.id } });
    const ctx: ToolContext = { app, runId: lender.id, spaceId: "personal", spaces: null, userId: "owner", actor: "agent", tools: new Set(toolList().map(t => t.name)) };
    for (const tool of [...coding, "uidesign_proto_handoff"]) {
      const result = await callTool(ctx, "run_agent", { name: "design-reader", task: "读取设计", extra_tools: [tool] });
      const expected = disabled.length ? `没有工具 ${tool}` : `${tool} 不能借给别的 Agent`;
      if (!result.isError || !result.text.includes(expected)) errors.push(`${state} 借工具漏拦 ${tool}：${result.text}`);
    }
    assert.equal((await all(app.db, "select id from runs where parent_id = ?", lender.id)).length, 0);
    const parent = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "规则处理", input: { spec: "assistant", rule: { id: "rule-a", name: "读取设计" } } });
    const result = await callTool({ ...ctx, runId: parent.id }, "run_agent", { name: "design-reader", task: "读取设计材料" });
    assert.equal(result.isError, false, result.text);
    const children = await all<{ id: string }>(app.db, "select id from runs where parent_id = ?", parent.id);
    assert.equal(children.length, 1);
    await checkRun(await getRun(app, children[0].id), "design-reader", state);
  }
  assert.deepEqual(errors, []);
  console.log("三条路径的模块标记均生效");
} finally { app.db.close(); }
