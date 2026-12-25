import { afterEach, expect, it } from "vitest";
import { runWrites } from "../../../src/kernel/agent/run/run-writes.ts";
import { addRunEvent, createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
});

it("lists what a run wrote, each pointing where it lives", async () => {
  const app = await testApp();
  apps.push(app);
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查一下经营信息为什么不展示" });
  await writeWorkFile(app, { spaceId: "personal", path: "investigations/demo", title: "经营信息入口排查", text: "# 排查\n结论", runId: r.id });
  await addRunEvent(app, r.id, "tool-write", { name: "write_file", args: { path: "investigations/demo", content: "…" } });
  const m = await remember(app, { spaceId: "personal", kind: "experience", content: "经营信息不展示先看业务域，见 [[cases/homepage-domain]]", runId: r.id });
  await addRunEvent(app, r.id, "tool-write", { name: "remember", args: { content: m.content } });
  await addRunEvent(app, r.id, "tool-write", { name: "write_page", args: { page: "cases/homepage-domain", title: "经营信息入口隐藏" } });
  await addRunEvent(app, r.id, "tool-write", { name: "lark_react", args: { emoji: "DONE" } });
  await addRunEvent(app, r.id, "tool-write", { name: "lark_react", args: { emoji: "OK" } });

  const w = await runWrites(app, await getRun(app, r.id));
  expect(w.map((x) => [x.tool, x.target?.kind])).toEqual([["write_file", "source"], ["remember", "memory"], ["write_page", "page"], ["lark_react", undefined]]);
  expect(w[0].label).toBe("经营信息入口排查");
  expect(w[2].target).toEqual({ kind: "page", space: "personal", slug: "cases/homepage-domain" });
  expect(w[3].n).toBe(2);
  expect(w[0].action).toBe("新建");
  expect(w[1].action).toBe("新建");
  expect(await runWrites(app, await getRun(app, (await createRun(app, { userId: "owner", kind: "ask", title: "只查询" })).id))).toEqual([]);
});

it("reads ids and new-or-updated from the tool's answer", async () => {
  const { upsertItem } = await import("../../../src/context/items/store.ts");
  const app = await testApp();
  apps.push(app);
  const item = await upsertItem(app, undefined, { title: "退款接口文档" });
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "更新事项" });
  await addRunEvent(app, r.id, "tool-write", { name: "upsert_item", args: { id: item.id, status: "done" }, result: `已更新事项 ${item.id}：[todo/done] 退款接口文档` });
  await addRunEvent(app, r.id, "tool-write", { name: "write_page", args: { page: "cases/refund", title: "退款超时" }, result: "已创建页面 personal/cases/refund。引用材料 0 个" });
  const w = await runWrites(app, await getRun(app, r.id));
  expect(w[0]).toMatchObject({ action: "更新", label: "退款接口文档", target: { kind: "item", id: item.id } });
  expect(w[1]).toMatchObject({ action: "新建", target: { kind: "page", space: "personal", slug: "cases/refund" } });
});

it("没有发布的草稿和交上来的结论不算写下的东西，同一次运行里直接写的页照常列", async () => {
  const app = await testApp();
  apps.push(app);
  const r = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: "写作：和仓库的沟通" });
  await addRunEvent(app, r.id, "tool-write", { name: "write_page", args: { page: "cases/call", title: "和仓库的沟通" }, result: "已保存页面 personal/cases/call 的草稿（80 字）：写作结束后由核对角色对照材料和代码核对" });
  await addRunEvent(app, r.id, "tool-write", { name: "write_page", args: { page: "cases/refund", title: "退款超时" }, result: "已创建页面 personal/cases/refund。引用材料 0 个" });
  await addRunEvent(app, r.id, "tool-write", { name: "submit_page_gate", args: { verdict: "drop", reason: "只是一次沟通" }, result: "已记下：不单独成页。" });
  const slugs = async () => (await runWrites(app, await getRun(app, r.id))).map(w => w.target?.kind === "page" ? w.target.slug : w.tool);
  expect(await slugs()).toEqual(["cases/call", "cases/refund"]);
  await setRunOutput(app, r.id, { published: false });
  expect(await slugs()).toEqual(["cases/refund"]);
});

it("finds what an id names, within the spaces the caller may read", async () => {
  const { lookupId } = await import("../../../src/kernel/base/lookup.ts");
  const app = await testApp();
  apps.push(app);
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查一下经营信息" });
  const m = await remember(app, { spaceId: "personal", kind: "fact", content: "示例商城的退款走异步回调" });
  expect(await lookupId(app, `运行 ${r.id}`, "owner")).toMatchObject([{ type: "run", id: r.id, title: "查一下经营信息" }]);
  expect(await lookupId(app, `id ${r.id}`, "owner")).toMatchObject([{ type: "run", id: r.id }]);
  expect(await lookupId(app, `id ${r.id} · codex · gpt-x · low · 12 秒`, "owner")).toMatchObject([{ type: "run", id: r.id }]);
  expect(await lookupId(app, `mem:${m.id}`, "owner")).toMatchObject([{ type: "memory", id: m.id }]);
  expect(await lookupId(app, "no-such-id-123", "owner")).toEqual([]);
  expect(await lookupId(app, "两个 词", "owner")).toEqual([]);
});
