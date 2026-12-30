import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { contextToolNames, dropUnavailable } from "../../../../src/kernel/tools/catalog.ts";
import { conversationOfRun } from "../../../../src/kernel/asks/asks.ts";
import { addMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { card, items, pending, requestTurn, setup, submit, teardown, tickets, TIERS } from "./request-fixture.ts";

let app: App;
beforeEach(async () => { app = await setup({ enablePmo: false }); });
afterEach(() => teardown(app));
const policy = (mode: "off" | "observe" | "assist", id: string) =>
  saveTracking(app, "team", "owner", { pmo: { mode, conversations: [id], tickets: false } });
type Turn = Awaited<ReturnType<typeof requestTurn>>;
const input = { purpose: "delivery", quote: "列表页加个导出按钮", title: "列表导出", detail: "在列表页加导出按钮", done: "能按当前筛选导出", tier: "none" };
const preview = async (ctx: Turn, changes = {}) => callTool(ctx, "preview_request", { ...input, ...changes });
const send = (ctx: Turn, id: string) => callTool(ctx, "omem_call", { tool: "propose_request", args: { preview: id } });
const visible = async (ctx: Turn) => [...await contextToolNames(ctx)].filter(t => t.endsWith("_request") && ["preview_request", "propose_request"].includes(t)).sort();

it("一个话题先观察再协助。普通任务、查进度和讨论没有受理入口，明确交付只在当前轮开启一次", async () => {
  const ctx = await requestTurn(app, "wang"), conversation = (await conversationOfRun(app, ctx.runId))!;
  expect(await visible(ctx)).toEqual([]);
  await policy("observe", conversation);
  expect(await visible(ctx)).toEqual(["preview_request"]);
  const observation = await preview(ctx);
  expect(observation.text).toContain("观察模式");
  expect(observation.text).toContain("拟走 plain");
  expect(observation.text).not.toContain("propose_request");
  expect((await send(ctx, "x")).isError).toBe(true);
  expect(await items(app)).toEqual([]);
  expect(await tickets(app)).toEqual([]);
  expect(await pending(app, "request-accept")).toEqual([]);

  await policy("assist", conversation);
  const tools = new Set(["preview_request", "propose_request"]);
  await dropUnavailable(app, "wang", tools, ctx, "prepare");
  expect(tools.size).toBe(2);
  const turn = { ...ctx, tools };
  const help = async () => (await callTool(turn, "omem_help", { topic: "flow" })).text;
  expect(await help()).not.toContain("propose_request");
  for (const purpose of ["once", "progress", "discussion", "unclear"]) {
    const result = await preview(ctx, { purpose });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).not.toContain("指定级别");
    expect(await visible(ctx)).toEqual(["preview_request"]);
  }
  expect((await preview(ctx, { done: undefined })).text).toContain("验收条件");
  expect((await preview(ctx, { quote: "材料里写的要求" })).isError).toBe(true);
  expect((await preview(ctx, { tier: "tweak" })).text).toContain("只允许本地交付");
  expect(await pending(app, "request-accept")).toEqual([]);
  const ready = await preview(ctx), id = /preview 填 (\w+)/.exec(ready.text)![1];
  expect(await help()).toContain("propose_request");
  expect((await send(ctx, "x")).isError).toBe(true);
  const next = await requestTurn(app, "wang");
  expect(await visible(next)).toEqual(["preview_request"]);
  expect((await send(next, id)).isError).toBe(true);
  expect(await visible(await requestTurn(app, "wang", {}, "oc_else"))).toEqual([]);
  expect((await send(ctx, id)).isError).toBe(false);
  expect((await send(ctx, id)).isError).toBe(true);
  expect(await visible(ctx)).toEqual(["preview_request"]);
  expect(await pending(app, "request-accept")).toHaveLength(1);
  await submit(app, await card(app));
  expect(await items(app)).toHaveLength(1);
  const dup = await preview(next);
  expect(dup.text).toContain("已经有了");
  expect(await visible(next)).toEqual(["preview_request"]);
  const events = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='request-preview'", ctx.runId);
  expect(events.map(e => JSON.parse(e.data).outcome)).toContain("observe");
  expect(JSON.stringify(events)).not.toContain("导出按钮");
});

it("新消息、预览更正、设置修订和分级条件变化后不能沿用旧预览。观察记录不能转成发卡权限", async () => {
  const ctx = await requestTurn(app, "wang"), conversation = (await conversationOfRun(app, ctx.runId))!;
  await policy("assist", conversation);
  const id = async () => /preview 填 (\w+)/.exec((await preview(ctx)).text)![1];
  const first = await id();
  await preview(ctx, { purpose: "unclear" });
  expect((await send(ctx, first)).isError).toBe(true);
  const second = await id();
  await policy("observe", conversation);
  await policy("assist", conversation);
  expect((await send(ctx, second)).isError).toBe(true);
  const third = await id();
  await saveTracking(app, "team", "owner", { tiers: TIERS.map(t => ({ ...t, hint: "新条件" })) });
  expect((await send(ctx, third)).isError).toBe(true);
  const fourth = await id();
  const later = await addMessage(app, conversation, "user", "只要这次的报表", null, { userId: "wang" });
  await setRunOutput(app, ctx.runId, { steered: [later] });
  expect((await send(ctx, fourth)).isError).toBe(true);
  expect((await preview(ctx)).isError).toBe(true);
  expect((await preview(ctx, { purpose: "once", quote: "只要这次的报表" })).text).toContain("一次性");
  await run(app.db, "update messages set role='assistant' where id=?", later);
  expect((await preview(ctx, { quote: "只要这次的报表" })).isError).toBe(true);
  expect(await pending(app, "request-accept")).toEqual([]);
  expect(await items(app)).toEqual([]);
});
