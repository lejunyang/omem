import { resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { viewText } from "../../../../src/kernel/asks/ui-blocks.ts";
import { addRunEvent, cancelRun, createRun, startWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { agentProfileSchema, configPath, loadConfig, saveConfig } from "../../../../src/core/config.ts";
import { one, run as sql } from "../../../../src/core/db.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { startPolicyDraft } from "../../../../src/kernel/agent/prompt/ai-policy-proposal.ts";
import { runUser } from "../../../../src/kernel/identity/run-subjects.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
const fake = (id: string, model?: string) => agentProfileSchema.parse({ id, model, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "aware" } });
app.config.agents.profiles = [fake("writer"), fake("first", "gemini-neon"), fake("second", "gemini-flash")];
app.config.agents.groups.find(g => g.id === "strong")!.items = [{ profile: "writer" }];
app.config.agents.groups.find(g => g.id === "cheap")!.items = [{ profile: "writer" }];
await saveConfig(app.config, app.home);
const ctx: ToolContext = { app, userId: "owner", spaceId: "personal", spaces: null, runId: null, actor: "agent", tools: null, role: "assistant" };
const draft = { changes: [{ class: "routine", addDeny: ["model:gemini"], addUse: ["cheap"], order: "fixed", strict: true }], unmatched: ["按费用自动报销"] };
// The scripted ACP backend calls the writer's single MCP tool with the supplied structured draft.
const sentence = (words: string, proposed: unknown = draft) => words + "\n@call propose_ai_policy " + JSON.stringify({ draft: proposed });
const server = await startServer(app, { port: 0, quiet: true });
const post = (url: string, payload: Record<string, unknown>) => server.inject({ method: "POST", url, payload });
async function propose(text: string) {
  const res = await post("/api/ai/policy/propose", { text });
  expect(res.statusCode, res.body).toBe(200);
  return waitForRun(app, res.json().runId);
}
const askFor = async (text: string) => {
  const r = await propose(text);
  expect(r.status, r.error ?? "").toBe("done");
  return getAsk(app, String(r.output.askId));
};

beforeAll(async () => {
  for (const [kind, profile] of [["ingest", "first"], ["archive", "second"], ["ask", "first"]] as const) {
    const r = await createRun(app, { userId: "owner", kind, title: "先前的选择" });
    await sql(app.db, "update runs set status='done' where id=?", r.id);
    await addRunEvent(app, r.id, "status", { choice: { picked: profile + " · gemini-neon" } });
  }
  await startWorker(app);
});
afterAll(() => server.close());

it("设置接口通过强组和 MCP 起草，展开跨后端的排除并按类别统计，放弃不写配置", async () => {
  const before = readFileSync(configPath(app.home), "utf8");
  const ask = await askFor(sentence("日常整理只用省组，不用 Gemini，按费用自动报销"));
  const summary = viewText(ask.ui!.view!);
  expect(summary).toContain("first · gemini-neon");
  expect(summary).toContain("second · gemini-flash");
  expect(summary).toContain("近 7 天有 2 次");
  expect(summary).toContain("按费用自动报销");
  expect(readFileSync(configPath(app.home), "utf8")).toBe(before);
  await expect(answerAsk(app, ask.id, { by: "member", choice: 0 })).rejects.toMatchObject({ status: 403 });
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  const refused = await post(`/api/asks/${ask.id}/answer`, { choice: 2 });
  expect(refused.statusCode, refused.body).toBe(200);
  expect(readFileSync(configPath(app.home), "utf8")).toBe(before);
}, 60000);

it("修改原话重新预览，仅确认新卡后写规则及原话，重复点击只写一次", async () => {
  const before = structuredClone(app.config.agents.policy);
  const ask = await askFor(sentence("日常整理不用 Gemini"));
  await answerAsk(app, ask.id, { by: "owner", choice: 1 });
  const edit = (await one<{ id: string }>(app.db, "select id from asks where json_extract(context,'$.handler')='ai-policy-revise' and status='pending'"))!;
  const words = sentence("日常整理只用省组", { changes: [{ class: "routine", addUse: ["cheap"], strict: true }] });
  await answerAsk(app, edit.id, { by: "owner", value: { text: words } });
  const child = (await one<{ id: string }>(app.db, "select id from runs where parent_id=?", ask.runId))!;
  const updated = await waitForRun(app, child.id);
  expect(updated.status, updated.error ?? "").toBe("done");
  const id = String(updated.output.askId);
  expect(app.config.agents.policy).toEqual(before);
  const saved = await post(`/api/asks/${id}/answer`, { choice: 0 });
  expect(saved.statusCode, saved.body).toBe(200);
  expect((await post(`/api/asks/${id}/answer`, { choice: 0 })).statusCode).toBe(409);
  expect(loadConfig(app.home).agents.policy.classes.routine).toMatchObject({ use: ["cheap"], deny: [], strict: true, said: [{ text: words, at: expect.any(String) }] });
}, 90000);

it("确认旧卡时检测其他进程写入的配置，保留后来保存的规则", async () => {
  const ask = await askFor(sentence("日常整理再排除 Gemini"));
  const path = configPath(app.home);
  const disk = JSON.parse(readFileSync(path, "utf8"));
  disk.agents.policy.deny = ["backend:claude"];
  writeFileSync(path, JSON.stringify(disk));
  const stale = await post(`/api/asks/${ask.id}/answer`, { choice: 0 });
  expect(stale.statusCode, stale.body).toBe(409);
  expect(loadConfig(app.home).agents.policy.deny).toEqual(["backend:claude"]);
}, 60000);

it("未授权成员不能起草，主助手不能直接递交模型改动", async () => {
  const member = await createUser(app, { id: "member", name: "成员", role: "member" });
  const token = await createApiToken(app, member.id, "测试");
  const denied = await server.inject({ method: "POST", url: "/api/ai/policy/propose", headers: { authorization: "Bearer " + token }, payload: { text: "改规则" } });
  expect(denied.statusCode).toBe(403);
  expect((await callTool({ ...ctx, userId: "member" }, "propose_ai_policy", { text: "日常整理不要用 Gemini" })).isError).toBe(true);
  expect((await callTool(ctx, "propose_ai_policy", { draft })).isError).toBe(true);
  const text = sentence("没有对应设置的要求", { changes: [], unmatched: ["没有对应设置的要求"] });
  const result = await callTool(ctx, "propose_ai_policy", { text });
  expect(result.isError, result.text).toBe(false);
  const row = (await one<{ id: string }>(app.db, "select id from runs where kind='ai-policy-draft' and json_extract(input,'$.text')=?", text))!;
  const done = await waitForRun(app, row.id);
  expect(done.status, done.error ?? "").toBe("done");
  expect((await getAsk(app, String(done.output.askId))).options.map(o => o.label)).toEqual(["改一下", "不改"]);
}, 60000);

it("授权编辑者在自己的空间起草和修改，撤权后旧卡不能写设置", async () => {
  const userId = "policy-editor";
  await createUser(app, { id: userId, name: "小林" });
  const headers = { authorization: "Bearer " + await createApiToken(app, userId, "测试") };
  const send = (text: string) => server.inject({ method: "POST", url: "/api/ai/policy/propose", headers, payload: { text } });
  const grant = (cap: string) => sql(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow','0','owner')", userId, cap);
  await grant("settings.ai.view");
  expect((await send("改一下规则")).statusCode).toBe(403);
  await grant("settings.ai.edit");
  const before = readFileSync(configPath(app.home), "utf8");
  const r = await send(sentence("整理不用 Gemini"));
  expect(r.statusCode, r.body).toBe(200);
  const job = await waitForRun(app, r.json().runId);
  expect(job.status, job.error ?? "").toBe("done");
  const spaceId = personalSpaceId(userId);
  expect(job.spaceId).toBe(spaceId);
  expect(job.input.spaces).toEqual([spaceId]);
  expect(await runUser(app, job.id)).toBe(userId);
  const ask = await getAsk(app, String(job.output.askId));
  expect(ask.userId).toBe(userId);
  expect(ask.answerers).toEqual([userId]);
  await expect(answerAsk(app, ask.id, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 403 });
  await answerAsk(app, ask.id, { by: userId, choice: 1 });
  const edit = (await one<{ id: string }>(app.db, "select id from asks where run_id=? and user_id=? and status='pending'", job.id, userId))!;
  await answerAsk(app, edit.id, { by: userId, value: { text: sentence("日常整理不用 Gemini") } });
  const revised = (await one<{ id: string }>(app.db, "select id from runs where parent_id=?", job.id))!;
  const child = await waitForRun(app, revised.id);
  expect(child.status, child.error ?? "").toBe("done");
  expect(await runUser(app, child.id)).toBe(userId);
  const askId = String(child.output.askId);
  const revoke = (n: number) => sql(app.db, "update member_capability_overrides set revoked=? where user_id=? and capability='settings.ai.edit'", n, userId);
  await revoke(1);
  await expect(answerAsk(app, askId, { by: userId, choice: 0 })).rejects.toMatchObject({ status: 403 });
  expect((await getAsk(app, askId)).status).toBe("pending");
  expect(readFileSync(configPath(app.home), "utf8")).toBe(before);
  await revoke(0);
  await expect(() => startPolicyDraft(app, "换人", "owner", job.id)).rejects.toThrow("自己的运行");
  await answerAsk(app, askId, { by: userId, choice: 0 });
  expect(await one(app.db, "select actor from audit_events where action='settings.update' and json_extract(detail,'$.askId')=?", askId)).toEqual({ actor: userId });
}, 90000);

it("未知的组不会生成可保存的提案", async () => {
  const r = await propose(sentence("用一个没有配置的组", { changes: [{ class: "writing", addUse: ["unknown"] }] }));
  expect(r.status).toBe("failed");
  expect(r.output.askId).toBeUndefined();
}, 60000);

it("在原类别规则上增减选择，保留顺序、严格模式、其他类别和来源记录", async () => {
  const prior = { text: "写作使用标准组", at: "2026-11-20T00:00:00.000Z" };
  const original = { use: ["standard"], deny: ["backend:claude", "model:gemini"], order: "fixed", strict: true, said: [prior] };
  const { policy } = app.config.agents;
  const installed = await server.inject({ method: "PUT", url: "/api/ai/policy", payload: { ...policy, classes: { ...policy.classes, writing: original } } });
  expect(installed.statusCode, installed.body).toBe(200);
  const routine = structuredClone(app.config.agents.policy.classes.routine);
  const text = sentence("写作改用强组，可以用 Gemini", { changes: [{ class: "writing", removeUse: ["standard"], addUse: ["strong"], removeDeny: ["model:gemini"] }] });
  const ask = await askFor(text);
  expect(viewText(ask.ui!.view!)).toContain("取消排除：Gemini 系列模型");
  expect(app.config.agents.policy.classes.writing).toEqual(original);
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  const saved = loadConfig(app.home).agents.policy;
  expect(saved.classes.writing).toEqual({ ...original, use: ["strong"], deny: ["backend:claude"], said: [prior, { text, at: expect.any(String) }] });
  expect(saved.classes.routine).toEqual(routine);
}, 60000);

it("预览用人话写具体的 AI，倾向不写成规则，提示设置里指定的 AI 会被挡住", async () => {
  app.config.longTasks.supervisor = { profile: "second" };
  try {
    const ask = await askFor(sentence("长任务跟进只用 first 的 neon，写作优先 first", {
      changes: [{ class: "supervise", addUse: ["ai:first · gemini-neon"] }], prefer: ["写作优先 first"] }));
    const view = ask.ui!.view!;
    const summary = viewText(view);
    expect(summary).toContain("可选范围：first · gemini-neon");
    expect(summary).not.toContain("· ·");
    expect(summary).not.toContain("ai:");
    // The rule sits in the class's box as a sentence, not in label/value tiles.
    expect(view.some(c => c.type === "fields")).toBe(false);
    expect(summary).toContain("设置里指定的这些 AI 会被新规则挡住");
    expect(summary).toContain("长任务跟进用的 AI：second（长任务跟进）");
    expect(summary).toContain("这些是倾向，没有写成规则");
    expect(summary).toContain("写作优先 first");
    await answerAsk(app, ask.id, { by: "owner", choice: 2 });
  } finally {
    app.config.longTasks.supervisor = undefined;
  }
}, 60000);

it("保存总体偏好时提示把硬性要求转成规则", async () => {
  const submit = (guidance: string) => server.inject({ method: "PUT", url: "/api/settings",
    payload: { agents: { routing: { ...app.config.agents.routing, guidance } } } });
  const before = structuredClone(app.config.agents.policy);
  for (const text of ["禁止使用", "不要用", "别用", "只用", "必须用"]) {
    const res = await submit(text + "某个后端");
    expect(res.statusCode).toBe(200);
    expect(res.json().guidanceWarning).toContain("转成规则");
  }
  expect((await submit("优先考虑标准组")).json().guidanceWarning).toBeUndefined();
  expect(app.config.agents.policy).toEqual(before);
});

it("类别改名不改引用，档案、规则还在使用时不能删除，解除后可删除并重载", async () => {
  const { saveRule } = await import("../../../../src/loops/rules/store.ts");
  const { saveAgentSpec, saveRaw } = await import("../../../../src/kernel/agent/prompt/specs.ts");
  const original = structuredClone(app.config.agents.policy);
  const put = (payload: object) => server.inject({ method: "PUT", url: "/api/ai/policy", payload });
  const view = async () => (await server.inject({ method: "GET", url: "/api/ai/policy" })).json();
  const id = "custom-digest" as const;
  const draft = { ...original, categories: { [id]: { name: "每周汇总" } }, assign: { "agent:schedule": id } };
  expect((await put(draft)).statusCode).toBe(200);
  expect((await view()).classes[id]).toMatchObject({ name: "每周汇总", kinds: ["agent:schedule"], builtin: false });
  expect(loadConfig(app.home).agents.policy.assign?.["agent:schedule"]).toBe(id);
  const spec = { name: "digest-example", description: "整理进展", prompt: "整理进展", class: id };
  saveAgentSpec(app, spec, "user");
  draft.categories[id].name = "每月汇总";
  expect((await put(draft)).statusCode).toBe(200);
  expect((await view()).classes[id].name).toBe("每月汇总");
  const blocked = await put(original);
  expect(blocked.statusCode).toBe(409);
  expect(blocked.body).toContain("档案");
  expect(saveAgentSpec(app, { name: spec.name, class: null }, "user").class).toBeUndefined();
  const def = { name: "项目进展", description: "整理进展", trigger: { event: "schedule" as const, cron: "5 8 * * 1" },
    actions: [{ type: "agent" as const, spec: "assistant", reply: "none" as const, category: id }] };
  await expect(saveRule(app, def, "agent", "owner")).rejects.toThrow("指定任务类别");
  const saved = await saveRule(app, def, "user", "owner");
  const edited = await saveRule(app, { ...def, id: saved.id, actions: [{ type: "notify" }, { ...def.actions[0], category: undefined }] }, "agent", "owner");
  expect(edited.actions[1]).toMatchObject({ category: id });
  expect((await put(original)).body).toContain("规则");
  const pending = await createRun(app, { kind: "rule-fire", title: "延时交办", userId: "owner", input: { actions: def.actions },
    notBefore: new Date(Date.now() + 3_600_000).toISOString() });
  await saveRule(app, { ...def, id: saved.id, actions: [{ ...def.actions[0], category: undefined }] }, "user", "owner");
  expect((await put(original)).body).toContain("未结束的任务");
  await cancelRun(app, pending.id);
  expect((await put(original)).statusCode).toBe(200);
  expect((await view()).classes[id]).toBeUndefined();
  expect(loadConfig(app.home).agents.policy.categories?.[id]).toBeUndefined();
  expect(() => saveAgentSpec(app, spec, "user")).toThrow("找不到任务类别");
  expect(() => saveRaw(app, "agent", spec.name, "---\ndescription: 整理进展\nclass: custom-digest\n---\n正文")).toThrow("找不到任务类别");
  await expect(saveRule(app, def, "user", "owner")).rejects.toThrow("找不到任务类别");
});
