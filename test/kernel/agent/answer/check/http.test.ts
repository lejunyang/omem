import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { all } from "../../../../../src/core/db.ts";
import { addMember, createApiToken, createUser } from "../../../../../src/core/users.ts";
import { startServer } from "../../../../../src/app/http/server.ts";
import { setKey } from "../../../../../src/kernel/agent/ai/ai-keys.ts";
import { addCheck, noteRevised, settleCheck } from "../../../../../src/kernel/agent/answer/check/store.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { setDecisionFetchForTests } from "../../../../../src/kernel/asks/decision.ts";
import { testApp } from "../../../../helpers.ts";

let app: App, server: Awaited<ReturnType<typeof startServer>>;
beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: "manager", name: "管理员", role: "admin" });
  await createUser(app, { id: "xiaolin", name: "小林", role: "member" });
  await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  await addMember(app, "project", "xiaolin", "editor");
  server = await startServer(app, { port: 0, quiet: true });
}, 60_000);
afterEach(async () => {
  setDecisionFetchForTests(null);
  await server.close();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function call(userId: string, method: "GET" | "POST", url: string, payload?: object) {
  const r = await server.inject({ method, url, ...(payload ? { payload } : {}), headers: { authorization: "Bearer " + await createApiToken(app, userId) } });
  return { status: r.statusCode, body: r.json() };
}
const TEXT = "RefundService 报 PAY_TIMEOUT，已经恢复。支付通道超时了一阵子，这些退款系统已经自动补上，用户不用重新申请。";

it("各种途径：类型、有哪些工具、现在的设置和实际用的模板；只有能管 Agent 的人看得到", async () => {
  expect((await call("xiaolin", "GET", "/api/answers/outputs")).status).toBe(403);
  app.config.answers.outputs = { "lark-doc": { template: "alert" }, notify: { mode: "off" }, "wiki-page": { template: "gone" } };
  const { outputs, judge } = (await call("manager", "GET", "/api/answers/outputs")).body as { outputs: { id: string }[]; judge: boolean };
  expect(judge).toBe(false);
  expect(outputs[0]).toEqual({ id: "answer", kind: "message", label: "回答", tools: [], set: {}, template: null, mode: null });
  expect(outputs).toEqual(expect.arrayContaining([
    { id: "lark-doc", kind: "document", label: "飞书文档", tools: ["lark_doc_create", "lark_doc_update"], set: { template: "alert" }, template: { id: "alert", name: "报警通报" }, mode: "revise" },
    { id: "lark-message", kind: "message", label: "飞书消息", tools: ["lark_send", "lark_card"], set: {}, template: null, mode: null },
    expect.objectContaining({ id: "notify", mode: "off" }), expect.objectContaining({ id: "work-file", tools: expect.arrayContaining(["write_file", "save_note"]) }), expect.objectContaining({ id: "wiki-page", template: null, mode: null }),
  ]));
});

it("试一试：还没存的模板或“给谁看”加一段文字，给出每题怎么答；和保存用同一份校验，不留记录", async () => {
  const audience = { name: "产品运营", description: "不读代码", plain: 1, checks: [{ ask: "外行读得懂吗", yes: "讲的是影响", no: "全是排查细节", na: "这段是图注" }], body: "只写影响。" };
  expect((await call("xiaolin", "POST", "/api/answers/check", { text: TEXT, audience })).status).toBe(403);
  const plain = await call("manager", "POST", "/api/answers/check", { text: TEXT, audience });
  expect(plain.body).toEqual({ checked: true, answers: [], missing: "没有可用的决策模型", ms: expect.any(Number), problems: [] });

  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  let options: string[] = [];
  setDecisionFetchForTests((async (_url: string, init: RequestInit) => {
    const { questions: [q] } = JSON.parse(String(init.body)) as { questions: { name: string; choices: { value: string; description: string }[] }[] };
    options = q.choices.map(c => c.description);
    return new Response(JSON.stringify({ answers: [{ type: "choice", name: q.name, choice: "na", confidence: 0.92, probabilities: [{ value: "yes", probability: 0.05 }, { value: "no", probability: 0.03 }, { value: "na", probability: 0.92 }] }] }));
  }) as unknown as typeof fetch);
  const template = { name: "周报", for: "document", first: "结论", checks: [{ ask: "长短合适吗", yes: "合适", no: "太长", request: true }], body: "写结论。" };
  expect((await call("manager", "POST", "/api/answers/check", { text: TEXT, audience, template })).body).toMatchObject({
    checked: true, answers: [{ ask: "外行读得懂吗", said: "不适用", sure: 0.92, failed: false }], problems: [],
  });
  expect(options).toEqual(["讲的是影响", "全是排查细节", "这段是图注"]);
  expect((await call("manager", "POST", "/api/answers/check", { text: TEXT, template, request: "发票抬头还能改吗" })).body.answers).toEqual([expect.objectContaining({ ask: "长短合适吗" })]);
  expect(options).toEqual(["合适", "太长"]);
  expect((await call("manager", "POST", "/api/answers/check", { text: "太短了", template })).body).toMatchObject({ checked: false, problems: [], answers: [] });
  expect((await call("manager", "POST", "/api/answers/check", { text: TEXT, template: { name: "周报", body: "写结论。" } })).body.error).toContain("消息模板格式不对：first");
  expect((await call("manager", "POST", "/api/answers/check", { text: TEXT })).status).toBe(400);
  expect(await all(app.db, "select 1 from decisions union all select 1 from output_checks")).toEqual([]);
});

it("一次运行的记录和运行本身一样可见；经工具写出去的只给能看全部空间的人", async () => {
  const run = await createRun(app, { userId: "xiaolin", kind: "ask", title: "退款多久到账", spaceId: "project", input: {} });
  const other = await createRun(app, { userId: "owner", kind: "ask", title: "别人的", spaceId: "personal", input: {} });
  const one = { run_id: run.id, at: new Date(Date.now() - 2000).toISOString(), target: "", template: "answer", audience: "product-ops", mode: "revise" as const, text: "原来的", problems: [{ rule: "question" as const, text: "没写结论" }], answers: [], outcome: "returned" as const };
  const id = await addCheck(app, { ...one, output: "answer" });
  await noteRevised(app, id, "改后的", []);
  await settleCheck(app, { id, at: one.at }, "revised");
  await addCheck(app, { ...one, output: "lark-message", target: "oc_1", problems: [], outcome: "passed" });
  const mine = await call("xiaolin", "GET", `/api/runs/${run.id}/output-checks`);
  expect(mine.body.checks).toEqual([expect.objectContaining({ output: "answer", label: "回答", templateName: "问答", outcome: "revised", text: "原来的", revised: "改后的", revisedProblems: [], problems: [{ rule: "question", text: "没写结论" }] })]);
  expect(mine.body.checks[0].ms).toBeGreaterThanOrEqual(2000);
  expect((await call("owner", "GET", `/api/runs/${run.id}/output-checks`)).body.checks).toHaveLength(2);
  expect((await call("xiaolin", "GET", `/api/runs/${other.id}/output-checks`)).status).toBeGreaterThanOrEqual(403);

  expect((await call("xiaolin", "GET", "/api/insights/output-checks")).status).toBe(403);
  await addCheck(app, { ...one, at: new Date(Date.now() - 40 * 86400_000).toISOString(), output: "answer" });
  expect((await call("owner", "GET", "/api/insights/output-checks?days=7")).body).toEqual({ days: 7, rows: [
    { output: "answer", label: "回答", template: "answer", templateName: "问答", checked: 1, failed: 1, returned: 1, fixed: 1, original: 0, lost: 0, ms: expect.any(Number) },
    { output: "lark-message", label: "飞书消息", template: "answer", templateName: "问答", checked: 1, failed: 0, returned: 0, fixed: 0, original: 0, lost: 0, ms: expect.any(Number) },
  ] });
  expect((await call("owner", "GET", "/api/insights/output-checks?days=60")).body.rows[0].checked).toBe(2);
  expect((await call("owner", "GET", "/api/insights/output-checks?days=0")).status).toBe(400);
});
