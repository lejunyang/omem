import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { toolOutput } from "../../../src/kernel/agent/acp/acp.ts";
import { addRunEvent, createRun, flushRunText } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { recordCommand, recordTool } from "../../../src/loops/improve/evals/tape.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

it("read_run shows what a run did: omem's answers to permission requests, each command and its output, and what was still going at the end", async () => {
  const app = await testApp(); apps.push(app);
  const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "核验", input: {} });
  await addRunEvent(app, r.id, "status", { text: "允许操作：Run command" });
  await addRunEvent(app, r.id, "tool", { id: "t1", title: "query employee", status: "in_progress" });
  await addRunEvent(app, r.id, "tool", { id: "t1", title: "query employee", status: "completed", output: "Status: 7" });
  await addRunEvent(app, r.id, "tool", { id: "t2", title: "duty plan get", status: "in_progress" });
  await addRunEvent(app, r.id, "tool", { id: "t3", title: "mcp.omem.omem_call", status: "in_progress", input: { server: "omem", tool: "omem_call", arguments: { tool: "list_items", args: {} } } });
  await addRunEvent(app, r.id, "tool", { id: "t3", title: "mcp.omem.omem_call", status: "completed", output: "共 2 件" });
  await addRunEvent(app, r.id, "text", { text: "账号查询仍在等命令执行许可" });
  await flushRunText(app, r.id);
  await run(app.db, "update runs set status = 'done' where id = ?", r.id);
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
  const text = (await callTool(ctx, "read_run", { run_id: r.id })).text;
  expect(text).toContain("宿主允许操作：Run command（omem 当场回答");
  expect(text).toContain("query employee：完成");
  expect(text).toContain("输出末尾：Status: 7");
  expect(text).toContain("duty plan get：运行结束时还没跑完");
  expect(text).toContain("mcp.omem.omem_call → list_items：完成");
  expect(text).toContain("#3 list_items {} · 记录的输出：共 2 件");
});

it("keeps the end of what a finished command printed", () => {
  expect(toolOutput([{ type: "content", content: { type: "text", text: "hi" } }], undefined)).toBe("hi");
  expect(toolOutput([], { stdout: "out" })).toBe("out");
  expect(toolOutput(undefined, "x".repeat(5000))).toHaveLength(3001);
});


it("read_run prefers tape previews and reads one recorded call by number, with output pagination", async () => {
  const app = await testApp(); apps.push(app);
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "排查导出" });
  await addRunEvent(app, r.id, "tool", { id: "t1", title: "demo-cli exports", kind: "execute", status: "failed", output: "…旧事件只剩末尾" });
  recordTool(app, r.id, "demo_query", { service: "svc.export.api", region: "region-a" }, { text: "API_HEAD" + "x".repeat(20_000) + "API_TAIL", isError: false }, 22, false);
  recordCommand(app, r.id, { command: "demo-cli", args: ["exports", "--since", "20m"], code: 7, stdout: "EXPORT_LIMIT", stderr: "too many rows" });
  for (let i = 0; i < 9; i++) recordTool(app, r.id, "list_items", { limit: i + 1 }, { text: "共 2 件", isError: false }, 1, false);
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent" })))!;
  const read = async (args: Record<string, unknown> = {}) => (await callTool(ctx, "read_run", { run_id: `run:${r.id}`, ...args })).text;
  const summary = await read();
  expect(summary).toContain("#1 demo_query {\"service\":\"svc.export.api\",\"region\":\"region-a\"} · 结果开头：API_HEAD");
  expect(summary).not.toContain("API_TAIL");
  expect(summary).toContain("#2 $ demo-cli exports --since 20m（退出码 7） · 结果开头：EXPORT_LIMIT / too many rows");
  // The event the tape did not match comes after the recorded calls, marked as event-only.
  expect(summary).toContain("#12 $ demo-cli exports（失败） · 记录的输出：…旧事件只剩末尾");
  for (let i = 0; i < 12; i++) recordTool(app, r.id, "list_items", { page: i }, { text: "更多", isError: false }, 1, false);
  expect(await read()).toContain("续列用 calls_from=21");
  expect(await read({ calls_from: 21 })).toContain("#21 list_items");
  const detail = await read({ call: 1 });
  expect(detail).toContain("API_HEAD");
  expect(detail).toContain("call_offset=16000");
  expect(await read({ call: 1, call_offset: 16_000 })).toContain("API_TAIL");
  expect(await read({ call: 2 })).toContain("EXPORT_LIMIT\n\n错误输出：\ntoo many rows");
  expect(await read({ call: 2 })).not.toContain("旧事件只剩末尾");
  expect(await read({ call: 99 })).toContain("没有调用 #99");
});

it("members who can read their run do not receive raw inputs and outputs from its tape", async () => {
  const app = await testApp(); apps.push(app);
  const user = await createUser(app, { name: "小林", role: "member" } as never);
  const r = await createRun(app, { kind: "ask", userId: user.id, title: "查导出" });
  const scratch = join(app.runsDir, r.id, "scratch");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "private-name.csv"), "RAW_RESULT");
  recordTool(app, r.id, "demo_query", { service: "svc.export.api" }, { text: "RAW_RESULT", isError: false }, 1, false);
  const ctx = (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: user.id })))!;
  const result = await callTool(ctx, "read_run", { run_id: r.id });
  expect(result.isError).toBe(false);
  expect(result.text).toContain("CSV 1 份");
  expect(result.text).not.toMatch(/private-name|demo_query|RAW_RESULT|svc\.export\.api/);
  expect((await callTool({ ...ctx, commandHomeUser: null }, "read_run", { run: r.id })).text).not.toContain("CSV 1 份");
  // Asked for one call: the run's own result, and that the call is not theirs to see.
  const one = await callTool(ctx, "read_run", { run_id: r.id, call: 1 });
  expect(one).toMatchObject({ isError: false, text: expect.stringContaining("单次调用的内容只有本人能看") });
  expect(one.text).toContain(`运行 ${r.id}`);
  expect(one.text).not.toMatch(/demo_query|RAW_RESULT|svc\.export\.api/);
});
