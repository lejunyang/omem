import { seqMap } from "../../../../src/core/seq.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import "../../../../src/main.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { deleteSection, listSections, parseSection, serializeSection } from "../../../../src/context/wiki/outline/sections.ts";
import { plannerAI } from "../../../../src/context/wiki/outline/planning.ts";
import { outlineDirectory } from "../../../../src/context/wiki/outline/pages.ts";
import { applyOutlineSet, outlineSets } from "../../../../src/context/wiki/outline/templates.ts";
import { pagesToCheck } from "../../../../src/context/wiki/upkeep.ts";
import { pageBase, writePage } from "../../../../src/context/wiki/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

const DAY = 86_400_000;
const app = await testApp();
for (const id of ["shop", "help", "blank"]) await createSpace(app, { id, name: id, kind: "project" });
await createUser(app, { id: "editor", name: "小王" });
await createUser(app, { id: "reader", name: "小林" });
await createUser(app, { id: "stranger", name: "小周" });
for (const space of ["shop", "help"]) { await addMember(app, space, "editor", "editor"); await addMember(app, space, "reader", "reader"); }
const tokens = Object.fromEntries(await seqMap(["editor", "reader", "stranger"], async id => [id, await createApiToken(app, id)]));
let server: FastifyInstance;
beforeAll(async () => { server = await startServer(app, { port: 0, quiet: true }); });
afterAll(async () => { await server?.close(); app.db.close(); });
const request = (user: string, method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  server.inject({ method, url: `/api/wiki/${url}`, headers: { authorization: `Bearer ${tokens[user]}` }, ...(payload && { payload }) });
const section = { name: "排查案例", answers: "报错了先查什么", when: "报错、不生效", folder: "cases", body: "## 现象\n\n（写原话）" };

describe("栏目文件", () => {
  it("五套内置模板都读得出来，每套三到六个栏目，正文分了小节", () => {
    const sets = outlineSets();
    expect(sets.map(s => s.name).sort()).toEqual(["个人笔记", "产品研发", "学习", "数据分析", "问题排查"]);
    for (const { name, sections } of sets) {
      expect(sections.length, name).toBeGreaterThanOrEqual(3);
      expect(sections.length, name).toBeLessThanOrEqual(6);
      for (const s of sections) {
        expect(s.body.match(/^## /gm)?.length, `${name}/${s.id}`).toBeGreaterThanOrEqual(2);
        expect(s.collect && s.skip && s.readers.length, `${name}/${s.id}`).toBeTruthy();
        expect(parseSection(s.id, serializeSection(s))).toEqual(s);
      }
    }
  });

  it("写坏的文件单独列出来，不影响别的栏目；写坏的也能删", async () => {
    await applyOutlineSet(app, "help", "学习", "owner");
    const dir = join(app.libraryDir, "help", "sections");
    writeFileSync(join(dir, "concepts.md"), readFileSync(join(dir, "concepts.md"), "utf8").replace(/^when:.*\n/m, ""));
    const { sections, problems } = (await request("reader", "GET", "help/sections")).json();
    expect(sections.map((s: { id: string }) => s.id)).toEqual(["howto", "mistakes"]);
    expect(problems).toEqual([{ id: "concepts", message: expect.stringContaining("when") }]);
    await deleteSection(app, "help", "concepts", "owner");
    expect((await request("reader", "GET", "help/sections")).json().problems).toEqual([]);
  });
});

it("读、存、删、排序和套用模板：只读成员看得到，改不了；空间外的人看不到", async () => {
  expect((await request("reader", "GET", "outlines")).json().map((s: { name: string }) => s.name)).toContain("问题排查");
  for (const [method, url, body] of [["PUT", "shop/sections/cases", section], ["DELETE", "shop/sections/cases"], ["POST", "shop/sections/order", { ids: [] }],
    ["POST", "shop/sections/template", { name: "问题排查" }], ["POST", "shop/sections/derive", {}]] as const)
    expect((await request("reader", method, url, body)).statusCode, url).toBe(403);
  expect([403, 404]).toContain((await request("stranger", "GET", "shop/sections")).statusCode);
  expect((await request("reader", "GET", "shop/sections")).json()).toEqual({ sections: [], problems: [] });

  expect((await request("editor", "POST", "shop/sections/template", { name: "问题排查" })).json().map((s: { id: string }) => s.id)).toEqual(["cases", "sop", "rules", "owners"]);
  expect((await request("editor", "POST", "shop/sections/template", { name: "学习" })).statusCode).toBe(409);
  // 只改给了的字段；可以不写的规定填 null 去掉。
  const before = listSections(app, "shop")[0];
  const saved = (await request("editor", "PUT", "shop/sections/cases", { skip: "只对一个用户成立的处理", recheck: null })).json();
  expect(saved).toEqual({ ...before, skip: "只对一个用户成立的处理", recheck: undefined });
  expect(listSections(app, "shop")[0]).not.toHaveProperty("recheck");
  const patch = { mappings: [{ field: "usage", heading: "现象" }] };
  for (const user of ["reader", "stranger"]) expect((await request(user, "POST", "shop/sections/cases/preview", { patch })).statusCode).toBe(403);
  expect((await request("editor", "POST", "shop/sections/cases/preview", { patch })).json().error).toContain("专用页面");
  const preview = (await request("editor", "POST", "shop/sections/rules/preview", { patch })).json();
  expect(preview).toMatchObject({ changes: ["mappings"], rows: [], mappings: [{ mode: "hint" }] });
  expect(listSections(app, "shop").find(s => s.id === "rules")!.mappings).toBeUndefined();
  expect((await request("editor", "PUT", "shop/sections/rules", { ...patch, base: preview.base })).statusCode).toBe(200);
  expect((await request("editor", "PUT", "shop/sections/rules", { mappings: null, base: preview.base })).statusCode).toBe(409);
  const current = (await request("editor", "GET", "shop/sections")).json().sections.find((s: { id: string }) => s.id === "rules");
  expect((await request("editor", "PUT", "shop/sections/rules", { mappings: null, base: current.base })).statusCode).toBe(200);
  expect((await request("editor", "PUT", "shop/sections/new", { name: "新栏目" })).json().error).toMatch(/answers|when|folder|body/);
  expect((await request("editor", "PUT", "shop/sections/cases", { kind: "nope" })).json().error).toContain("页面类型没有登记");
  expect((await request("editor", "PUT", "shop/sections/cases", { sample: "cases/none" })).json().error).toContain("样张页面不存在");
  expect((await request("editor", "PUT", "shop/sections/faq", { ...section, name: "常见问题", folder: "faq" })).json()).toMatchObject({ id: "faq", kind: "guide", order: 5 });
  await request("editor", "PUT", "shop/sections/extra", { ...section, folder: "extra" });
  expect((await request("editor", "PUT", "shop/sections/seventh", section)).statusCode).toBe(409);
  expect((await request("editor", "DELETE", "shop/sections/extra")).statusCode).toBe(200);
  expect((await request("editor", "DELETE", "shop/sections/extra")).statusCode).toBe(404);

  expect((await request("editor", "POST", "shop/sections/order", { ids: ["faq"] })).statusCode).toBe(400);
  expect((await request("editor", "POST", "shop/sections/order", { ids: ["faq", "cases", "sop", "rules", "owners"] })).json().map((s: { id: string }) => s.id)).toEqual(["faq", "cases", "sop", "rules", "owners"]);
  expect((await request("editor", "POST", "shop/sections/derive", {})).statusCode).toBe(409);
});

it("对话里改栏目按写 Wiki 的权限；没有权限的成员读得到环境里的目录", async () => {
  const use = async (user: string, name: string, args: object) => {
    const r = await createRun(app, { kind: "ask", spaceId: "shop", userId: user, title: "问答" });
    return callTool((await toolContextForToken(app, issueToolToken({ userId: user, runId: r.id, actor: "agent", role: "assistant", spaceId: "shop", spaces: ["shop"], tools: null })))!, name, args);
  };
  expect(await use("reader", "save_wiki_section", { id: "cases", skip: "别的" })).toMatchObject({ isError: true });
  expect(listSections(app, "shop").find(s => s.id === "cases")!.skip).toBe("只对一个用户成立的处理");
  expect(await use("editor", "save_wiki_section", { id: "cases", limits: { chars: 1800 } })).not.toMatchObject({ isError: true });
  expect(listSections(app, "shop").find(s => s.id === "cases")!.limits).toEqual({ chars: 1800 });
  expect((await use("editor", "list_wiki_sections", {})).text).toContain("- cases「排查案例」（cases/，0 页）");
  expect((await use("editor", "list_wiki_sections", { section: "cases" })).text).toContain("## 先看哪里");
  expect((await use("editor", "submit_outline", { sections: ["a", "b", "c"].map(id => ({ ...section, id })) })).text).toContain("只在规划收录提纲的运行里用");

  const { prepareRun } = await import("../../../../src/kernel/agent/run/runner.ts");
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  const system = async (spaceId: string) => {
    const r = await createRun(app, { kind: "ask", spaceId, userId: "reader", title: "问答" });
    return (await prepareRun(app, { role: "assistant", runId: r.id, task: "退款没到账怎么查", spaceId, spaces: [spaceId], actor: { role: "assistant" }, scene: { kind: "ask", chat: false } } as never)).system;
  };
  expect(await system("shop")).toContain(await outlineDirectory(app, "shop"));
  expect(await outlineDirectory(app, "shop")).toContain("- 排查案例（cases/，0 页）：报错、不生效");
  await addMember(app, "blank", "reader", "reader");
  expect(await system("blank")).not.toContain("Wiki 栏目");
});

it("到了栏目的复查周期还没改过也没查过的页进巡检；别的页不进", async () => {
  await writePage(app, "shop", "rules/refund", { meta: { title: "退款规则", summary: "", kind: "reference", section: "rules" }, body: "七天内可退。" }, { actor: "user" });
  await writePage(app, "shop", "faq/other", { meta: { title: "别的", summary: "", kind: "guide", section: "faq" }, body: "没有复查周期。" }, { actor: "user" });
  const days = listSections(app, "shop").find(s => s.id === "rules")!.recheck!;
  expect(await pagesToCheck(app, "shop", Date.now() + (days - 1) * DAY)).toEqual([]);
  expect(await pagesToCheck(app, "shop", Date.now() + (days + 1) * DAY)).toEqual([expect.objectContaining({ slug: "rules/refund", note: `已到栏目「规则和口径」规定的 ${days} 天复查周期` })]);
  // 改页面不写 section，保持原来的栏目；数据库里的哈希变了就重新读。
  await writePage(app, "shop", "rules/refund", { meta: { title: "退款规则", summary: "", kind: "reference" }, body: "七天内可以自己退。" }, { base: pageBase(app, "shop", "rules/refund"), actor: "user" });
  expect(await outlineDirectory(app, "shop")).toContain("规则和口径（rules/，1 页）");
});

it("规划用强的那一组；人点名的、给角色或写作这一类设的仍然以人为准", async () => {
  const { agents } = app.config, base = await createRun(app, { kind: "wiki-plan", spaceId: "shop", userId: "owner", title: "规划", input: {} });
  agents.profiles = ["weak", "strong"].map(id => agentProfileSchema.parse({ id, transport: "acp", command: process.execPath, model: `model-${id}` }));
  agents.default = "weak";
  agents.groups = [{ id: "strong", name: "强", items: [{ profile: "strong" }] }] as never;
  expect(await plannerAI(app, base, "owner")).toMatchObject({ profileId: "strong" });
  expect(await plannerAI(app, { ...base, input: { ai: { profile: "weak" } } }, "owner")).toEqual({});
  agents.roles["wiki-planner"] = "weak";
  expect(await plannerAI(app, base, "owner")).toEqual({});
  delete agents.roles["wiki-planner"];
  await run(app.db, "delete from runs where id = ?", base.id);
});
