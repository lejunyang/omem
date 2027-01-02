import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createRun, addRunEvent } from "../../../../src/kernel/agent/run/runs.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { catalogSourceChanged } from "../../../../src/context/sources/catalog.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import * as checks from "../../../../src/context/wiki/checks.ts";
import { prepareWikiReading } from "../../../../src/context/wiki/reader.ts";
import { planningBranches, planningBranchDetail, planningBranchDetails } from "../../../../src/context/wiki/planning/branches.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: "editor", name: "小林" });
  for (const id of ["manual", "shop"]) {
    await createSpace(app, { id, name: id === "manual" ? "使用指南" : "示例商城" });
    await addMember(app, id, "editor", "editor");
  }
});
afterEach(() => { vi.restoreAllMocks(); app.db.close(); });

const doc = async (uri: string, text = "第一段\n第二段") =>
  (await upsertSource(app, { spaceId: "shop", kind: "doc", uri, title: uri, text })).id;
const list = (q = {}) => planningBranches(app, "editor", "manual", "shop", q);
async function planner(kind: "wiki-plan" | "wiki-write" = "wiki-plan"): Promise<ToolContext> {
  const active = await createRun(app, { kind, userId: "editor", spaceId: "manual", title: "调查", taken: true, input: { readSpaces: ["shop"] } });
  return { app, runId: active.id, spaceId: "manual", spaces: ["manual", "shop"], userId: "editor", actor: "agent", role: "wiki-planner", tools: null };
}
const open = (ctx: ToolContext, source: string, from = 1) => callTool(ctx, "read_source", { source, from, to: from });
const coverage = (ctx: ToolContext, under: string, mode = "unread") =>
  callTool(ctx, "list_wiki_sections", { coverage: mode, source_space: "shop", under });

it("一次成功返回原文就算打开，跨轮按版本和分支续查，不把目录、请求、自报或空行当作已打开", async () => {
  const a = await doc("申请/说明.md"), b = await doc("申请/入口.md"), ctx = await planner();
  const { branches: [{ under }] } = await list();
  expect((await coverage(ctx, under)).text).toContain(a);
  await addRunEvent(app, ctx.runId!, "tool", { title: "read_source", input: { source: b }, status: "completed" });
  await open(ctx, a, 1000);
  await open({ ...ctx, role: "assistant" }, a);
  await open(await planner("wiki-write"), a);
  await open({ ...ctx, shadow: { parentRunId: null } }, b);
  expect(await list()).toMatchObject({ total: 2, opened: 0, unread: 2, changed: 0 });
  expect(await open(ctx, a)).toMatchObject({ isError: false, text: expect.stringContaining("第一段") });
  await open(ctx, a, 2);
  await run(app.db, "update runs set status='done' where id=?", ctx.runId);
  const again = await planner();
  expect(await list()).toMatchObject({ total: 2, opened: 1, unread: 1, changed: 0, cited: 0 });
  expect((await coverage(again, under)).text).not.toContain(a);
  expect((await coverage(again, under)).text).toContain(b);
  for (const readers of ["owner", ["editor", "owner"]])
    expect(await planningBranches(app, readers, "manual", "shop")).toMatchObject({ opened: 0, unread: 2 });
  expect(await planningBranches(app, "editor", "shop", "shop")).toMatchObject({ opened: 0 });
  await doc("申请/说明.md", "新流程");
  await doc("申请/新增.md");
  expect(await planningBranchDetail(app, "editor", "manual", "shop", under)).toMatchObject({ total: 3, opened: 0, unread: 2, changed: 1 });
  const changed = await coverage(again, under, "changed");
  expect(changed.text).toContain(a);
  expect(changed.text).not.toContain(b);
  expect((await coverage(again, under)).text).toContain(a);
  await open(again, a);
  expect(await list()).toMatchObject({ total: 3, opened: 1, unread: 2, changed: 0 });
  await run(app.db, "update sources set uri='归档/说明.md' where id=?", a);
  await catalogSourceChanged(app, a);
  expect((await list()).branches.find(branch => branch.title === "归档")).toMatchObject({ total: 1, opened: 0, changed: 1 });
  await setVisibility(app, a, "restricted");
  expect(await list()).toMatchObject({ total: 2, opened: 0, unread: 2, changed: 0 });
});

it("连续单层目录展开到有选择的一层，逐批核验分支、下钻及撤权，空库不生成虚拟分支", async () => {
  expect(await list()).toMatchObject({ total: 0, branches: [] });
  const a = await doc("资料/手册/售后/退货/入口.md");
  const b = await doc("资料/手册/售后/换货/入口.md");
  await doc("资料/手册/注册/入口.md");
  const first = await list({ limit: 1 });
  expect(first.branches).toHaveLength(1);
  expect(first.branches[0]).toMatchObject({ title: "售后", total: 2, hasChildren: true });
  const under = first.branches[0].under;
  const next = await list({ after: first.after });
  expect(next.branches[0]).toMatchObject({ title: "注册", total: 1, hasChildren: false });
  const detail = await list({ under });
  expect(detail.branches.map(r => r.title).sort()).toEqual(["换货", "退货"].sort());
  const batch = await planningBranchDetails(app, "editor", "manual", "shop", [under, under, next.branches[0].under, "missing"]);
  expect(batch.size).toBe(2);
  expect(batch.get(under)).toEqual(first.branches[0]);
  for (const source of [a, b]) await setVisibility(app, source, "restricted");
  await expect(list({ under })).rejects.toThrow(/可读分支/);
  await expect(list({ after: first.after })).rejects.toThrow(/重新列出/);
  expect((await planningBranchDetails(app, "editor", "manual", "shop", [...batch.keys()])).size).toBe(1);
  await expect(planningBranchDetail(app, "editor", "manual", "shop", under)).rejects.toThrow(/可读分支/);
  expect(JSON.stringify(await list())).not.toContain("售后");
});

it("只预览计划不刷新仓库索引，仍核对本次范围和所选材料", async () => {
  const id = await doc("预览/说明.md");
  const active = await createRun(app, { kind: "wiki-plan", userId: "editor", spaceId: "manual", title: "预览", taken: true,
    input: { autoWrite: false, spaces: ["manual", "shop"] } });
  const refresh = vi.spyOn(checks, "refreshCodeIndexes");
  const check = () => prepareWikiReading({ app, run: active, event() {}, signal: new AbortController().signal, output() {} },
    ["manual", "shop", "personal"], [id]);
  expect(await check()).toMatchObject({ readSpaces: ["manual", "shop"], indexes: { synced: [], notes: [expect.stringContaining("已有索引")] } });
  await setVisibility(app, id, "restricted");
  await expect(check()).rejects.toThrow(/不可读/);
  expect(refresh).not.toHaveBeenCalled();
});
