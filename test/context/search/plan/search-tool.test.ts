import { afterEach, describe, expect, it } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { now } from "../../../../src/core/util.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
/** 每一类各放一条说到“退款”的，事项放两条。 */
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.rerank.enabled = false;
  await createSpace(app, { id: "team", name: "项目甲", kind: "project" });
  await enableDefinitions(app, "team");
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", now());
  const source = (kind: "doc" | "work", uri: string, title: string, text: string) => upsertSource(app, { spaceId: "team", kind, uri, title, text });
  const item = (kind: "todo" | "line", title: string, more = {}) => upsertItem(app, undefined, { kind, title, detail: "", spaceId: "team", userId: "owner", ...more }, "user");
  const doc = await source("doc", "doc:plan", "退款方案", "小王负责退款接口");
  const made = {
    doc, def: await source("work", "work/数据/口径/系统/退款单数.md", "退款单数", "# 退款单数\n- 种类：指标\n\n按退款单号去重。"),
    page: await writePage(app, "team", "guide/refund", { meta: { title: "退款指南", summary: "退款怎么办。" }, body: "退款先查订单。" }, { commit: false }),
    memory: await remember(app, { spaceId: "team", kind: "fact", content: "退款当天到账" }),
    todo: await item("todo", "核对退款金额"), other: await item("todo", "补退款的用例"),
    line: await item("line", "退款流程改造", { detail: "三期：先改审批 [隐去](src:secret#L1) omem://spaces/out/wiki/旧资料.md" }),
  };
  const writer = { userId: "owner", by: "ingest" as const, runId: (await createRun(app, { kind: "ingest", title: "整理", spaceId: "team", userId: "owner" })).id };
  await writeProfileFact(app, { subject: "person:ou_wang", aspect: "role", text: "负责退款接口", refs: [`src:${doc.id}#L1`] }, writer);
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", runId: null, spaceId: "team", spaces: ["team", "personal"],
    tools: new Set(["search", "read_source", "read_page", "read_item", "read_profile"]) };
  const ask = (args: object = {}, patch: Partial<ToolContext> = {}) => callTool({ ...ctx, ...patch }, "search", { query: "退款", ...args });
  const text = async (args: object = {}, patch: Partial<ToolContext> = {}) => {
    const r = await ask(args, patch);
    expect(r.isError, r.text).toBe(false);
    return r.text;
  };
  /** 结果里各是什么：每条第一行开头的那个词。 */
  const kinds = async (args: object = {}, patch: Partial<ToolContext> = {}) => [...(await text(args, patch)).matchAll(/^\d+\. (?:〔[^〕]+〕)*(\S+) /gm)].map(m => m[1]);
  return { app, ctx, ask, text, kinds, item, ...made };
}

describe("search 工具按种类查", () => {
  it("不点名时各类一起查，写明每条是什么，照着编号和地址就打得开", async () => {
    const { ctx, text, kinds, doc, def, page, memory, line } = await setup();
    const all = await text();
    for (const shown of [`材料 ${doc.id} `, `口径 ${def.id} `, "页面 team/guide/refund「退款指南」", `记忆 ${memory.id}`, `工作线 ${line.id}「退款流程改造」（进行中）`, "画像 omem://spaces/team/profiles/人物/小王"])
      expect(all).toContain(shown);
    // 事项有两条，只列最贴近的一条，说清怎么看更多。
    expect((await kinds()).filter(k => k === "事项")).toHaveLength(1);
    expect(all).toContain("要看更多就在 kinds 里点名");
    expect(all).not.toMatch(/example\.com|隐去|secret|旧资料/);
    const profile = /omem:\/\/spaces\/team\/profiles\/[^\s「]+/.exec(all)![0];
    for (const [tool, args, has] of [["read_source", { source: def.id }, "按退款单号去重"], ["read_page", { page: page.slug, space: "team" }, "退款先查订单"],
      ["read_item", { item_id: line.id }, "退款流程改造"], ["read_profile", { subject: profile }, "负责退款接口"]] as const) {
      const r = await callTool(ctx, tool, args);
      expect(r.isError, r.text).toBe(false);
      expect(r.text).toContain(has);
    }
  });

  it("点了名就只给这几类，条数不再限成一条，到了上限提醒", async () => {
    const { text, kinds } = await setup();
    expect((await kinds({ kinds: ["items"] })).sort()).toEqual(["事项", "事项", "工作线"]);
    expect(await kinds({ kinds: ["lines"] })).toEqual(["工作线"]);
    expect((await kinds({ kinds: ["definitions", "memory"] })).sort()).toEqual(["口径", "记忆"]);
    expect((await kinds({ kinds: ["sources"] })).sort()).toEqual(["口径", "材料"]);
    expect(await kinds({ kinds: ["people"] })).toEqual(["画像"]);
    expect(await text({ kinds: ["items"], limit: 2 })).toContain("到了条数上限");
    expect(await text({ kinds: ["items"] })).not.toMatch(/到了条数上限|点名/);
    expect(await text({ kinds: ["cases"] })).toContain("没有命中");
  });

  it("只要这一天以后的，别的都不给", async () => {
    const { app, ask, kinds, doc, todo } = await setup();
    await run(app.db, "update search_rows set at = '2026-01-01T00:00:00.000Z' where item <> ?", todo.id);
    await run(app.db, "update sources set updated_at = '2026-01-01T00:00:00.000Z' where id = ?", doc.id);
    await run(app.db, "update chunks set at = null");
    expect(await kinds({ since: "2026-06-01" })).toEqual(["事项"]);
    expect((await ask({ since: "上周" })).text).toContain("since 填日期");
  });

  it("搜的是一个地址时不去搜，说清用哪个工具打开", async () => {
    const { ask } = await setup();
    const r = await ask({ query: "omem://spaces/team/wiki/guide/refund.md" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("read_page");
  });

  it("这一轮打不开的种类不给，点了名就说明不能查", async () => {
    const { ask, text, kinds } = await setup();
    const records = ["事项", "工作线", "画像"];
    for (const patch of [{ tools: new Set(["search"]) }, { sourceSpaces: ["team"] }, { view: { asOf: "2099-01-01T00:00:00.000Z", cache: new Map() } }] as Partial<ToolContext>[]) {
      const given = await kinds({}, patch);
      expect(given).toContain("材料");
      expect(given.filter(k => records.includes(k))).toEqual([]);
      for (const kind of ["items", "lines"]) {
        const r = await ask({ kinds: [kind] }, patch);
        expect(r.isError).toBe(true);
        expect(r.text).toContain("这一次不能查");
      }
      expect(await text({ kinds: ["people"] }, patch)).toContain("没有命中");
    }
    const only = new Set(["search", "read_profile"]);
    expect((await kinds({}, { tools: only })).filter(k => records.includes(k))).toEqual(["画像"]);
  });

  it("空间的检索方式放不开这一轮打不开的，也管得住打得开的", async () => {
    const { ctx, kinds, text } = await setup();
    const records = ["事项", "工作线", "画像"], of = async (patch: Partial<ToolContext> = {}) => [...new Set((await kinds({ limit: 40 }, patch)).filter(k => records.includes(k)))].sort();
    const save = async (plan: object) => { const r = await callTool({ ...ctx, tools: null, role: "assistant" }, "save_search_plan", { space: "team", kinds: plan, reason: "先看事项" }); expect(r.isError, r.text).toBe(false); };
    await save({ items: { weight: 2, max: 5 }, lines: { weight: 2, max: 5 }, people: { weight: 2, max: 5 } });
    expect(await of()).toEqual(["事项", "工作线", "画像"].sort());
    for (const patch of [{ tools: new Set(["search"]) }, { sourceSpaces: ["team"] }, { view: {} }] as Partial<ToolContext>[]) expect(await of(patch)).toEqual([]);
    for (const patch of [{ role: "guest" }, { commandHomeUser: null }] as Partial<ToolContext>[]) {
      expect(await of(patch)).toEqual(["工作线", "画像"].sort());
      expect(await text({ kinds: ["items"], limit: 40 }, patch)).not.toMatch(/核对退款金额|补退款/);
    }
    await save({ items: null, lines: false, people: false });
    expect(await of()).toEqual(["事项"]);
    expect(await of({ role: "guest" })).toEqual([]);
    expect(await kinds({ kinds: ["lines"] }, { role: "guest" })).toEqual(["工作线"]);
  });

  it("没有这一类就说清能写哪些，不当成没有结果", async () => {
    const { ask } = await setup();
    for (const kind of ["口径", "profiles"]) {
      const r = await ask({ kinds: [kind] });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(`没有「${kind}」这一类`);
      expect(r.text).toContain("definitions 口径");
    }
  });

  it("访客只搜得到共享空间里的工作线和画像，别的事项和个人空间里的都没有", async () => {
    const { item, kinds, text, line } = await setup();
    await item("line", "退款的私事", { spaceId: "personal" });
    for (const patch of [{ role: "guest" }, { commandHomeUser: null }] as Partial<ToolContext>[]) {
      const given = await kinds({ space: "*", limit: 40 }, patch);
      expect(given).toContain("画像");
      expect(given).not.toContain("事项");
      const lines = await text({ space: "*", kinds: ["items"] }, patch);
      expect(lines).toContain(line.id);
      expect(lines).not.toMatch(/私事|核对退款金额|补退款/);
    }
    // 说不清能读哪些空间的访客，什么都不给。
    expect((await kinds({ kinds: ["sources", "pages"] }, { role: "guest" })).length).toBeGreaterThan(0);
  });

  it("找事项另外限定了空间时照着限定的来", async () => {
    const { kinds } = await setup();
    expect(await kinds({ kinds: ["items"] }, { itemDiscoverySpaces: ["team"] })).toHaveLength(3);
    expect(await kinds({ kinds: ["items", "memory"] }, { itemDiscoverySpaces: ["personal"] })).toEqual(["记忆"]);
  });
});
