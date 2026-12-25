import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { gradeItem } from "../../../../src/context/items/tracking/classify.ts";
import { trackingChanges } from "../../../../src/context/items/tracking/changes.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { DOCS, tierMaterial } from "../../../../src/context/items/tracking/tier-material.ts";
import { tiersOf } from "../../../../src/context/items/tracking/tiers.ts";
import { getItem, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { itemProviders } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { forgetPlugin, loadPlugins, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { seedBuiltinFlows } from "../../../../src/loops/flows/definitions.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { packageRoot } from "../../../../src/setup.ts";
import { installDemo, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App, server: FastifyInstance;
const dirs: string[] = [];
const loaded: string[] = [];
beforeEach(async () => {
  app = await testApp();
  seedBuiltinFlows(app, packageRoot());
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await createUser(app, { id: "lead", name: "小周" }); await addMember(app, "team", "lead", "manager");
  await createUser(app, { id: "lin", name: "小林" }); await addMember(app, "team", "lin", "editor");
  await createUser(app, { id: "viewer", name: "小王" }); await addMember(app, "team", "viewer", "reader");
  server = await startServer(app, { port: 0, quiet: true });
});
afterEach(async () => {
  setDecisionFetchForTests(null); resetDecisionCooldownForTests();
  await server.close();
  for (const id of loaded.splice(0)) forgetPlugin(id);
  removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
  closeVault(app.home);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const level = (id: string, extra: object = {}) => ({ id, label: `级别 ${id}`, hint: `${id} 的说明`, flow: "delivery", split: "none", create: ["story"], confirm: "requester", follow: "light", ...extra });
async function plugin(id: string, classify: string, mode: "inprocess" | "isolated" = "inprocess", tiers: object[] = [level("small"), level("big")]) {
  const root = mkdtempSync(join(tmpdir(), "omem-tiers-"));
  dirs.push(root);
  mkdirSync(join(root, id));
  writeFileSync(join(root, id, "plugin.yaml"), `id: ${id}\nname: ${id}\n`);
  writeFileSync(join(root, id, "server.mjs"), `export default (api) => api.requestTiers({ id: "web", label: "网页团队", tiers: ${JSON.stringify(tiers)}${classify ? `, classify: ${classify}` : ""} });\n`);
  await loadPlugins(app, [{ dir: root, source: "data" }]);
  loaded.push(id);
  await trustPlugin(app, id, mode);
}
/** 决策模型总是选 `choice`，把握 `p`；返回它被问过几次和最后一次的请求体。 */
function model(choice: string, p: number) {
  app.config.ai.decision.provider = "d";
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai", backends: [] }];
  setKey(app.home, "d", "test-key");
  const asked: string[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    asked.push(String(init?.body));
    return Response.json({ answers: [{ type: "choice", name: "q", choice, probabilities: [{ value: choice, probability: p }] }] });
  });
  return asked;
}
const make = (title: string, extra: Parameters<typeof upsertItem>[2] = {}) => upsertItem(app, undefined, { spaceId: "team", userId: "lin", title, ...extra }, "user");
const graded = async (id: string) => (await one<{ tier: string | null; tier_by: string | null }>(app.db, "select tier,tier_by from items where id=?", id))!;
const as = async (user: string) => ({ authorization: `Bearer ${await createApiToken(app, user, "test")}` });
const call = async (user: string, method: "GET" | "PUT" | "POST", url: string, payload?: object) => server.inject({ method, url, headers: await as(user), ...(payload ? { payload } : {}) });

it("没有插件用内置三级；插件的清单优先；团队改过的以团队的为准，清掉就回去", async () => {
  expect(await tiersOf(app, "team")).toMatchObject({ from: "builtin", list: null, tiers: [{ label: "小改动" }, { label: "常规需求" }, { label: "大需求" }] });
  await plugin("webpack", "");
  expect(await tiersOf(app, "team")).toMatchObject({ from: "plugin", list: "webpack:web", tiers: [{ id: "small", create: ["webpack:story"] }, { id: "big" }] });
  await plugin("apppack", "");
  expect((await tiersOf(app, "team")).lists.map(l => l.key)).toEqual(["webpack:web", "apppack:web"]);
  await saveTracking(app, "team", "lead", { tierList: "apppack:web" });
  expect(await tiersOf(app, "team")).toMatchObject({ list: "apppack:web", tiers: [{ create: ["apppack:story"] }, {}] });
  await saveTracking(app, "team", "lead", { tiers: [level("a"), level("b")] as never });
  expect(await tiersOf(app, "team")).toMatchObject({ from: "team", list: "apppack:web", tiers: [{ id: "a" }, { id: "b" }] });
  await saveTracking(app, "team", "lead", { tiers: null });
  expect((await tiersOf(app, "team")).from).toBe("plugin");
});

it("插件清单写错时说清哪里不对；团队清单核对级数、编号和流程", async () => {
  await expect(plugin("onepack", "", "inprocess", [level("small")])).rejects.toThrow(/级别清单 web 有误：tiers 至少两级/);
  await expect(plugin("twopack", "", "inprocess", [level("small"), level("small")])).rejects.toThrow(/tiers\.1\.id 编号「small」重复/);
  await expect(plugin("badpack", "", "inprocess", [level("small"), level("big", { split: "many" })])).rejects.toThrow(/tiers\.1\.split/);
  await expect(() => saveTracking(app, "team", "lead", { tiers: [level("a"), level("b", { flow: "nope" })] as never })).rejects.toThrow(/流程 nope 不存在/);
  await expect(() => saveTracking(app, "team", "lead", { tierList: "x:y" })).rejects.toThrow(/没有级别清单/);
});

it("撤回第一次改级别，回到没改过的那份清单", async () => {
  await saveTracking(app, "team", "lead", { tiers: [level("a"), level("b")] as never });
  const [change] = await trackingChanges(app, "team");
  expect(change).toMatchObject({ kind: "settings", undoable: true, before: { tiers: null } });
  await saveTracking(app, "team", "lead", change.before as never);
  expect((await tiersOf(app, "team")).from).toBe("builtin");
});

it("设置页看得到能建哪些单、单子上有哪些字段；流程不存在时说清是哪一级", async () => {
  await installDemo(app);
  await signIn(app, "lead");
  setStory(app, "S-1", { title: "导出", fields: [{ label: "规模", value: "大" }, { label: "优先级", value: "高" }] });
  const { id } = (await call("lead", "PUT", "/api/tracking/team/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  await call("lead", "POST", `/api/tracking/team/sources/${id}/pull`);
  await pollObjects(app);
  const { levels } = (await call("lead", "GET", "/api/tracking/team")).json();
  expect(levels).toMatchObject({ from: "builtin", fields: ["规模", "优先级"], kinds: [{ kind: "demoflow:story", label: "需求单" }, { kind: "demoflow:build", label: "开发单" }, { kind: "demoflow:release", label: "发布单" }] });
  const failed = await call("lead", "PUT", "/api/tracking/team", { tiers: [level("a"), level("b", { flow: "nope" })] });
  expect([failed.statusCode, failed.json()]).toEqual([400, { error: "级别「级别 b」选的流程 nope 不存在", tier: "b" }]);
});

it("只有 tracking.manage 能改清单", async () => {
  const body = { tiers: [level("a"), level("b")] };
  for (const user of ["lin", "viewer"]) expect((await call(user, "PUT", "/api/tracking/team", body)).statusCode).toBe(403);
  const saved = await call("lead", "PUT", "/api/tracking/team", body);
  expect(saved.json().levels).toMatchObject({ from: "team", tiers: [{ id: "a" }, { id: "b" }] });
});

it("人定的最先，插件的 classify 其次，固定条件再次，最后才问决策模型", async () => {
  await plugin("webpack", `async (_ctx, request) => (request.title.includes("文案") ? "small" : request.title.includes("老编号") ? "gone" : null)`);
  await saveTracking(app, "team", "lead", { tiers: [level("small"), level("big", { when: { field: "repos", op: "gte", value: "2" } }), level("mid")] as never });
  const asked = model("mid", 0.9);
  const repo = async (id: string) => { for (const space of ["repo-a", "repo-b"]) await run(app.db, "insert into item_materials(item_id,kind,ref,label,added_by,created_at,meta) values(?,'repo',?,'','user','2026-01-01','{}')", id, `${space}#main`); };
  const copy = await make("改文案"); await repo(copy.id);
  expect(await gradeItem(app, copy.id)).toBe("set");
  expect(await graded(copy.id)).toEqual({ tier: "small", tier_by: "plugin:webpack" });
  const two = await make("两个仓库的老编号"); await repo(two.id);
  await gradeItem(app, two.id);
  expect(await graded(two.id)).toEqual({ tier: "big", tier_by: "rule" });
  expect(asked).toHaveLength(0);
  const other = await make("导出按钮");
  await gradeItem(app, other.id);
  expect(await graded(other.id)).toEqual({ tier: "mid", tier_by: "model" });
  expect(asked[0]).toContain("级别 mid：mid 的说明");

  await call("lin", "PUT", `/api/tracking/items/${other.id}/tier`, { tier: "big" });
  expect(await gradeItem(app, other.id)).toBe("none");
  expect(await graded(other.id)).toEqual({ tier: "big", tier_by: "person:lin" });
  // 点“重新定级”是人要它重判。
  expect((await call("lin", "POST", `/api/tracking/items/${other.id}/tier/grade`)).json()).toMatchObject({ outcome: "set", tier: { current: { id: "mid", byLabel: "决策模型" } } });
  expect((await itemEvents(app, other.id)).filter(e => e.kind === "tier").map(e => e.actor)).toEqual(["host", "user", "host"]);
});

it("固定条件能看外部单子的状态和字段", async () => {
  await saveTracking(app, "team", "lead", { tiers: [level("small"), level("big", { when: { all: [{ field: "ticket.status", op: "equals", value: "进行中" }, { field: "ticket.field.规模", op: "equals", value: "大" }] } })] as never });
  const item = await make("接入单子");
  await run(app.db, `insert into flow_objects(id,kind,key,title,status,link,fields,changed_at,updated_at,workflow,facts) values('o1','demo:story','S-1','单子','进行中','x',?,'2026-01-01','2026-01-01','{}','{}')`, JSON.stringify([{ label: "规模", value: "大" }]));
  await run(app.db, "insert into item_materials(item_id,kind,ref,label,added_by,created_at,meta) values(?,'object','o1','','user','2026-01-01','{}')", item.id);
  await gradeItem(app, item.id);
  expect(await graded(item.id)).toEqual({ tier: "big", tier_by: "rule" });
  expect((await tierMaterial(app, await getItem(app, item.id))).外部单子).toBe("规模：大");
});

const doc = (id: string, uri: string, text: string, space = "team", visibility = "space") =>
  run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,visibility,captured_at,updated_at) values(?,?,'doc',?,?,'h',?,?,'2026-01-01','2026-01-01')", id, space, uri, `文档 ${id}`, text, visibility);
it("决策模型看得到参与的人、关联的单子和单子链接的文档；链接和状态不给，看不到的文档不带", async () => {
  await createSpace(app, { id: "other", name: "项目 B", kind: "project" });
  await doc("d1", "https://demo.example.test/wiki/A1", `# 一、背景\n${"很长的背景。".repeat(400)}\n## 功能点 1：<b>导出</b>\n正文`);
  await doc("d2", "https://demo.example.test/wiki/A2", "别的空间的", "other");
  await doc("d3", "https://demo.example.test/wiki/A3", "只给指定的人看的", "team", "restricted");
  const item = await make("列表页导出", { detail: "右上角加一个按钮\n\nhttps://demo.example.test/stories/S-1" });
  const facts = { people: [{ id: "a", role: "前端" }, { id: "b", role: "前端" }, { id: "a", role: "产品" }], links: [{ kind: "build", key: "B-1" }, { kind: "build", key: "B-2" }] };
  await run(app.db, `insert into flow_objects(id,kind,key,title,status,link,fields,changed_at,updated_at,workflow,facts) values('o1','demo:story','S-1','单子','进行中','x',?,'2026-01-01','2026-01-01','{}',?)`,
    JSON.stringify([{ label: "优先级", value: "P0" }, ...["A1?from=copy", "A2", "A3"].map(k => ({ label: "需求文档", value: `https://demo.example.test/wiki/${k}` }))]), JSON.stringify(facts));
  await run(app.db, "insert into item_materials(item_id,kind,ref,label,added_by,created_at,meta) values(?,'object','o1','','user','2026-01-01','{}')", item.id);
  const { [DOCS]: brief, ...rest } = await tierMaterial(app, await getItem(app, item.id));
  expect(rest).toEqual({ 标题: "列表页导出", 说明: "右上角加一个按钮", 外部单子: "优先级：P0", 参与的人: "前端 2 人；产品 1 人", 关联的单子: "build 2 张" });
  expect(brief).toMatch(/^《文档 d1》，\d+ 字\n目录：一、背景；功能点 1：导出\n开头：一、背景 很长的背景。/);
  expect(brief.length).toBeLessThan(1400);
  expect(brief).not.toContain("d2"); expect(brief).not.toContain("d3");
});

it("需求文档后来才进库的，读到单子时重判一次；人定过的不动，同一篇不反复判", async () => {
  await installDemo(app);
  const asked = model("tweak", 0.9);
  await signIn(app, "lead");
  setStory(app, "S-1", { title: "列表页导出", fields: [{ label: "需求文档", value: "https://demo.example.test/wiki/A1" }] });
  const { id } = (await call("lead", "PUT", "/api/tracking/team/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  await call("lead", "POST", `/api/tracking/team/sources/${id}/pull`);
  await pollObjects(app);
  const item = (await one<{ id: string }>(app.db, "select id from items where space_id='team'"))!.id;
  await vi.waitFor(async () => expect(await graded(item)).toEqual({ tier: "tweak", tier_by: "model" }));
  let at = Date.now();
  const again = () => pollObjects(app, new Date(at += 20 * 60_000));
  await again();
  expect(asked).toHaveLength(1);
  await doc("d1", "https://demo.example.test/wiki/A1", "# 整套报表中心");
  await again();
  await vi.waitFor(() => expect(asked).toHaveLength(2));
  expect(asked[1]).toContain("整套报表中心");
  await again();
  expect(asked).toHaveLength(2);
});

it("来源说自己的单子不是需求（发布单），就不定级；以前自动定的清掉，人定的留着", async () => {
  await installDemo(app);
  const asked = model("tweak", 0.9);
  await signIn(app, "lead");
  setStory(app, "S-1", { title: "12 月 31 日发布" });
  const { id } = (await call("lead", "PUT", "/api/tracking/team/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  const provider = itemProviders.get(STORIES)!.def;
  provider.tiers = false;
  try {
    await call("lead", "POST", `/api/tracking/team/sources/${id}/pull`);
    await pollObjects(app);
    const item = (await one<{ id: string }>(app.db, "select id from items where space_id='team'"))!.id;
    await new Promise(r => setTimeout(r, 200));
    expect([asked.length, await graded(item)]).toEqual([0, { tier: null, tier_by: null }]);
    let at = Date.now();
    for (const [by, left] of [["model", { tier: null, tier_by: null }], ["person:lin", { tier: "normal", tier_by: "person:lin" }]] as const) {
      await run(app.db, "update items set tier='normal',tier_by=?,tier_at='2026-01-01' where id=?", by, item);
      await pollObjects(app, new Date(at += 20 * 60_000));
      expect(await graded(item)).toEqual(left);
    }
  } finally { delete provider.tiers; }
});

it("把握不够记拿不准，不硬选；已经有级别的不清掉", async () => {
  model("tweak", 0.4);
  const item = await make("说不清的需求");
  expect(await gradeItem(app, item.id)).toBe("unsure");
  expect(await graded(item.id)).toEqual({ tier: null, tier_by: "model" });
  const page = (await call("lin", "GET", `/api/tracking/items/${item.id}/tier`)).json();
  expect(page).toMatchObject({ tier: { current: { id: null, by: "model" }, from: "builtin" }, can: { edit: true } });
  await run(app.db, "update items set tier='normal',tier_by='rule' where id=?", item.id);
  expect(await gradeItem(app, item.id)).toBe("unsure");
  expect(await graded(item.id)).toEqual({ tier: "normal", tier_by: "rule" });
});

it("清单里删掉的编号照样留着并标出来；总览带级别；只读成员改不了", async () => {
  const item = await make("旧级别的需求");
  expect((await call("lin", "PUT", `/api/tracking/items/${item.id}/tier`, { tier: "project" })).statusCode).toBe(200);
  expect((await call("lin", "PUT", `/api/tracking/items/${item.id}/tier`, { tier: "nope" })).statusCode).toBe(400);
  expect((await call("viewer", "PUT", `/api/tracking/items/${item.id}/tier`, { tier: "tweak" })).statusCode).toBe(403);
  await saveTracking(app, "team", "lead", { tiers: [level("a"), level("b")] as never });
  expect((await call("lin", "GET", `/api/tracking/items/${item.id}/tier`)).json().tier.current).toMatchObject({ id: "project", label: null, missing: true, byLabel: "小林" });
  await run(app.db, `insert into flow_objects(id,kind,key,title,status,link,fields,changed_at,updated_at,workflow,facts) values('o2','demo:story','S-2','单子','open','x','[]','2026-01-01','2026-01-01','{}','{}')`);
  await run(app.db, "insert into item_materials(item_id,kind,ref,label,added_by,created_at,meta) values(?,'object','o2','','user','2026-01-01','{}')", item.id);
  const overview = (await server.inject("/api/tracking/team/overview")).json();
  expect(overview.tiers).toEqual([{ id: "a", label: "级别 a" }, { id: "b", label: "级别 b" }]);
  expect(overview.rows[0].tier).toMatchObject({ id: "project", missing: true, by: "person:lin" });
});

it("团队订阅带来的单子读到以后定级一次；说明大改重判，小改和人定过的不动", async () => {
  await installDemo(app);
  const asked = model("tweak", 0.9);
  await signIn(app, "lead");
  setStory(app, "S-1", { title: "列表页导出", summary: "列表页右上角加一个导出按钮，导出当前筛选结果，格式是表格文件，下周三之前要。" });
  const { id } = (await call("lead", "PUT", "/api/tracking/team/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  await call("lead", "POST", `/api/tracking/team/sources/${id}/pull`);
  expect(asked).toHaveLength(0);
  await pollObjects(app);
  const item = (await one<{ id: string }>(app.db, "select id from items where space_id='team'"))!.id;
  await vi.waitFor(async () => expect(await graded(item)).toEqual({ tier: "tweak", tier_by: "model" }));
  await pollObjects(app, new Date(Date.now() + 20 * 60_000));
  expect(asked).toHaveLength(1);

  await upsertItem(app, item, { detail: `${(await getItem(app, item)).detail}。` }, "user");
  await upsertItem(app, item, { detail: "改成整套报表中心：多端都要能订阅和定时发送报表，分三期上线，需要后端、网页和客户端一起做，还要过安全评审。" }, "user");
  await vi.waitFor(() => expect(asked).toHaveLength(2));
  await run(app.db, "update items set tier_by='person:lin' where id=?", item);
  await upsertItem(app, item, { detail: "又整个改了一遍：只做网页端的订阅入口，别的端和定时发送都不做了，评审也不需要，这周内上线即可。" }, "user");
  await new Promise(r => setTimeout(r, 300));
  expect(asked).toHaveLength(2);
});

it("隔离运行的插件也能给清单和 classify", async () => {
  await plugin("isopack", `async (_ctx, request) => (request.title === "文案" ? "big" : null)`, "isolated");
  const item = await make("文案");
  await gradeItem(app, item.id);
  expect(await graded(item.id)).toEqual({ tier: "big", tier_by: "plugin:isopack" });
  expect(await all(app.db, "select 1 from items where tier is not null")).toHaveLength(1);
});

it("助手读得到级别；只有本人这一轮说的才能改", async () => {
  const item = await make("需求");
  const ctx: ToolContext = { app, userId: "lin", runId: null, role: "assistant", actor: "user", spaceId: "team", spaces: null, tools: null };
  expect((await callTool(ctx, "upsert_item", { id: item.id, tier: "project" })).isError).toBe(false);
  expect(await graded(item.id)).toEqual({ tier: "project", tier_by: "person:lin" });
  expect(JSON.parse((await callTool(ctx, "read_item", { item_id: item.id })).text).tier).toMatchObject({ id: "project", label: "大需求", options: ["tweak=小改动", "normal=常规需求", "project=大需求"] });
  expect((await callTool({ ...ctx, actor: "agent", runId: "none" }, "upsert_item", { id: item.id, tier: "tweak" })).isError).toBe(true);
  expect((await graded(item.id)).tier).toBe("project");
});
