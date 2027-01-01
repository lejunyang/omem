import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { one } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { deleteSource, getSource, upsertSource } from "../../../src/context/sources/store.ts";
import { workBase, writeWorkFile } from "../../../src/context/sources/work.ts";
import { filesForRun, readProduct } from "../../../src/context/sources/products/read.ts";
import { enableDefinitions, testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const spaceId = "shop";
const ctx = (runId: string | null = null, tools: Set<string> | null = null): ToolContext =>
  ({ app, actor: "agent", userId: "owner", runId, spaces: [spaceId], spaceId, tools });
const audience = (readers = ["owner"]) => ({ app, spaces: [spaceId], readers });
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: spaceId, name: "商城" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, spaceId, "lin", "reader");
});
afterEach(() => { vi.useRealTimers(); syncModules({}); app.db.close(); });

const job = async () => (await createRun(app, { userId: "owner", kind: "agent", spaceId, title: "统计支付单", input: {} })).id;
const ref = (r: { id: string; revision: string }) => ({ source: "src:" + r.id, revision: r.revision });
const path = "报告/上月退款.md", content = "第二批待补";
const metric = "数据/口径/订单系统/退款.md", detail = "数据/查数/第一批.md";
const initial = async () => {
  const runId = await job();
  const file = await writeWorkFile(app, { spaceId, path: detail, text: "单号和金额", process: true, runId });
  await enableDefinitions(app, spaceId);
  const definition = await writeWorkFile(app, { spaceId, path: metric, text: "# 退款申请\n## 是什么\n每笔申请" });
  const product = {
    mode: "start" as const, question: "有几笔退款已到账？", scope: "按退款单号去重", as_of: "2026-12-01", definitions: [ref(definition)],
    batches: [{ id: "第一批", state: "done" as const, rows: 3, file: ref(file) },
      { id: "第二批", state: "failed" as const }, { id: "第三批", state: "done" as const, rows: 0 }],
  };
  const saved = await callTool(ctx(runId), "write_file", { space: spaceId, path, content, product });
  expect(saved.isError, saved.text).toBe(false);
  const source = /src:[\w-]+/.exec(saved.text)![0];
  const base = /工作文件修订 (w\w+)/.exec(saved.text)![1];
  const read = async (c = ctx()) => {
    const view = await callTool(c, "read_source", { source, product: true });
    expect(view.isError, view.text).toBe(false);
    return JSON.parse(view.text);
  };
  const before = await getSource(app, source.slice(4));
  return { file, definition, product, source, base, runId, before, read };
};

it("报告改写摘要后保留第一次产出。反查原运行能找到报告和过程文件，失败不算零，只有汇总不冒充还有明细", async () => {
  const { source, base, runId, read, file } = await initial();
  const next = await job();
  const edit = await callTool(ctx(next), "write_file", { space: spaceId, path, content: "已核实第一、三批。第二批待补。", base });
  expect(edit.isError, edit.text).toBe(false);
  const got = await read();
  expect(got).toMatchObject({ source, firstRun: "run:" + runId, lastRun: "run:" + next,
    result: { planned: 3, done: 2, currentFiles: 1, complete: false, missing: ["第二批"], definitionsChanged: false } });
  expect(got.revision).not.toBe(base);
  expect(got.result.batches).toMatchObject([
    { state: "done", rows: 3, file: { ...ref(file), state: "current" } },
    { state: "failed" }, { state: "done", rows: 0, file: { state: "summary" } },
  ]);
  expect(got.result.batches[1]).not.toHaveProperty("rows");
  const opened = await callTool(ctx(), "read_source", { source });
  expect(opened.text).toContain("记录完成 2/3 批");
  expect(opened.text).toContain("首次产出 run:" + runId);
  const original = await callTool(ctx(), "read_run", { run: runId });
  expect(original.text).toContain(source);
  expect(original.text).toContain("src:" + file.id);
  expect(original.text).not.toContain("单号和金额");
  expect((await callTool(ctx(), "read_run", { run: next, files_from: 0 })).text).toContain(source);
  expect((await callTool(ctx(), "read_run", { run: next, files_from: 0, call: 1 })).isError).toBe(true);
  expect((await read(ctx(null, new Set(["read_source"])))).firstRun).toBeUndefined();
});

it("补批同样检查基准，只改批次也换修订。不能重做已完成、混入新范围或把失败计数", async () => {
  const { source, base, before, read } = await initial();
  const next = await job();
  const edit = (product: unknown, revision = base) => callTool(ctx(next), "write_file", { space: spaceId, path, content, base: revision, product });
  const fill = { mode: "continue", batches: [{ id: "第二批", state: "done", rows: 5 }] };
  for (const batches of [[{ id: "第一批", state: "done" }], [{ id: "第四批", state: "done" }],
    [{ id: "第二批", state: "failed", rows: 0 }], [...fill.batches, ...fill.batches]])
    expect((await edit({ mode: "continue", batches })).isError).toBe(true);
  expect((await callTool(ctx(next), "write_file", { space: spaceId, path, mode: "append", content: "补数", product: fill })).isError).toBe(true);
  expect((await edit(fill)).isError).toBe(false);
  const current = await read();
  expect(current.revision).not.toBe(base);
  expect(current.result).toMatchObject({ planned: 3, done: 3, complete: true, missing: [] });
  expect((await edit(fill)).isError).toBe(true);
  await expect(readProduct(audience(), before, true)).rejects.toThrow("变化");
  expect((await edit({ mode: "correct", batches: [{ id: "第一批", state: "missing" }] }, current.revision)).isError).toBe(false);
  expect((await read()).result).toMatchObject({ missing: ["第一批"], currentFiles: 0 });
  expect((await callTool(ctx(), "read_source", { source, product: true, from: 1 })).isError).toBe(true);
});

it("明细失权不返回编号和版本。删除再建、过期和修订变化不再认作可复用", async () => {
  const { file, before, source, base, read } = await initial();
  await setVisibility(app, file.id, "restricted", []);
  const joint = await readProduct(audience(["owner", "lin"]), before, true);
  expect(JSON.stringify(joint)).not.toContain(file.id);
  expect(JSON.stringify(joint)).not.toContain(file.revision);
  expect(joint.result?.currentFiles).toBe(0);
  expect(joint.result?.batches[0].file).toEqual({ state: "unavailable" });
  await setVisibility(app, file.id, "space");
  const again = await writeWorkFile(app, { spaceId, path: detail, text: "另一份", base: file.revision });
  expect((await read()).result.batches[0].file.state).toBe("changed");
  const expires = await writeWorkFile(app, { spaceId, path: detail, text: "另一份", base: again.revision, expires: "2022-01-01" });
  const update = await callTool(ctx(), "write_file", { space: spaceId, path, base, content, product: { mode: "correct",
    batches: [{ id: "第一批", state: "done", file: ref(expires) }] } });
  expect(update.isError).toBe(true);
  expect(await workBase(app, spaceId, path)).toBe(base);
  await deleteSource(app, file.id);
  expect((await read()).result.batches[0].file).toEqual({ state: "unavailable" });
  await deleteSource(app, source.slice(4));
  expect(await one(app.db, "select 1 from work_products where source_id=?", source.slice(4))).toBeUndefined();
  await writeWorkFile(app, { spaceId, path, text: content });
  expect((await read()).result).toBeUndefined();
  expect((await read()).firstRun).toBeUndefined();
});

it("到期未清理的明细单独显示为过期。重建同路径的文件不能接替旧版本", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { file, read } = await initial();
  vi.setSystemTime(Date.now() + 31 * 86_400_000);
  expect((await read()).result.batches[0].file.state).toBe("expired");
  await deleteSource(app, file.id);
  await writeWorkFile(app, { spaceId, path: detail, text: "单号和金额" });
  const current = await read();
  expect(current.result.batches[0].file.state).toBe("changed");
  expect(current.result.currentFiles).toBe(0);
});

it("不接收未经核实的产物链接或私下夹带的引用。工作文件按原运行翻页，修改工具范围不泄露产物", async () => {
  const runId = await job();
  for (let i = 0; i < 10; i++) await writeWorkFile(app, { spaceId, path: "成果/第" + i + "份", text: "中间结果", runId });
  const call = (options: Partial<ToolContext>, start: number) =>
    callTool({ ...ctx(), ...options }, "read_run", { run: runId, files_from: start });
  const first = (await call({}, 0)).text, last = (await call({}, 8)).text;
  expect(first).toContain("files_from=8");
  expect(first.match(/- src:/g)).toHaveLength(8);
  expect(last.match(/- src:/g)).toHaveLength(2);
  expect((await call({ sourceSpaces: [] }, 0)).text).not.toContain("src:");
  expect((await call({ tools: new Set(["read_run"]) }, 0)).text).not.toContain("src:");
  const bad = await callTool(ctx(), "write_file", { path, content, product: { mode: "start",
    question: "订单情况", scope: "src:other", as_of: "2026-12-10", batches: [{ id: "第一批", state: "done" }] } });
  expect(bad.isError).toBe(true);
  expect(await workBase(app, spaceId, path)).toBeNull();
});

it("口径换版后不补旧报告。重算另存，原报告和原来的口径修订仍在", async () => {
  const { definition, source, base, read, product } = await initial();
  const changed = await writeWorkFile(app, { spaceId, path: metric, text: "# 退款申请\n## 是什么\n按账号", base: definition.revision });
  const old = await read();
  expect(old.result).toMatchObject({ definitionsChanged: true, definitions: [{ ...ref(definition), state: "changed" }] });
  const update = await callTool(ctx(), "write_file", { path, base, content, product: { mode: "continue",
    batches: [{ id: "第二批", state: "done" }] } });
  expect(update.isError).toBe(true);
  const result = await callTool(ctx(), "write_file", { path: "报告/重算.md", content: "按账号重算", product: {
    ...product, previous: { source, revision: base }, scope: "按账号", definitions: [ref(changed)], batches: [{ id: "全部", state: "pending" }],
  } });
  expect(result.isError, result.text).toBe(false);
  const link = /src:[\w-]+/.exec(result.text)![0];
  const latest = JSON.parse((await callTool(ctx(), "read_source", { source: link, product: true })).text);
  expect(latest.result.previous).toMatchObject({ source, revision: base, state: "current" });
  expect((await read()).revision).toBe(base);
  syncModules({ context: { disabled: ["definitions"] } });
  const disabled = await read();
  expect(disabled.result.definitions).toEqual([{ state: "unavailable" }]);
  expect(JSON.stringify(disabled)).not.toContain(definition.id);
});

it("老文件不推断首次产出。反查当前原件要按读者、运行和空间重新计算", async () => {
  const runId = await job();
  const r = await upsertSource(app, { spaceId, title: "原报告", uri: "work/报告/原件", kind: "work", meta: { writes: 9, runId }, text: "旧统计" });
  const source = await getSource(app, r.id);
  expect(await readProduct(audience(), source, true)).toMatchObject({ firstAt: null, lastRun: "run:" + runId });
  expect(await filesForRun(audience(), runId)).toHaveLength(1);
  expect(await filesForRun({ ...audience(), spaces: [] }, runId)).toEqual([]);
  await setVisibility(app, r.id, "restricted", []);
  expect(await filesForRun(audience(["owner", "lin"]), runId)).toEqual([]);
  await expect(readProduct(audience(["owner", "lin"]), source, true)).rejects.toThrow();
  expect((await callTool({ ...ctx(), role: "guest" }, "read_source", { source: r.id, product: true })).isError).toBe(true);
});

it("材料详情的批次、明细与运行入口分开验权。收回明细权限后不在接口返回地址", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerSourceReadRoutes } = await import("../../../src/context/sources/http/read.ts");
  const { source, file, runId } = await initial();
  const server = Fastify();
  let userId = "owner";
  server.addHook("onRequest", async request => { Object.assign(request, { userId }); });
  registerSourceReadRoutes(server, app);
  const get = () => server.inject({ url: "/api/sources/" + source.slice(4) });
  try {
    const mine = await get();
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json().product).toMatchObject({ firstRun: "run:" + runId, result: { planned: 3, currentFiles: 1 } });
    userId = "lin";
    await setVisibility(app, file.id, "restricted", []);
    const theirs = await get();
    expect(theirs.statusCode, theirs.body).toBe(200);
    expect(theirs.json().product.result.batches[0].file).toEqual({ state: "unavailable" });
    expect(theirs.body).not.toContain(file.id);
    expect(theirs.body).not.toContain(runId);
    await deleteSource(app, source.slice(4));
    const gone = await get();
    expect(gone.body).not.toContain("按退款单号去重");
    expect(gone.body).not.toContain(runId);
  } finally { await server.close(); }
});

it("只在工作成果入口按清单问题和统计范围找报告，不索引批次和过程文件，逐轮核实可见范围", async () => {
  const { findObjects } = await import("../../../src/context/search/objects/lookup.ts");
  const { source, before, product, file } = await initial();
  const readers = ["owner", "lin"], id = source.slice(4);
  const entries = async (query: string, users = readers) => (await findObjects(audience(users), { query, mode: "products" })).entries;
  expect(await entries(product.question)).toMatchObject([{ id, type: "work", matched: "question" }]);
  expect(await entries(product.scope)).toMatchObject([{ id, type: "work", matched: "usage" }]);
  expect(await entries("第二批")).toEqual([]);
  expect(await entries("src:" + file.id)).toEqual([]);
  const catalog = await writeWorkFile(app, { spaceId, path: "数据/数据源目录.md", text: "各处来源" });
  expect(await entries("src:" + catalog.id)).toEqual([]);
  const read = await callTool(ctx(), "search", { query: product.question, objects: "products" });
  const href = `omem://spaces/${spaceId}/sources/工作文件/${path}`;
  expect(read.text).toContain(href);
  const opened = await callTool(ctx(), "read_source", { source: href, product: true });
  expect(opened.isError, opened.text).toBe(false);
  expect(opened.text).toContain(product.question);
  for (const patch of [{ tools: new Set(["search"]) }, { sourceSpaces: [] }, { commandHomeUser: null }])
    expect((await callTool({ ...ctx(), ...patch }, "search", { query: product.question, objects: "products" })).text).not.toContain("对象入口（");
  await setVisibility(app, id, "restricted", []);
  expect(await entries(product.question)).toEqual([]);
  expect(await entries("src:" + id)).toEqual([]);
  await setVisibility(app, id, "space", []);
  const { addSourceNote } = await import("../../../src/context/sources/intake/attention.ts");
  await addSourceNote(app, { sourceId: before.id, kind: "outdated", note: "已由本月报告取代", by: "owner" });
  expect(await entries(product.question)).toEqual([]);
});

it("报告到期未清理也不再从用途、标题和原引用推荐它", async () => {
  const { findObjects } = await import("../../../src/context/search/objects/lookup.ts");
  const { product } = await initial();
  const q = "季度渠道结果";
  const r = await writeWorkFile(app, { spaceId, path: "报告/" + q + ".md", text: q,
    expires: "2025-01-01", product: { ...product, question: q }, readers: ["owner"] });
  for (const mode of ["exact", "usage", "products"] as const) {
    expect((await findObjects(audience(), { query: q, mode })).entries.some(m => m.id === r.id)).toBe(false);
    expect((await findObjects(audience(), { query: "src:" + r.id, mode })).entries).toEqual([]);
  }
});
