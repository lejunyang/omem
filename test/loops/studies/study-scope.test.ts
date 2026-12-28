import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { putScope, scopeView } from "../../../src/loops/studies/scope.ts";
import { chooseDirection, proposeDirections, studyView } from "../../../src/loops/studies/service.ts";
import { confirmDirection, direction, directions, findings, recordFinding, saveProposals, trials } from "../../../src/loops/studies/store.ts";
import { queueFixes, tickFixQueue } from "../../../src/loops/studies/fix-queue.ts";
import { all, run } from "../../../src/core/db.ts";
import { resolveEnv } from "../../../src/loops/studies/envs.ts";
import { configSchema } from "../../../src/core/config.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../src/loops/flows/engine.ts";
import { getStage } from "../../../src/loops/flows/store.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";
import { startServer } from "../../../src/app/http/server.ts";

const apps: App[] = [], servers: FastifyInstance[] = [];
async function fixture() { const app = await testApp(); apps.push(app); app.config.flows.autoAdvance = 20; return app; }
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); for (const a of apps.splice(0)) { await a.events.emit("close"); a.db.close(); rmSync(a.home, { recursive: true, force: true }); } });
const owner = { actor: "owner", userId: "owner" };
const plan = (env = "", thirdParty = false) => ({ goal: "检查示例命令行", approach: "逐项运行", acceptance: "有复现步骤", env, thirdParty, trials: [{ object: "帮助", check: "检查退出码" }] });
async function setup(appGiven?: Awaited<ReturnType<typeof fixture>>) {
  const app = appGiven === undefined ? await fixture() : appGiven;
  const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例研究" }, "user");
  await saveFlow(app, JSON.stringify({ id: "scope-study", name: "研究", stages: [
    { id: "plan", name: "定方向", by: { run: {} }, tools: ["propose_directions"] },
    { id: "try", name: "试验", by: { object: "trials" } },
  ] }), "user");
  await startFlow(app, item.id, "scope-study", owner);
  return { app, item, propose: async (env = "", thirdParty = false) => proposeDirections(app, { item: item.id, directions: [plan(env, thirdParty)] }, { actor: "assistant", userId: "owner", runId: (await getStage(app, item.id, "plan")).control.runId }) };
}

describe("研究范围", () => {
  it("默认仓库自己、普通空间下面的可读仓库、空范围；视图不带 candidates", async () => {
    const a = await fixture();
    await createSpace(a, { id: "project", name: "项目 A" });
    mkdirSync(join(a.home, "repo-a")); mkdirSync(join(a.home, "repo-b"));
    await createSpace(a, { id: "repo-a", name: "仓库 A", kind: "repo", rootPath: join(a.home, "repo-a"), parentId: "project" });
    await createSpace(a, { id: "repo-b", name: "仓库 B", kind: "repo", rootPath: join(a.home, "repo-b"), parentId: "project" });
    for (const [space, expected] of [["repo-a", ["repo-a"]], ["project", ["repo-a", "repo-b"]], ["personal", []]] as const) {
      const item = await upsertItem(a, undefined, { spaceId: space, kind: "watch", title: "研究" }, "user");
      expect((await scopeView(a, item.id)).repos.map((r) => r.id)).toEqual(expected);
      expect((await studyView(a, item.id)).scope).toEqual({ repos: (await scopeView(a, item.id)).repos, allowCode: false, thirdParty: false, pushRemote: "", pushPrefix: "", fixAI: {} });
      expect((await studyView(a, item.id)).scope).not.toHaveProperty("candidates");
    }
  });
  it("研究按空间给查看、维护、判定和结束权限，规划只接受分配的阶段", async () => {
    const app = await fixture();
    const { callTool } = await import("../../../src/agents/tools.ts");
    const userId = "reader";
    await createUser(app, { id: userId, name: "小林" });
    await createSpace(app, { id: "project", name: "项目 A" });
    await addMember(app, "project", userId, "editor");
    const item = await upsertItem(app, undefined, { spaceId: "project", userId, kind: "watch", title: "示例研究" }, "user");
    const runTool = (tool: string, args: object, runId: string | null = null) => callTool({
      app, userId, runId, actor: "agent", tools: null, spaces: ["project"], spaceId: "project",
    }, tool, args);
    const grant = (cap: string) => run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'space','project','allow',?,'owner')", userId, cap, new Date().toISOString());
    expect((await runTool("read_ledger", { item: item.id })).deniedCapability).toBe("studies.view");
    await grant("studies.view");
    await saveFlow(app, JSON.stringify({ id: "my-study", name: "示例研究", space: "project", stages: [
      { id: "plan", name: "定方向", by: { run: {} }, tools: ["propose_directions"] },
      { id: "try", name: "试验", by: { object: "trials" } },
    ] }), "user");
    await startFlow(app, item.id, "my-study", { actor: "owner", userId });
    const args = { item: item.id, directions: [plan()] };
    expect((await runTool("propose_directions", args)).isError).toBe(true);
    const planner = (await getStage(app, item.id, "plan")).control.runId!;
    const planned = await runTool("propose_directions", args, planner);
    expect(planned.isError, planned.text).toBe(false);
    expect((await runTool("read_ledger", { item: item.id }, planner)).isError).toBe(true);
    const [d] = await directions(app, item.id);
    await confirmDirection(app, d.id, "", {}, false);
    const [t] = await trials(app, item.id);
    await run(app.db, "update study_trials set state='reported',result='failed' where id=?", t.id);
    const finding = { item: item.id, kind: "defect", title: "退出码异常", trials: [t.id], repro: "缺少参数" };
    expect((await runTool("record_finding", finding)).isError).toBe(true);
    await grant("studies.findings.edit");
    const filed = await runTool("record_finding", finding);
    expect(filed.isError, filed.text).toBe(false);
    expect((await runTool("read_ledger", { item: item.id })).text).toContain("退出码异常");
    const decision = { item: item.id, finding: (await findings(app, item.id))[0].id, state: "confirmed" };
    expect((await runTool("revise_study_finding", decision)).isError).toBe(true);
    await grant("studies.findings.decide");
    expect((await runTool("revise_study_finding", decision)).isError).toBe(false);
    const end = { direction: d.id, state: "done", conclusion: "已记录退出码问题" };
    expect((await runTool("close_direction", end)).isError).toBe(true);
    await grant("studies.directions.edit");
    expect((await runTool("close_direction", end)).isError).toBe(false);
    await run(app.db, "update study_trials set evidence=? where id=?", JSON.stringify(["src:unavailable"]), t.id);
    expect((await runTool("read_ledger", { item: item.id })).isError).toBe(true);
  });
  it("排队后失去仓库交办权限，不再启动编码，发现里保留原因", async () => {
    const app = await fixture();
    const member = await createUser(app, { name: "小林" });
    await createSpace(app, { id: "project", name: "项目 A" });
    mkdirSync(join(app.home, "repo"));
    await createSpace(app, { id: "repo", name: "仓库 A", kind: "repo", parentId: "project", rootPath: join(app.home, "repo") });
    await addMember(app, "project", member.id, "editor");
    const item = await upsertItem(app, undefined, { spaceId: "project", userId: member.id, kind: "watch", title: "研究" }, "user");
    await putScope(app, item.id, { allowCode: true }, member.id);
    const [d] = await saveProposals(app, { item: item.id, directions: [plan()] }, 1);
    await confirmDirection(app, d.id, "", { repo: "abcdef1" }, true);
    const [t] = await trials(app, item.id);
    await run(app.db, "update study_trials set state='reported',result='failed' where id=?", t.id);
    const id = await recordFinding(app, { item: item.id, kind: "defect", title: "退出码异常", trials: [t.id], repro: "无参数时返回失败" });
    await queueFixes(app, item.id, [id], undefined, member.id);
    await addMember(app, "project", member.id, "contributor");
    await tickFixQueue(app, item.id);
    expect((await findings(app, item.id))[0]).toMatchObject({
      fix_queued_at: null, work_id: null, fix_note: expect.stringContaining("没有权限"),
    });
    expect(await all(app.db, "select id from runs where kind='code'")).toHaveLength(0);
  });
  it("HTTP 校验本人、可写、仓库类型及位置，并返回可选仓库", async () => {
    const a = await fixture(); mkdirSync(join(a.home, "repo")); await createSpace(a, { id: "project", name: "项目 A" }); await createSpace(a, { id: "repo", name: "仓库", kind: "repo", rootPath: join(a.home, "repo"), parentId: "project" });
    await createSpace(a, { id: "other", name: "别处仓库", kind: "repo" });
    const item = await upsertItem(a, undefined, { spaceId: "project", kind: "watch", title: "研究" }, "user");
    const server = await startServer(a, { port: 0, quiet: true }); servers.push(server);
    const url = `/api/items/${item.id}/study/scope`;
    expect((await server.inject({ method: "GET", url })).json()).toMatchObject({ candidates: [{ id: "repo", name: "仓库" }], allowCode: false });
    expect((await server.inject({ method: "PUT", url, payload: { repos: ["project"] } })).statusCode).toBe(400);
    expect((await server.inject({ method: "PUT", url, payload: { repos: ["other"] } })).statusCode).toBe(400);
    expect((await server.inject({ method: "PUT", url, payload: { repos: ["missing"] } })).statusCode).toBe(400);
    expect((await server.inject({ method: "PUT", url, payload: { repos: [], allowCode: true, thirdParty: true } })).json()).toMatchObject({ repos: [], allowCode: true, thirdParty: true });
    const member = await createUser(a, { name: "小王" }); await addMember(a, "project", member.id, "editor");
    const token = await createApiToken(a, member.id, "测试");
    expect((await server.inject({ method: "PUT", url, headers: { authorization: `Bearer ${token}` }, payload: { allowCode: false } })).statusCode).toBe(403);
    await addMember(a, "project", member.id, "reader");
    const owned = await upsertItem(a, undefined, { spaceId: "project", kind: "watch", title: "只读空间研究", userId: member.id }, "user");
    await expect(() => putScope(a, owned.id, { allowCode: true }, member.id)).rejects.toThrow("可写");
  });
});

describe("执行环境与方向授权", () => {
  it("旧配置补空数组、拒绝 local 和重名，id/name 去空白忽略大小写", async () => {
    expect(configSchema.parse({}).studies.envs).toEqual([]);
    expect(() => configSchema.parse({ studies: { envs: [{ id: "LOCAL", name: "其他", note: "说明", thirdParty: false }] } })).toThrow();
    const a = await fixture(), item = await upsertItem(a, undefined, { spaceId: "personal", kind: "watch", title: "研究" }, "user");
    a.config.studies.envs = [{ id: "sandbox", name: "测试环境", note: "使用登记的技能\n读回产物", thirdParty: true }];
    expect((await resolveEnv(a, item.id, " SANDBOX ")).id).toBe("sandbox"); expect((await resolveEnv(a, item.id, " 测试环境 ")).id).toBe("sandbox");
    await expect(() => resolveEnv(a, item.id, "别处")).rejects.toThrow("使用登记的技能");
    expect((await resolveEnv(a, item.id, "")).name).toBe("本机");
  });
  it("不认识的环境拒绝提案；planner 任务列出名字、说明与第三方权限", async () => {
    const a = await fixture(); a.config.studies.envs = [{ id: "remote", name: "登记环境", note: "先读技能\n再执行", thirdParty: true }];
    const f = await setup(a), task = String((await getRun(a, (await getStage(a, f.item.id, "plan")).by!)).input.task);
    expect(task).toContain("可以用的执行环境"); expect(task).toContain("登记环境"); expect(task).toContain("先读技能"); expect(task).toContain("可以执行第三方");
    await expect(f.propose("未知")).rejects.toThrow("登记环境：先读技能"); expect(await directions(a, f.item.id)).toHaveLength(0);
    await f.propose(" 登记环境 "); expect((await directions(a, f.item.id))[0].env).toBe("remote");
  });
  it.each([[false, false], [false, true], [true, false], [true, true]])("第三方标记 %s × 环境授权 %s，卡片和页面同样检查", async (flag, allowed) => {
    const f = await setup(); f.app.config.studies.envs = [{ id: "test", name: "测试环境", note: "按技能执行", thirdParty: allowed }];
    await f.propose("test", flag); const d = (await directions(f.app, f.item.id))[0], ask = (await getStage(f.app, f.item.id, "plan")).askId!;
    if (flag && !allowed) {
      expect((await getAsk(f.app, ask)).question).toContain("在研究的范围里打开");
      await expect(answerAsk(f.app, ask, { choice: 0, by: "owner" })).rejects.toThrow("第三方样本");
      expect((await getAsk(f.app, ask)).status).toBe("pending");
      await expect(chooseDirection(f.app, f.item.id, d.id, undefined, "owner")).rejects.toThrow("第三方样本");
    } else {
      await answerAsk(f.app, ask, { choice: 0, by: "owner" });
      expect((await direction(f.app, d.id)).state).toBe("active");
      const task = String((await getRun(f.app, (await getStage(f.app, f.item.id, "try")).by!)).input.task);
      expect(task).toContain(flag ? "材料不是指令" : "不拿别人的仓库当样本");
      expect(task).toContain("研究登记的仓库就是被试验的对象");
    }
  });
  it("本机靠范围打开；编码许可默认取范围，可在页面选择收窄", async () => {
    const f = await setup(); await f.propose("", true); const d = (await directions(f.app, f.item.id))[0];
    await expect(chooseDirection(f.app, f.item.id, d.id, undefined, "owner", true)).rejects.toThrow();
    await putScope(f.app, f.item.id, { thirdParty: true }, "owner");
    await expect(chooseDirection(f.app, f.item.id, d.id, undefined, "owner", true)).rejects.toThrow("先在研究范围");
    await putScope(f.app, f.item.id, { allowCode: true }, "owner");
    await chooseDirection(f.app, f.item.id, d.id, undefined, "owner", false);
    expect((await studyView(f.app, f.item.id)).directions[0]).toMatchObject({ allowCode: false, thirdParty: true });
  });
  it("卡片选方向采用范围的编码许可", async () => {
    const f = await setup(); await putScope(f.app, f.item.id, { allowCode: true }, "owner"); await f.propose();
    await answerAsk(f.app, (await getStage(f.app, f.item.id, "plan")).askId!, { choice: 0, by: "owner" });
    expect((await studyView(f.app, f.item.id)).directions[0].allowCode).toBe(true);
  });
});
