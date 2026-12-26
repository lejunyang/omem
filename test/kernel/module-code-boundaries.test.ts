import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../src/core/app.ts";
import { execFileSync } from "node:child_process";
import * as runner from "../../src/kernel/agent/run/runner.ts";
import { callTool, toolContextForToken, toolList, type ToolContext } from "../../src/agents/tools.ts";
import { createRun, getRun, __testHandlers as handlers, type Run, type RunContext } from "../../src/kernel/agent/run/runs.ts";
import "../../src/kernel/agent/jobs.ts";
import { saveAgentSpec } from "../../src/kernel/agent/prompt/specs.ts";
import { startHandling } from "../../src/loops/mentions/mentions.ts";
import { registerMentionChannel, type MentionChannel, type MentionMessage } from "../../src/loops/mentions/channel.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { all } from "../../src/core/db.ts";
import { testApp } from "../helpers.ts";

const codingTools = ["uidesign_fix", "uidesign_proto_promote"];
const seen: { runId: string; tools: Set<string>; refused: boolean[] }[] = [];
// Replace only the Agent execution; run preparation and tool authorization remain real.
vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
  const prepared = await runner.prepareRun(app, { ...input, actor: input.spec ? { spec: input.spec } : { role: input.role } });
  const ctx = (await toolContextForToken(app, prepared.token))!;
  const refused = [];
  for (const tool of codingTools) refused.push((await callTool(ctx, tool, {})).isError);
  seen.push({ runId: input.runId!, tools: ctx.tools!, refused });
  if (ctx.tools!.has("mention_result")) await callTool(ctx, "mention_result", { point: "已查到处理口径", body: "按订单状态处理退款。" });
  return { text: "已查到处理口径", stopReason: "end_turn", profileId: prepared.profile.id, agent: "fake", ai: { profile: prepared.profile.id } };
});

const owner = (app: App, runId: string): ToolContext => ({ app, runId, spaceId: "personal", spaces: null, userId: "owner", actor: "agent", tools: new Set(toolList().map(t => t.name)) });
const execute = (app: App, r: Run) => handlers.get("agent")!({ app, run: r, signal: new AbortController().signal, event: () => {}, output: () => {} } satisfies RunContext);
const message: MentionMessage = { id: "message-a", sender: "小王", senderId: "sender-a", atMs: Date.now(), text: "退款如何处理？", topicId: null, quoted: null, sourceId: null, ref: null };
const channel: MentionChannel = {
  id: "test-coding-boundary", label: "测试消息", messages: () => [message], inChat: () => true, spaceOf: () => "personal", ownerSeen: async () => false,
  takenElsewhere: () => false, ruleKey: id => `test-coding-boundary:${id}`, talkAround: () => "", senderLine: () => "小王", handedLines: () => [], ownerConversation: () => null, readHint: "读取材料",
};
registerMentionChannel(channel);

describe("模块同步后的编码启动边界", () => {
  afterEach(() => { seen.length = 0; syncModules({ modules: { disabled: [] } }); });

  it("原生 ESM 冷启动后三条路径均使用最新的模块标记", () => {
    expect(execFileSync(process.execPath, ["test/kernel/module-code-boundaries-native.ts"], { encoding: "utf8", windowsHide: true }).trim()).toBe("三条路径的模块标记均生效");
  });

  it.each(["assistant", "design-reader"])("有人找你交给 %s：开启、关闭、重开均不能启动设计编码", async handler => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:4317";
    saveAgentSpec(app, { name: "design-reader", description: "读取设计材料", prompt: "读取材料", status: "active", tools: ["group:read", "group:uidesign-proto", "group:uidesign-fix"] }, "user");
    try {
      for (const disabled of [[], ["uidesign"], []]) {
        syncModules({ modules: { disabled } });
        const from = await createRun(app, { userId: "owner", kind: "mention", spaceId: "personal", title: "有人提问", input: {} });
        const handling = await startHandling(app, channel, from, { chatId: "chat-a", chatName: "项目 A", chatKind: "group", topicId: null, messageIds: [message.id] }, [message],
          { action: "handle", handler, what: "退款口径", urgency: "normal", canProgress: true, reason: "查材料即可回复", by: "设置" }, null);
        await execute(app, await getRun(app, handling.id));
        expect(seen.at(-1)!.runId).toBe(handling.id);
        expect(seen.at(-1)!.tools.has("read_source")).toBe(true);
        for (const tool of codingTools) expect(seen.at(-1)!.tools.has(tool)).toBe(false);
        expect(seen.at(-1)!.refused).toEqual([true, true]);
      }
    } finally { app.db.close(); }
  });

  it("run_agent 借工具：开启、关闭、重开均拒绝两个设计编码工具和角色交结果工具", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:4317";
    try {
      const parent = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "读取设计", input: {} });
      for (const disabled of [[], ["uidesign"], []]) {
        syncModules({ modules: { disabled } });
        for (const tool of [...codingTools, "uidesign_proto_handoff"]) {
          const result = await callTool(owner(app, parent.id), "run_agent", { name: "assistant", task: "读取设计", extra_tools: [tool] });
          expect(result.isError).toBe(true);
          expect(result.text).toContain(disabled.length ? `没有工具 ${tool}` : `${tool} 不能借给别的 Agent`);
        }
        expect(await all(app.db, "select id from runs where parent_id = ?", parent.id)).toHaveLength(0);
      }
    } finally { app.db.close(); }
  });

  it("规则 run_agent 交给设计档案：开启、关闭、重开均不能启动设计编码", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:4317";
    saveAgentSpec(app, { name: "design-reader", description: "读取设计材料", prompt: "读取材料", status: "active", tools: ["group:read", "group:uidesign-proto", "group:uidesign-fix"] }, "user");
    try {
      for (const disabled of [[], ["uidesign"], []]) {
        syncModules({ modules: { disabled } });
        const parent = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "规则处理", input: { spec: "assistant", rule: { id: "rule-a", name: "读取设计" } } });
        const result = await callTool(owner(app, parent.id), "run_agent", { name: "design-reader", task: "读取设计材料" });
        expect(result.isError).toBe(false);
        const child = (await all<{ id: string }>(app.db, "select id from runs where parent_id = ?", parent.id))[0];
        await execute(app, await getRun(app, child.id));
        expect(seen.at(-1)!.runId).toBe(child.id);
        expect(seen.at(-1)!.tools.has("read_source")).toBe(true);
        for (const tool of codingTools) expect(seen.at(-1)!.tools.has(tool)).toBe(false);
        expect(seen.at(-1)!.refused).toEqual([true, true]);
      }
    } finally { app.db.close(); }
  });
});
