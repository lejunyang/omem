import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, toolList } from "../../../../../src/agents/tools.ts";
import { run, dbLater } from "../../../../../src/core/db.ts";
import { listOutputs } from "../../../../../src/kernel/agent/answer/check/outputs.ts";
import { withOutputs } from "../../../../../src/kernel/agent/answer/check/running.ts";
import { runChecks } from "../../../../../src/kernel/agent/answer/check/store.ts";
import { saveAnswer } from "../../../../../src/kernel/agent/answer/files.ts";
import { addRunEvent, createRun, getRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { setDecisionFetchForTests } from "../../../../../src/kernel/asks/decision.ts";
import { loadPlugins, trustPlugin, untrustPlugin } from "../../../../../src/kernel/modules/plugins/registry.ts";
import { pluginWrites } from "../../../../../src/kernel/modules/plugins/tool-writes.ts";
import type { ToolContext } from "../../../../../src/kernel/tools/context.ts";
import { testApp } from "../../../../helpers.ts";
import { CONCLUSION, fakeDecisions, noConclusion } from "./fake-decisions.ts";

const LONG = "【排查结论】14:05 触发退款接口错误率报警，经排查为下游支付通道超时所致，共 37 次，均已自动重试成功。";
const GOOD = "37 笔退款晚到账，已恢复，不用处理。\n\n支付通道超时了一阵子，这些退款系统已经自动补上，用户不用重新申请。";

/** 插件写给人看的内容登记了 `writes` 就会查（docs/v2/kernel/output-check.md 第 2 节）：在 omem 里跑的和隔离进程里跑的一样。 */
describe("插件工具的输出检查", async () => {
  const app = await testApp();
  app.config.answers.outputs = Object.fromEntries(["ticketa", "ticketb"].map(id => [`${id}:${id}_comment`, { template: "brief" }]));
  fakeDecisions(app, noConclusion);
  saveAnswer(app, "templates", "brief", { name: "简报", first: "结论", checks: [CONCLUSION], check: "revise", body: "第一句写结论。" });
  const dir = (id: string) => join(app.home, "plugins", id);
  for (const id of ["ticketa", "ticketb"]) {
    mkdirSync(dir(id), { recursive: true });
    writeFileSync(join(dir(id), "plugin.yaml"), `id: ${id}\nname: 需求系统\npermissions: { write: true }\n`);
    writeFileSync(join(dir(id), "server.mjs"), `export default function register(api) {
  api.tool({ name: "${id}_comment", description: "评论一张单子", schema: api.z.object({ ticket: api.z.string(), comment: api.z.string() }), write: true,
    writes: { kind: "message", label: "单子评论", field: "comment", target: "ticket" },
    handler: async (ctx, a) => { const n = ((await ctx.store.get("c", "n"))?.n ?? 0) + 1; await ctx.store.put("c", "n", { n }); return "第 " + n + " 条：" + a.comment.slice(0, 4); } });
}`);
  }
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  afterAll(async () => {
    setDecisionFetchForTests(null);
    for (const id of ["ticketa", "ticketb"]) await untrustPlugin(app, id);
    app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it.each([["ticketa", "isolated"], ["ticketb", "inprocess"]] as const)("%s（%s）：没过的退回，改好的只写一次", async (id, mode) => {
    expect((await trustPlugin(app, id, mode)).runMode).toBe(mode);
    const name = `${id}_comment`, output = `${id}:${name}`;
    expect(listOutputs(app).find(o => o.id === output)).toEqual({ id: output, kind: "message", label: "单子评论", tools: [name], set: { template: "brief" }, template: { id: "brief", name: "简报" }, mode: "revise" });
    const { id: runId } = await createRun(app, { userId: "owner", kind: "agent", title: "回单子", spaceId: "personal", input: {} });
    await run(app.db, "update runs set status='running' where id=?", runId);
    const ctx: ToolContext = { app, runId, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
    await withOutputs({ app, run: await getRun(app, runId), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, runId, type, data)), output: data => setRunOutput(app, runId, data) }, async () => {
      expect(await callTool(ctx, name, { ticket: "T1", comment: LONG })).toMatchObject({ isError: true, text: expect.stringContaining("还没写出去") });
      expect(await callTool(ctx, name, { ticket: "T1", comment: GOOD })).toMatchObject({ isError: false, text: "第 1 条：37 笔" });
    });
    expect(await runChecks(app, runId)).toEqual([expect.objectContaining({ output, target: "T1", outcome: "revised", revised: GOOD })]);
    await untrustPlugin(app, id);
    expect(toolList().some(t => t.name === name)).toBe(false);
    expect(listOutputs(app).some(o => o.id === output)).toBe(false);
  });

  it("写错的在注册时说清楚哪里不对", () => {
    const check = (writes: object, write = true) => () => pluginWrites("demo", { name: "demo_send", write, writes } as never, { text: {}, to: {} });
    const good = { kind: "message", label: "评论", field: "text", target: "to" };
    expect(check(good)()).toMatchObject({ output: "demo:demo_send", kind: "message", label: "评论" });
    expect(check(good, false)).toThrow("write: true");
    expect(check({ ...good, kind: "note" })).toThrow("message 或 document");
    expect(check({ ...good, label: "" })).toThrow("label");
    expect(check({ ...good, field: "body" })).toThrow("写的参数 body 不在 schema 里");
    expect(check({ ...good, target: "id" })).toThrow("写的参数 id 不在 schema 里");
  });
});
