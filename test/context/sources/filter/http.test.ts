import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { listSources, upsertSource } from "../../../../src/context/sources/store.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import type { App } from "../../../../src/core/app.ts";
import * as spaces from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { bringText } from "../../../../src/context/sources/import.ts";
import { redoState } from "../../../../src/context/sources/filter/redo.ts";
import { fileSource } from "../../../../src/context/sources/filter/share.ts";
import { sourceShareProposalKind } from "../../../../src/context/sources/shared/provider.ts";
import { submitProposal } from "../../../../src/kernel/proposals/service.ts";
import "../../../../src/app/proposal-code.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";
import { addFilter } from "./fixture.ts";

let app: App;
let filter: ReturnType<typeof addFilter> | undefined;
let server: Awaited<ReturnType<typeof startServer>>;
const tokens: Record<string, string> = {};
const ask = async (user: string, method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
  const r = await server.inject({ method, url, remoteAddress: "10.0.0.9", headers: { authorization: `Bearer ${tokens[user]}` }, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, body: r.json() };
};
const redone = async () => { while (!(await redoState(app))?.finishedAt) await new Promise((r) => setTimeout(r, 10)); return (await redoState(app))!; };

beforeEach(async () => {
  app = await testApp();
  for (const [id, name] of [["wang", "小王"], ["lin", "小林"], ["zhou", "小周"]]) await createUser(app, { id, name });
  await spaces.createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await addMember(app, "team", "wang", "editor");
  await addMember(app, "team", "lin", "manager");
  await addMember(app, "team", "zhou", "reader");
  for (const id of ["owner", "wang", "lin", "zhou"]) tokens[id] = await createApiToken(app, id, "测试");
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => { filter?.stop(); filter = undefined; await server.close(); app.db.close(); });

it("插件给谁看由本人定；成员只管自己的，看得到谁打开的", async () => {
  filter = addFilter(app, {}, { on: "off" });
  const url = `/api/materials/filters/${encodeURIComponent(filter.key)}`;
  expect((await ask("lin", "PUT", url, { on: "all" })).status).toBe(403);
  expect((await ask("owner", "PUT", url, { on: "spaces", spaces: ["没有这个"] })).status).toBe(400);
  expect((await ask("owner", "PUT", url, { on: "spaces", spaces: ["team"], force: true })).status).toBe(200);
  expect((await ask("wang", "GET", "/api/my/material-filters")).body.filters).toMatchObject([{ key: filter.key, on: true, owner: { spaces: ["项目 A"], force: true } }]);
  expect((await ask("wang", "PUT", `/api/my/material-filters/${encodeURIComponent(filter.key)}`, { on: false })).status).toBe(403);
  expect((await ask("owner", "PUT", url, { force: false })).status).toBe(200);
  expect(app.config.materials.filters[filter.key]).toMatchObject({ on: "spaces", spaces: ["team"], force: false });
  expect((await ask("wang", "PUT", `/api/my/material-filters/${encodeURIComponent(filter.key)}`, { on: false })).status).toBe(200);
  expect((await ask("wang", "GET", "/api/my/material-filters")).body.filters).toMatchObject([{ on: false, mine: { on: false } }]);
  expect((await ask("lin", "GET", "/api/my/material-filters")).body.filters).toMatchObject([{ on: true, mine: null }]);

  // 核对空间时另一次请求改了强制开关，改范围的请求不能把开关改回去。
  const actual = spaces.findSpace;
  const check = vi.spyOn(spaces, "findSpace").mockImplementationOnce(async (...args) => {
    expect((await ask("owner", "PUT", url, { force: true })).status).toBe(200);
    return actual(...args);
  });
  try {
    expect((await ask("owner", "PUT", url, { spaces: [personalSpaceId("lin")] })).status).toBe(200);
    expect(app.config.materials.filters[filter.key]).toMatchObject({ spaces: [personalSpaceId("lin")], force: true });
  } finally { check.mockRestore(); }

  // 保存失败不能让服务在内存里关掉处理插件，或使用未保存的顺序。
  const config = join(app.home, "config.json"), backup = join(app.home, "before.json");
  const before = structuredClone(app.config.materials);
  renameSync(config, backup);
  mkdirSync(config);
  try {
    expect((await ask("owner", "PUT", url, { on: "off" })).status).toBeGreaterThanOrEqual(400);
    expect((await ask("owner", "PUT", "/api/materials/order", { keys: [filter.key] })).status).toBeGreaterThanOrEqual(400);
    expect(app.config.materials).toEqual(before);
  } finally {
    rmdirSync(config);
    renameSync(backup, config);
  }
});

it("账号密码的处理在设置里改，不动插件那部分；插件那部分走不了设置接口", async () => {
  filter = addFilter(app, {}, { on: "all" });
  const secrets = { rules: [{ spaces: ["team"], from: [], kinds: [], do: "mask", before: false }], except: { domains: ["test.example.com"], words: [], sources: [] } };
  expect((await ask("owner", "PUT", "/api/settings", { materials: { secrets } })).status).toBe(200);
  expect(app.config.materials).toMatchObject({ secrets, filters: { [filter.key]: { on: "all" } } });
  expect((await ask("lin", "PUT", "/api/settings", { materials: { filters: {} } })).status).toBe(403);
  expect(Object.keys(app.config.materials.filters)).toEqual([filter.key]);
});

it("做过什么：材料的主人看明细，别人看不到，记录里没有内容", async () => {
  filter = addFilter(app, {});
  await bringText(app, personalSpaceId("wang"), { text: "小林月薪 30000", title: "调薪" }, { userId: "wang" });
  const mine = (await ask("wang", "GET", "/api/my/material-checks")).body.rows;
  expect(mine).toHaveLength(1);
  expect(JSON.stringify(mine)).not.toContain("30000");
  expect((await ask("lin", "GET", "/api/my/material-checks")).body.rows).toEqual([]);
  const seen = (await ask("owner", "GET", "/api/materials/filters")).body.filters;
  expect(seen).toMatchObject([{ key: filter.key, count: 1 }]);
  expect(JSON.stringify(seen)).not.toContain("调薪");
});

it("重新处理：自己的个人空间和自己管的空间才行", async () => {
  await bringText(app, "team", { text: "小林月薪 30000" }, { userId: "lin" });
  filter = addFilter(app, {});
  for (const user of ["wang", "zhou"]) expect((await ask(user, "POST", "/api/materials/redo", { space: "team" })).status).toBe(403);
  expect((await ask("lin", "POST", "/api/materials/redo", { space: personalSpaceId("wang") })).status).toBe(403);
  expect((await ask("lin", "POST", "/api/materials/redo", {})).status).toBe(400);
  expect((await ask("lin", "POST", "/api/materials/redo", { space: "team" })).status).toBe(200);
  expect(await redone()).toMatchObject({ total: 1, changed: 1, failed: 0 });
  expect((await ask("lin", "GET", "/api/materials/redo")).body.redo).toMatchObject({ spaceName: "项目 A", byName: "小林" });
  expect((await ask("zhou", "GET", "/api/materials/redo")).body).toEqual({ redo: null, busy: false });
  expect((await ask("wang", "POST", "/api/materials/redo", { space: personalSpaceId("wang") })).status).toBe(200);
  await redone();
});

it("材料按标签查找，浏览时按权限去掉 Wiki 口径，工具和旧引用仍能读取", async () => {
  await bringText(app, "team", { text: "登录密码：Zx9!kkQ2", title: "环境说明" }, { userId: "lin" });
  await bringText(app, "team", { text: "周会纪要", title: "周会" }, { userId: "lin" });
  for (const invalid of ["limit=-1", "offset=-1", "limit=0.5", "offset=0.5"])
    expect((await ask("lin", "GET", `/api/sources?space=team&${invalid}`)).status).toBe(400);
  expect((await ask("lin", "GET", "/api/sources?space=team&limit=0")).body).toMatchObject({ total: 2, sources: [] });
  const label = encodeURIComponent("含账号或密钥");
  expect((await ask("lin", "GET", `/api/sources?space=team&label=${label}`)).body.sources.map((s: { title: string }) => s.title)).toEqual(["环境说明"]);
  const listed = await callTool({ app, userId: "lin", spaceId: "team", runId: null, spaces: null, tools: null, actor: "agent" }, "list_sources", { space: "team", label: "含账号或密钥" });
  expect(listed.text).toContain("共 1 个材料");

  const work = (spaceId: string, path: string) => upsertSource(app, { spaceId, kind: "work", uri: "work/" + path, title: path.split("/").at(-1)!, text: "按已付款订单统计" });
  await enableDefinitions(app, "team");
  const shared = await writeWorkFile(app, { spaceId: "team", path: "数据/口径/订单/付款量.md", text: "# 付款量\n按已付款订单统计" });
  const note = await work("team", "进展/周报.md");
  const report = await work("team", "验收/报告.md");
  const get = async (url: string, user = "lin") => {
    const result = await ask(user, "GET", "/api/sources" + url);
    expect(result.status).toBe(200);
    return result.body;
  };
  const list = "?space=team&kind=work";
  expect(await get(list + "&limit=1")).toMatchObject({ total: 2, sources: [{ id: note.id }] });
  expect(await get(list + "&limit=1&offset=1")).toMatchObject({ total: 2, sources: [{ id: report.id }] });
  expect(await get("/paths" + list)).toMatchObject([{ id: note.id }, { id: report.id }]);
  expect(await get("/tree" + list + "&fold=1")).toMatchObject({ total: 2, nodes: [{ count: 2 }] });
  const folder = "/tree?space=team&node=" + encodeURIComponent("work-dir:数据/口径/订单");
  expect(await get(folder)).toMatchObject({ path: [], nodes: [] });
  expect((await get("/" + shared.id)).text).toContain("按已付款订单统计");
  expect((await listSources(app, { spaceId: "team", userId: "lin", kind: "work" })).total).toBe(3);
  const byTitle = "q=" + encodeURIComponent("付款量");
  expect((await get(list + "&" + byTitle)).total).toBe(0);
  expect((await get("?" + byTitle, "owner")).sources).toMatchObject([{ id: shared.id }]);

  await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
    values('zhou','wiki.view','space','team','deny',?,'owner')`, new Date().toISOString());
  expect((await get(list, "zhou")).total).toBe(3);
  expect((await get(folder, "zhou")).nodes).toMatchObject([{ sourceId: shared.id }]);
  expect((await get(folder)).nodes).toEqual([]);
  await setVisibility(app, shared.id, "restricted", ["lin"]);
  expect((await get(list)).total).toBe(3);
  expect((await get(folder)).nodes).toMatchObject([{ sourceId: shared.id }]);
  expect((await get(list, "zhou")).total).toBe(2);
  const draft = await work("personal", "数据/口径/订单/付款量.md");
  expect((await get("?space=personal&kind=work", "owner")).sources).toMatchObject([{ id: draft.id }]);
});

it("往这个空间去的要打码时，不给原件的分享条目；没有处理的照旧", async () => {
  const { id } = await bringText(app, personalSpaceId("wang"), { text: "小林月薪 30000", title: "调薪" }, { userId: "wang" });
  const offer = () => submitProposal(app, { userId: "wang", runId: null }, { kind: sourceShareProposalKind.id, input: { source: `src:${id}`, to: { level: "space", spaceId: "team" }, content: { continuous: true } } });
  filter = addFilter(app, {});
  await expect(offer()).rejects.toThrow("移到那个空间");
  const copy = await fileSource(app, id, "team", "本人指定空间");
  expect(copy.id).not.toBe(id);
  filter.stop(); delete app.config.materials.filters[filter.key];
  expect(await offer()).toMatchObject({ state: "pending" });
});
