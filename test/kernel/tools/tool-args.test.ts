import { afterEach, describe, expect, it, vi } from "vitest";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { meant } from "../../../src/kernel/tools/tool-args.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken, type ToolContext } from "../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { judgeTools } from "../../../src/kernel/base/diagnostics/health.ts";
import { isHostBug, noteToolBug, recentToolBugs, resetToolBugsForTests, takeToolBugWindow, TOOL_BUGS_BAD } from "../../../src/kernel/base/diagnostics/tool-bugs.ts";
import { HttpError } from "../../../src/core/util.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { testApp } from "../../helpers.ts";

async function owner() {
  const app = await testApp();
  const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
  return { app, ctx };
}

afterEach(() => {
  resetToolBugsForTests();
  setLarkCliForTests(null);
  vi.restoreAllMocks();
});

describe("a tool's argument names", () => {
  it("guesses the name a misspelt one meant", () => {
    expect(meant("from_line", ["source", "from", "to", "space"])).toBe("from");
    expect(meant("conversation_id", ["conversation", "limit", "before"])).toBe("conversation");
    expect(meant("id", ["item_id"])).toBe("item_id");
    expect(meant("note", ["mode", "current", "extend_minutes", "summary"])).toBeNull();
  });

  it("refuses a misspelt name instead of running without it, and names the right one", async () => {
    const { ctx } = await owner();
    const thread = await createThread(ctx.app, { spaceId: "personal", channel: "web", userId: "owner" });
    const conv = await callTool(ctx, "read_conversation", { conversation_id: thread.id });
    expect(conv).toMatchObject({ isError: true });
    expect(conv.text).toContain("conversation_id（应为 conversation）");
    const lines = await callTool(ctx, "read_source", { source: "s_none", from_line: 1, to_line: 2 });
    expect(lines.isError).toBe(true);
    expect(lines.text).toContain("from_line（应为 from）");
    expect(lines.text).toContain("to_line（应为 to）");
  });

  it("says in Chinese what is missing or too long, and mentions a name it does not know", async () => {
    const { ctx } = await owner();
    const missing = await callTool(ctx, "read_conversation", {});
    expect(missing.text).toBe("参数错误：缺少必填参数 conversation");
    const long = await callTool(ctx, "lark_write", { command: ["sheets", "+cells-set"], summary: "x".repeat(600), notes: "?" });
    expect(long.isError).toBe(true);
    expect(long.text).toContain("summary 太长：最多 500 个字，请缩短后重交");
    expect(long.text).toContain("lark_write 没有参数 notes");
  });

  it("runs with a stray name it cannot place, and says it was left out", async () => {
    const { ctx } = await owner();
    const thread = await createThread(ctx.app, { spaceId: "personal", channel: "web", userId: "owner" });
    const r = await callTool(ctx, "read_conversation", { conversation: thread.id, verbose: true });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("忽略了不认识的参数。read_conversation 没有参数 verbose。它的参数：conversation、limit、before");
  });

  it("points a tool omem does not have at a near one", async () => {
    const { ctx } = await owner();
    const r = await callTool(ctx, "read_items", { item_id: "i_x" });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("工具 read_items 不可用：omem 没有这个工具，是不是 read_item？");
  });
});

describe("omem's own faults in tools", () => {
  it("tells a fault from a refusal", () => {
    expect(isHostBug(new TypeError("Provided value cannot be bound to SQLite parameter 1."))).toBe(true);
    expect(isHostBug(Object.assign(new Error("no such column: x"), { code: "ERR_SQLITE_ERROR" }))).toBe(true);
    expect(isHostBug(new HttpError(400, "不能读取该事项"))).toBe(false);
    expect(isHostBug(new Error("飞书 CLI：没有权限"))).toBe(false);
  });

  it("counts a tool that throws one, and the owner hears once the same fault repeats within the hour", async () => {
    const { app, ctx } = await owner();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A fault in a real handler: the table read_item reads is gone.
    const item = await upsertItem(app, undefined, { title: "核对退款", spaceId: "personal" }, "user");
    app.db.exec("drop table item_events");
    const out = await callTool(ctx, "read_item", { item_id: item.id });
    expect(out).toMatchObject({ isError: true });
    expect(recentToolBugs()[0]).toMatchObject({ tool: "read_item", n: 1 });
    // The judging, with faults noted directly.
    const now = Date.now();
    for (let i = 0; i < TOOL_BUGS_BAD; i++) await noteToolBug(app, "read_run", new TypeError(`Provided value cannot be bound to SQLite parameter ${i + 1}.`), `r_${i}`, now);
    const v = judgeTools(now);
    expect(v).toMatchObject({ kind: "tool", bad: true, title: "omem 的工具在出错" });
    expect(v.body).toContain(`read_run 最近一小时出错 ${TOOL_BUGS_BAD} 次（${TOOL_BUGS_BAD} 次运行）`);
    expect(takeToolBugWindow().get("read_run")).toBe(TOOL_BUGS_BAD);
    // The stack goes to the error log once per fault and hour: read_item's, and one of read_run's.
    expect(console.error).toHaveBeenCalledTimes(2);
    // An hour later it is over.
    expect(judgeTools(now + 3600_000 + 1).bad).toBe(false);
  });
});

describe("tools that gave agents trouble", () => {
  it("lark_read gives a command's --help as plain text", async () => {
    const { app } = await owner();
    const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const run = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "读表格", input: { conversationId: thread.id } });
    const ctx = { ...(await toolContextForToken(app, issueToolToken({ userId: "owner", runId: run.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: null })))!, runId: run.id };
    setLarkCliForTests(async (args) => (args.includes("--help") ? "Usage:\n  lark-cli sheets [command]\n\nAvailable Commands:\n  +cells-get" : { ok: true }));
    const r = await callTool(ctx, "lark_read", { command: ["sheets", "--help"] });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toContain("Available Commands");
  });

  it("read_item names the flows that would suit an item with none running, not their whole definitions", async () => {
    const { app, ctx } = await owner();
    await saveFlow(app, "id: demo\nname: 示例流程\nstages:\n  - id: check\n    name: 核验\n    note: 核验材料后再交付。\n    by: wait\n    gate: confirm\n", "owner");
    const item = await upsertItem(app, undefined, { title: "核对退款", spaceId: "personal" }, "user");
    const flow = JSON.parse((await callTool(ctx, "read_item", { item_id: item.id })).text).flow;
    expect(flow).toEqual({ running: null, suits: [{ id: "demo", name: "示例流程" }], more: expect.stringContaining("list_flows") });
  });
});
