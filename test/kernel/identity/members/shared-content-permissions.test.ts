import { expect, it } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { defineMetric, getMetric } from "../../../../src/context/metrics/metrics.ts";
import { addQuestions } from "../../../../src/context/wiki/questions.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { saveSkill, saveSkillFile } from "../../../../src/kernel/agent/prompt/specs.ts";
import { can, saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { testApp } from "../../../helpers.ts";

it("单项工作指标授权可用网页和工具，不能改未授权空间；整批决定记在操作人名下", async () => {
  const app = await testApp();
  const who = "reader", a = "space-a", b = "space-b";
  await createUser(app, { id: who, name: "成员" });
  await createSpace(app, { id: a, name: "项目甲" });
  await createSpace(app, { id: b, name: "项目乙" });
  await saveRole(app, { id: "metric-keeper", scope: "space", name: "维护指标", permissions: ["space.read", "metrics.edit"] });
  await addMember(app, a, who, "metric-keeper");
  await addMember(app, b, who, "reader");
  const proposal = (spaceId: string) => defineMetric(app, { name: "每日报名数" + spaceId, spaceId, query: "读取日报", why: "每天看变化", schedule: "daily" }, { by: "agent", userId: who });
  const one = await proposal(a), two = await proposal(b);
  const server = await startServer(app, { port: 0, quiet: true });
  const headers = { authorization: "Bearer " + await createApiToken(app, who, "测试") };
  const ctx: ToolContext = { app, userId: who, runId: null, actor: "user", spaceId: a, spaces: [a, b], tools: null };
  const decide = (ids: string[]) => server.inject({ method: "POST", url: "/api/metrics/decide", headers, payload: { ids, status: "active" } });
  try {
    expect(await can(app, who, "memory.write", a)).toBe(false);
    expect((await decide([one.id, two.id])).statusCode).toBe(403);
    expect((await getMetric(app, one.id))?.status).toBe("proposed");
    expect((await decide([one.id])).statusCode).toBe(200);
    expect(await all(app.db, "select user_id,choice from owner_choices where kind='metric'")).toEqual([{ user_id: who, choice: "keep" }]);
    expect((await server.inject({ method: "PUT", url: "/api/metrics/" + two.id, headers, payload: { status: "paused" } })).statusCode).toBe(403);
    const args = { name: "每月收货数", why: "查看月报", query: "读取月报", space: a };
    const defined = await callTool(ctx, "metric_define", args);
    expect(defined.isError, defined.text).toBe(false);
    expect((await callTool(ctx, "metric_record", { metric: one.id, points: [{ value: 3 }] })).isError).toBe(false);
    expect((await callTool(ctx, "metric_record", { metric: two.id, points: [{ value: 4 }] })).isError).toBe(true);
    expect((await callTool(ctx, "metric_define", { ...args, id: two.id })).isError).toBe(true);
    expect((await callTool(ctx, "metric_define", { ...args, id: one.id, space: b })).isError).toBe(true);
    await addMember(app, a, who, "reader");
    expect((await callTool(ctx, "metric_read", { metric: one.id })).isError).toBe(false);
    expect((await callTool(ctx, "metric_record", { metric: one.id, points: [{ value: 5 }] })).isError).toBe(true);
  } finally { await server.close(); app.db.close(); }
});

it("只读核对可按空间看 Wiki 问题和覆盖，不授予写、全库提炼或受限材料", async () => {
  const app = await testApp(), user = "reviewer", a = "space-a", b = "space-b";
  await createUser(app, { id: user, name: "成员" });
  await createSpace(app, { id: a, name: "项目甲" }); await createSpace(app, { id: b, name: "项目乙" });
  await saveRole(app, { id: "wiki-reviewer", name: "只读核对", scope: "space", permissions: ["space.read", "wiki.review.view"] });
  await addMember(app, a, user, "wiki-reviewer"); await addMember(app, b, user, "reader");
  const [id] = await addQuestions(app, a, "guide", [{ question: "这条流程确认了吗？" }, { question: "不可见原文的内容", refs: ["src:unreadable"] }], { source: "writer" });
  await addQuestions(app, b, "guide", [{ question: "另一个空间的问题" }], { source: "writer" });
  const server = await startServer(app, { port: 0, quiet: true });
  const headers = { authorization: "Bearer " + await createApiToken(app, user, "测试") };
  try {
    const results = await server.inject({ url: "/api/wiki/" + a + "/questions", headers });
    expect(results.statusCode).toBe(200);
    expect(results.json().counts).toEqual({ guide: 1 });
    expect(results.json().questions.map((q: { id: string }) => q.id)).toEqual([id]);
    const [second] = await addQuestions(app, a, "another", [{ question: "验收后能撤销吗？" }], { source: "writer" });
    await run(app.db, "update wiki_questions set importance=1 where id=?", second);
    const questions = async (params: string) => (await server.inject({ url: "/api/wiki/" + a + "/questions?" + params, headers })).json();
    const page = await questions("offset=1&limit=1");
    expect(page).toMatchObject({ total: 2, questions: [{ id: second, runId: null, askId: null }], counts: { guide: 1, another: 1 } });
    expect(page.pending).toBeUndefined();
    expect(await questions("q=" + encodeURIComponent("不可见原文"))).toMatchObject({ total: 0, questions: [] });
    expect(await questions("limit=0")).toMatchObject({ total: 2, questions: [] });
    await run(app.db, "update wiki_questions set status='lapsed' where id=?", second);
    expect(await questions("status=lapsed&limit=1")).toMatchObject({ total: 1, lapsed: 1, questions: [{ id: second }] });
    expect((await server.inject({ url: "/api/wiki/" + a + "/coverage", headers })).statusCode).toBe(200);
    expect((await server.inject({ url: "/api/wiki/" + b + "/questions", headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: "/api/wiki/" + a + "/questions/" + id + "/drop", headers, payload: {} })).statusCode).toBe(403);
    expect((await server.inject({ url: "/api/distill/backlog", headers })).statusCode).toBe(403);
  } finally { await server.close(); app.db.close(); }
});

it("共享技能的网页和工具同样只展示已发布正文和文档：不带管理文件、草稿、其他空间或编辑权限", async () => {
  const app = await testApp(), user = "reader";
  await createUser(app, { id: user, name: "成员" });
  await createSpace(app, { id: "other", name: "其他空间" });
  for (const name of ["help", "unpublished", "elsewhere"]) await saveSkill(app, { name, description: "示例", body: name + " 正文", status: name === "unpublished" ? "draft" : "active" }, "user");
  await updateSpace(app, "other", { settings: { skills: ["elsewhere"] } });
  for (const path of ["references/guide.md", "scripts/report.js", "references/credentials.md", ".env"]) await saveSkillFile(app, "help", path, "文件：" + path, true);
  const server = await startServer(app, { port: 0, quiet: true });
  const headers = { authorization: "Bearer " + await createApiToken(app, user, "测试") };
  const ctx: ToolContext = { app, userId: user, runId: null, actor: "user", spaceId: "personal", spaces: null, tools: null };
  const get = (path: string) => server.inject({ url: "/api/skills" + path, headers });
  try {
    const list = (await get("")).json();
    expect(list.some((s: { name: string }) => ["unpublished", "elsewhere"].includes(s.name))).toBe(false);
    expect(list.find((s: { name: string }) => s.name === "help")).toMatchObject({ canEdit: false, canDelete: false });
    expect((await get("/help")).json()).toMatchObject({ body: "help 正文", files: ["references/guide.md"] });
    expect((await get("/help/files")).json().map((f: { path: string }) => f.path).sort()).toEqual(["SKILL.md", "references", "references/guide.md"]);
    expect((await get("/help/file?path=references/guide.md")).json().raw).toBe("文件：references/guide.md");
    for (const name of ["unpublished", "elsewhere"]) {
      expect((await get("/" + name + "/files")).statusCode).toBe(404);
      expect((await callTool(ctx, "read_skill", { name })).isError).toBe(true);
    }
    for (const path of ["scripts/report.js", "references/credentials.md", ".env"]) {
      expect((await get("/help/file?path=" + encodeURIComponent(path))).statusCode).toBe(404);
      expect((await callTool(ctx, "read_skill", { name: "help", file: path })).isError).toBe(true);
    }
    expect((await callTool(ctx, "read_skill", { name: "help", file: "references/guide.md" })).text).toContain("文件：references/guide.md");
    expect((await server.inject({ method: "PUT", url: "/api/skills/help/file", headers, payload: { path: "SKILL.md", raw: "修改" } })).statusCode).toBe(403);
  } finally { await server.close(); app.db.close(); }
});
