import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { answerAsk, createAsk, lapseAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { testApp } from "../../helpers.ts";

it("keeps the run's saved displays, interim messages and choices, with private responses only for the recipient", async () => {
  const app = await testApp();
  const userId = (await createUser(app, { id: "lin", name: "小林" })).id;
  const spaceId = personalSpaceId(userId);
  const conversationId = (await createThread(app, { spaceId, channel: "web", userId })).id;
  const turn = async () => (await createRun(app, { kind: "ask", title: "上线计划", userId, spaceId, input: { conversationId } })).id;
  const runId = await turn();
  const other = await turn();
  const ctx = (await toolContextForToken(app, issueToolToken({ userId, runId, spaceId, spaces: [spaceId], tools: null, actor: "agent" })))!;
  const view = [{ type: "markdown" as const, text: "预计两天" }];
  expect((await callTool(ctx, "show", { components: [{ type: "metric" }] })).isError).toBe(true);
  await callTool(ctx, "show", { title: "计划", components: view });
  await callTool({ ...ctx, runId: other }, "show", { title: "另一轮", components: view });
  const options = [{ label: "先灰度", message: "先放量到 10%，观察两天" }, { label: "全量" }];
  await callTool(ctx, "suggest_next", { question: "怎么上线？", options });
  const suggestion = (await listAsks(app, { runId }))[0];
  const form = await createAsk(app, { runId, userId, question: "定时间", ui: { view, fields: [
    { type: "choice", id: "day", label: "日期", options: ["周一", "周二"], required: true },
  ] } });
  const approval = await createAsk(app, { runId, userId, kind: "approval", question: "是否允许？", args: { key: "private" } });
  await createAsk(app, { runId, userId, question: "只作通知", context: { notificationOnly: true } });
  await createAsk(app, { runId: other, userId, question: "另一轮的问题" });
  const interim = "初步核对完成。".repeat(80);
  await addMessage(app, conversationId, "assistant", "无关进展", null, { interim: true, runId: other });
  await addMessage(app, conversationId, "assistant", interim, null, { interim: true, runId });
  await setRunOutput(app, runId, { said: { count: 1 } });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const url = `/api/runs/${runId}`;
    const headers = { authorization: `Bearer ${await createApiToken(app, userId, "test")}` };
    const reply = async () => (await server.inject({ url, headers })).json().context.reply;
    const before = await reply();
    expect(before.views).toMatchObject([{ title: "计划", components: view }]);
    expect(before.interim).toMatchObject([{ text: interim }]);
    expect(before.asks).toHaveLength(3);
    expect(before.asks).toContainEqual(expect.objectContaining({ id: suggestion.id, status: "pending", options }));
    expect(before.asks).toContainEqual(expect.objectContaining({ id: form.id, fields: expect.stringContaining("周一 / 周二"), view }));
    expect(JSON.stringify(before)).not.toContain("private");
    await answerAsk(app, suggestion.id, { by: userId, choice: 0, text: "周二开始", viaMessage: true });
    await lapseAsk(app, form.id, "计划改期");
    await answerAsk(app, approval.id, { by: userId, approved: false, viaMessage: true });
    expect((await reply()).asks).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "answered", options, choice: 0, answer: "先灰度：周二开始" }),
      expect.objectContaining({ status: "cancelled", lapsed: "计划改期" }),
      expect.objectContaining({ status: "answered", approved: false }),
    ]));
    const reader = (await server.inject({ url })).json().context.reply;
    expect(reader.views).toEqual(before.views);
    expect(reader.asks).toEqual([{ kind: "suggestion", question: "怎么上线？", options }]);
    expect((await server.inject({ url: url + "?after=0", headers })).json().context.reply).toBeUndefined();
  } finally {
    await server.close();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});
