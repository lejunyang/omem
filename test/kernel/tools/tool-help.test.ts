import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testApp } from "../../helpers.ts";
import { callTool, mcpTools, toolList, toolSchemas, type ToolContext } from "../../../src/agents/tools.ts";
import { CORE_TOOLS, DIRECT_ALL, expandTools, helpText, MERGED_TOOLS, omemSkillDir, ROLE_TOOLS, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { agentToolEnv, toolArgs } from "../../../src/agents/tool-cli.ts";
import { helpPage } from "../../../src/kernel/tools/help-pages.ts";
import { describeParams } from "../../../src/kernel/tools/shapes.ts";
import { toolCapability } from "../../../src/kernel/identity/tools.ts";
import { remember } from "../../../src/context/memory/store.ts";

const ctxFor = async (tools: string[] | null): Promise<ToolContext> => ({ app: await testApp(), runId: null, spaceId: "personal", spaces: null, tools: tools && new Set(tools), actor: "agent", userId: "owner" });

describe("omem tools offered to agents", () => {
  it("puts every tool in exactly one group, each with a reference page", () => {
    expect(expandTools(["group:improve"])).toEqual(["improve_start", "improve_round", "improve_status"]);
    expect(expandTools(["group:study"])).toEqual(["propose_directions", "trial_report", "read_ledger", "record_finding", "revise_study_finding", "queue_study_fixes", "close_direction"]);
    for (const t of expandTools(["group:study"])) expect(CORE_TOOLS).not.toContain(t);
    expect(expandTools(["group:coding"])).toContain("propose_repo_lesson");
    expect(CORE_TOOLS).not.toContain("propose_repo_lesson");
    expect(TOOL_GROUPS.find((g) => g.id === "wiki")?.tools).toContain("correct_page");
    expect(CORE_TOOLS).not.toContain("correct_page");
    expect(ROLE_TOOLS).toContain("submit_level_check");
    expect(expandTools(["group:wiki"])).not.toContain("submit_level_check");
    const names = toolList().map((t) => t.name);
    for (const name of names) expect(toolCapability(name), name).toBeTruthy();
    expect(names.filter(name => toolCapability(name) === "owner")).toEqual([]);
    expect(toolCapability("unknown_write")).toBe("owner");
    const grouped = TOOL_GROUPS.flatMap((g) => g.tools);
    expect(grouped.length).toBe(new Set(grouped).size);
    expect(names.filter((n) => !grouped.includes(n))).toEqual([]);
    expect(grouped.filter((n) => !names.includes(n))).toEqual([]);
    for (const n of CORE_TOOLS) expect(names).toContain(n);
    const dir = omemSkillDir()!;
    const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
    for (const g of TOOL_GROUPS) {
      expect(existsSync(join(dir, "references", `${g.doc}.md`))).toBe(true);
      expect(skill).toContain(`references/${g.doc}.md`);
      expect(skill).toContain(`| \`${g.id}\` |`);
      // Groups are by purpose: a profile takes the few it needs, so none grows into a catch-all.
      if (g.id !== "plugins") expect(g.tools.length, g.id).toBeLessThanOrEqual(15);
    }
  });

  it("lists core tools directly and the rest behind omem_help / omem_call", () => {
    const many = toolList().map((t) => t.name);
    const listed = mcpTools(new Set(many));
    const names = listed.map((t) => t.name);
    expect(names).toContain("search");
    expect(names).toContain("omem_call");
    expect(names).not.toContain("delegate_code");
    expect(listed.find((t) => t.name === "omem_call")!.description).toContain("delegate_code");
    // A small role gets everything it may use directly.
    const few = ["search", "read_source", "set_source_attention"];
    expect(few.length).toBeLessThanOrEqual(DIRECT_ALL);
    expect(mcpTools(new Set(few)).map((t) => t.name)).toEqual(few);
  });

  it("marks the tools that only read, which a client may run several of at once", () => {
    const listed = mcpTools(new Set(toolList().map((t) => t.name))), marked = (n: string) => listed.find((t) => t.name === n)!.annotations?.readOnlyHint;
    expect(["search", "read_source", "recall", "omem_help"].map(marked)).toEqual([true, true, true, true]);
    expect(["omem_call", "remember", "ask_user", "say"].map(marked)).toEqual([undefined, undefined, undefined, undefined]);
    // One left out would make every read after it in the same answer wait. list_ai_backends asks the backends how they are.
    expect(toolList().filter((t) => /^(?:list|read)_/.test(t.name) && t.write === undefined).map((t) => t.name)).toEqual(["list_ai_backends"]);
  });

  it("omem_call runs only what the run may use, omem_help explains it", async () => {
    const ctx = await ctxFor(["search", "recall", "list_memory_folders"]);
    await remember(ctx.app, { spaceId: "personal", kind: "fact", content: "项目 A 的发布窗口是每周二。", subject: "项目 A" });
    const ok = await callTool(ctx, "omem_call", { tool: "list_memory_folders", args: {} });
    expect(ok.isError).toBe(false);
    const denied = await callTool(ctx, "omem_call", { tool: "forget", args: { memory_id: "m_x", reason: "x" } });
    expect(denied).toMatchObject({ isError: true });
    expect((await callTool(ctx, "omem_call", { tool: "omem_call", args: {} })).isError).toBe(true);
    const help = await callTool(ctx, "omem_help", { topic: "recall" });
    expect(help.text).toContain("## recall");
    expect(help.text).toContain("参数：");
    expect((await callTool(ctx, "omem_help", { topic: "forget" })).text).toContain("本次不能用");
    const group = await callTool(ctx, "omem_help", { topic: "memory" });
    expect(group.text).toContain("supersede");
    expect(group.text).toContain("- recall：");
    expect(group.text).not.toContain("- forget：");
    const all = await callTool(ctx, "omem_help", {});
    expect(all.text).toContain("list_memory_folders");
    expect(all.text).not.toContain("delegate_code");
  });

  it("gives the part of a page that was asked for", () => {
    const all = toolSchemas(null);
    // A group's own sections, the others by name; the page's name gives all of it.
    const delegate = helpText(all, "delegate"), page = helpText(all, "agents");
    expect(delegate).toContain("\n## 并行任务板\n");
    expect(delegate).not.toContain("\n## 技能与改进\n");
    expect(delegate).toMatch(/这一页还有这几节，要看就 omem_help\(topic=节名\)：.*技能与改进/);
    expect(page).toContain("\n## 技能与改进\n");
    expect(delegate.length).toBeLessThan(page.length * 0.7);
    // One section by its name, quotes and the closing bracket left out or not.
    for (const name of ["按任务选择 AI", "「按任务选择AI」"]) expect(helpText([], name).split("\n")[0]).toBe("## 按任务选择 AI");
    expect(helpText([], "修复事项的错误关联")).toContain("repair_item_association");
    expect(helpText([], "任务选择")).toContain("按任务选择 AI");
    // With a tool's parameters, what to know before using it; the marks themselves are not shown.
    const flow = helpText(all, "flow_start,stage_reopen");
    expect(flow).toContain("## flow_start");
    expect(flow.match(/^## 流程：让一件事自己往前走$/gm)).toHaveLength(1);
    expect(flow + page).not.toContain("<!-- ");
    expect(helpText(all.filter((t) => t.name === "search"), "flow_start")).toBe("flow_start：本次不能用或没有这个工具。");
  });

  it("shows each allowed tool's parameters even when a group has the same name", () => {
    const all = toolSchemas(null);
    for (const tool of all) {
      const help = helpText(all, tool.name);
      expect(help.split("\n")[0]).toBe(`## ${tool.name}`);
      expect(help, tool.name).toContain("\n参数：\n");
    }
    const wake = helpText(all, "wake");
    expect(wake).toContain("  - preview（boolean）");
    expect(wake).toContain('omem_help(topic="唤醒")');
    expect(wake).not.toContain("## 规则");
    const group = helpText(all, "group:wake");
    expect(group).toContain("## 规则");
    expect(group).toContain("- wake：");
    expect(helpText(all, "group:delegate")).toBe(helpText(all, "delegate"));
    const limited = all.filter(t => t.name === "list_rules");
    expect(helpText(limited, "wake")).toBe(helpText(limited, "group:wake"));
    expect(helpText(limited, "group:wake")).not.toContain("- wake：");
    expect(helpText(limited, "group:wake")).not.toContain("  - preview（boolean）");
  });

  it("lists large parameters briefly where their help can be read, and in full where it cannot", async () => {
    const names = toolList().map((t) => t.name), size = (list: { name: string; inputSchema: unknown }[], n: string) => JSON.stringify(list.find((t) => t.name === n)!.inputSchema).length;
    const many = mcpTools(new Set(names)), few = mcpTools(new Set(["ask_user", "wake", "upsert_item", "search"]));
    for (const [n, half] of [["ask_user", 2_500], ["wake", 1_500], ["upsert_item", 3_000]] as const) {
      expect(size(many, n), n).toBeLessThan(half);
      expect(size(few, n), n).toBeGreaterThan(size(many, n) * 1.4);
    }
    // A text parameter keeps its kind, an object takes anything; both say what the short text says.
    const listed = (n: string) => (many.find((t) => t.name === n)!.inputSchema as { properties: Record<string, { type: string; description: string }> }).properties;
    expect(listed("upsert_item").why).toMatchObject({ type: "string", description: expect.stringContaining("新建") });
    expect(listed("wake").on_script).toMatchObject({ type: "object", description: expect.stringContaining('omem_help("wake")') });
    // Every kind of field is named there, and what each is for is in the help.
    const kinds = (n: string, p: string) => { const s = (toolSchemas(new Set([n]))[0].inputSchema as { properties: Record<string, { items: { anyOf?: unknown[]; oneOf?: unknown[] } }> }).properties[p].items; return ((s.oneOf ?? s.anyOf) as { properties: { type: { const: string } } }[]).map((k) => k.properties.type.const); };
    const help = (n: string) => helpText(toolSchemas(null), n);
    for (const k of kinds("ask_user", "fields")) { expect(listed("ask_user").fields.description).toContain(k); expect(help("ask_user")).toContain(`- type: "${k}"`); }
    for (const k of kinds("show", "components")) expect(help("show")).toContain(`- type: "${k}"`);
    expect(help("ask_user")).toContain('- type: "choice"：options: string[]，default?: string');
    // What is sent is still checked in full.
    const wrong = await callTool(await ctxFor(null), "show", { components: [{ type: "chart", labels: ["一"] }] });
    expect(wrong).toMatchObject({ isError: true });
    expect(wrong.text).toContain('omem_help("show")');
  });

  it("writes the parameters of the often used ones into the index, and only the names of the groups hardly used", async () => {
    const index = mcpTools(new Set(toolList().map((t) => t.name))).find((t) => t.name === "omem_call")!.description;
    expect(index).toContain("- metric_record(metric, points: {value, at?, dims?, note?}[])：");
    expect(index).toContain("- resolve_item_proposal(proposal_id, action: apply|reject, reason)：");
    expect(index).toContain("- delegate_code：");
    expect(index).toMatch(/（browser）：browser_tabs、/);
    expect(index).not.toContain("- browser_tabs");
    // Asked for, the group says what each does.
    expect(helpText(toolSchemas(null), "browser")).toContain("- browser_tabs：");
    // A name omem has under another says which.
    expect((await callTool(await ctxFor(null), "read_file", {})).text).toContain("read_source");
    expect(helpText(toolSchemas(null), "list_wakes")).toContain("cancel_wake");
  });

  it("marks the pages with groups and tools that exist, and no two sections alike", () => {
    const dir = omemSkillDir()!, groups = new Set(["none", ...TOOL_GROUPS.map((g) => g.id)]), names = new Set(toolList().map((t) => t.name)), titles: string[] = [];
    for (const doc of new Set(TOOL_GROUPS.map((g) => g.doc!))) {
      const sharing = new Set(TOOL_GROUPS.filter((g) => g.doc === doc).map((g) => g.id));
      for (const s of helpPage(dir, doc)!.sections) {
        titles.push(s.title);
        expect(s.groups.filter((g) => !groups.has(g) || (g !== "none" && !sharing.has(g))), `${doc} ${s.title}`).toEqual([]);
        expect(s.tools.filter((t) => !names.has(t)), `${doc} ${s.title}`).toEqual([]);
      }
    }
    expect(titles.filter((t, i) => titles.indexOf(t) !== i)).toEqual([]);
  });

  it("maps a merged tool's old name to the tool that does it now", async () => {
    const names = new Set(toolList().map((t) => t.name));
    for (const [old, m] of Object.entries(MERGED_TOOLS)) {
      expect(names.has(old), old).toBe(false);
      expect(names.has(m.into), m.into).toBe(true);
    }
    expect(expandTools(["wake_later", "continue_agent_work", "-lark_update_card", "lark_card"])).toEqual(["wake", "run_agent"]);
    const r = await callTool(await ctxFor(null), "flow_round", { item: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("flow_start");
    expect((await callTool(await ctxFor(null), "omem_help", { topic: "wake_on_message" })).text).toContain("on_message");
  });

  it("describes nested and optional parameters", () => {
    const text = describeParams({
      type: "object",
      required: ["a"],
      properties: {
        a: { type: "string", description: "必填项" },
        b: { anyOf: [{ type: "number" }, { type: "null" }], description: "可空" },
        c: { type: "array", items: { type: "object", properties: { x: { enum: ["p", "q"] } } } },
      },
    });
    expect(text).toContain("- a（string，必填）：必填项");
    expect(text).toContain("- b（number）：可空");
    expect(text).toContain("  - x（\"p\" | \"q\"）");
  });

  it("parses command-line arguments for omem tool", async () => {
    expect(toolArgs(['{"query":"退款","limit":3}'])).toEqual({ query: "退款", limit: 3 });
    expect(toolArgs(["query=退款 幂等", "limit=3", 'tags=["a"]', "raw=true"])).toEqual({ query: "退款 幂等", limit: 3, tags: ["a"], raw: true });
    expect(() => toolArgs(["oops"])).toThrow(/键=值/);
    const app = await testApp();
    const f = join(app.home, "args.json");
    writeFileSync(f, '{"kind":"fact"}');
    expect(toolArgs([], f)).toEqual({ kind: "fact" });
  });

  it("gives the agent process its token and an omem command on PATH", async () => {
    const app = await testApp();
    const env = agentToolEnv(app.home, "http://127.0.0.1:1", "ot_x");
    expect(env).toMatchObject({ OMEM_URL: "http://127.0.0.1:1", OMEM_TOKEN: "ot_x" });
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH")!;
    expect(env[pathKey].startsWith(join(app.home, "bin"))).toBe(true);
    expect(existsSync(join(app.home, "bin", process.platform === "win32" ? "omem.cmd" : "omem"))).toBe(true);
  });
});
