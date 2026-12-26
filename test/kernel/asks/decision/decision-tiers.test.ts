import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { all, one } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { keyPaused, markKeyPaused } from "../../../../src/kernel/agent/backends/capacity.ts";
import { routeGroups } from "../../../../src/kernel/agent/route-groups.ts";
import { decideScene, decideSceneMany, decisionReport } from "../../../../src/kernel/asks/decision-log.ts";
import { decide, decisionReady, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { testApp, testHome } from "../../../helpers.ts";

const model = (model: string) => ({ provider: "demo", model });
const question = { type: "yesno", instructions: "需要看吗？" } as const;
const options = { task: "ingest-precheck", stop: "no", threshold: 0.7, ref: "batch" };
let app: Awaited<ReturnType<typeof testApp>>;
const ask = () => decide(app, "项目 A", question, options);
const calls: string[] = [];
const response = (probability: number) => Response.json({ answers: [{ name: "q", type: "predicate", probability }] });
function fake(probabilities: Record<string, number>) {
  setDecisionFetchForTests(async (_url, init) => {
    const { model } = JSON.parse(String(init!.body));
    calls.push(model);
    return response(probabilities[model]);
  });
}

beforeEach(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "openai" }],
    decision: {
      tiers: { tiny: { models: ["a", "b", "c"].map(model) }, small: { models: [model("d")] } },
      routes: { "ingest-precheck": ["tiny", "small"] },
    },
  } }));
  setKey(app.home, "demo", "test-key");
  calls.length = 0;
});
afterEach(() => {
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("全体一致取最低把握，影子答反也只问一级，所有请求按原任务记账", async () => {
  app.config.ai.decision.tiers!.tiny.shadow = [model("e")];
  fake({ a: 0.1, b: 0.3, c: 0.2, e: 0.9 });
  const result = await ask();
  expect(result).toMatchObject({ choice: "no", confidence: 0.7, by: "demo · b" });
  expect(calls).toEqual(["a", "b", "c", "e"]);
  const rows = await all<{ id: string; group_id: string; adopted: number }>(app.db,
    'select id, group_id, tier, shadow, adopted, ref, choice from decisions order by "by"');
  expect(new Set(rows.map(r => r.group_id)).size).toBe(1);
  expect(rows.filter(r => r.adopted).map(r => r.id)).toEqual([result!.id]);
  expect(rows[3]).toMatchObject({ tier: 1, shadow: 1, adopted: 0, ref: "batch", choice: "yes" });
  expect(await all(app.db, "select task,lane,model,sends from model_sends order by model")).toEqual(
    calls.map(model => ({ task: options.task, lane: "P2", model, sends: 1 })));
});

it.each([
  ["all", [0.1, 0.1, 0.8], "d"],
  ["all", [0.1, 0.1, 0.31], "d"],
  ["all", [0.8, 0.9, 0.7], "d"],
  ["majority", [0.9, 0.1, 0.2], "c"],
  ["any", [0.9, 0.1, 0.9], "b"],
] as const)("%s 合议 %j，采用 %s 的答案", async (agree, [a, b, c], winner) => {
  app.config.ai.decision.tiers!.tiny.agree = agree;
  fake({ a, b, c, d: 0.9 });
  expect(await ask()).toMatchObject({ by: `demo · ${winner}`, choice: winner === "d" ? "yes" : "no" });
  expect(calls).toHaveLength(winner === "d" ? 4 : 3);
  expect(await all(app.db, "select tier from decisions where adopted=1")).toEqual([{ tier: winner === "d" ? 2 : 1 }]);
  expect(await all(app.db, "select distinct group_id from decisions")).toHaveLength(1);
});

it.each(["all", "majority", "any"] as const)("暂停一个模型时 %s 只给其余模型发送", async agree => {
  app.config.ai.decision.tiers!.tiny.agree = agree;
  app.config.ai.decision.routes![options.task] = ["tiny"];
  await markKeyPaused(app, "demo", "b", "daily");
  fake({ a: 0.1, c: 0.2 });
  const result = await ask();
  if (agree === "all") expect(result).toBeNull();
  else expect(result?.confidence).toBe(0.8);
  expect(calls).toEqual(["a", "c"]);
  expect(await keyPaused(app, "demo", "b")).toBeTruthy();
  expect(await one(app.db, "select count(*) n from decisions")).toEqual({ n: 2 });
});

it("最后一级票数相同，全部回答留档，没有采用行", async () => {
  app.config.ai.decision.tiers!.small = { agree: "majority", models: [model("d"), model("e")] };
  fake({ a: 0.1, b: 0.9, c: 0.2, d: 0.95, e: 0.05 });
  expect(await ask()).toBeNull();
  expect(await one(app.db, "select count(*) n, sum(adopted) used from decisions")).toEqual({ n: 5, used: 0 });
  expect((await decisionReport(app)).models.map(m => m.agreement)).toEqual([0, 0, 0, 0, 0]);
});

it("正式模型失败时多数只算作答者，末级把握仍不足就交回精读", async () => {
  app.config.ai.decision.tiers!.tiny.agree = "majority";
  setDecisionFetchForTests(async (_url, init) => {
    const { model } = JSON.parse(String(init!.body));
    calls.push(model);
    if (model === "b" || model === "c") throw new Error("连接失败");
    return response(0.4);
  });
  expect(await ask()).toBeNull();
  expect(calls).toEqual(["a", "b", "c", "d"]);
  expect(await one(app.db, "select count(*) n, sum(adopted) used from decisions")).toEqual({ n: 2, used: 0 });
});

it("正式模型并行，慢影子不挡下一级，影子失败不改结论", async () => {
  app.config.ai.decision.tiers!.tiny.shadow = [model("e")];
  let releaseFirst!: () => void, releaseShadow!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const next = new Promise<void>(resolve => { releaseShadow = resolve; });
  setDecisionFetchForTests(async (_url, init) => {
    const { model } = JSON.parse(String(init!.body));
    calls.push(model);
    if (model === "a") await first;
    if (model === "c") releaseFirst();
    if (model === "e") { await next; return new Response("", { status: 500 }); }
    if (model === "d") releaseShadow();
    return response(model === "c" ? 0.9 : 0.1);
  });
  expect(await ask()).toMatchObject({ choice: "no", by: "demo · d" });
  expect(calls).toEqual(["a", "b", "c", "e", "d"]);
  expect(await one(app.db, "select outcome from model_sends where model='e'")).toEqual({ outcome: "failed" });
});

it("超时不升级，成功回答的记录仍在", async () => {
  setDecisionFetchForTests(async (_url, init) => {
    const { model } = JSON.parse(String(init!.body));
    calls.push(model);
    if (model === "b") return new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    });
    return response(0.1);
  });
  expect(await decide(app, "项目 A", question, { ...options, timeoutMs: 50 })).toBeNull();
  expect(calls).toEqual(["a", "b", "c"]);
  expect(await one(app.db, "select count(*) n, sum(adopted) used from decisions")).toEqual({ n: 2, used: 0 });
});

it("正式与影子都过每日上限，只记实际收到的回答", async () => {
  app.config.agents.capacity.lanes = { P2: { perDay: 2 } };
  app.config.ai.decision.tiers!.tiny.shadow = [model("e")];
  app.config.ai.decision.tiers!.tiny.agree = "majority";
  fake({ a: 0.1, b: 0.1 });
  expect((await ask())?.choice).toBe("no");
  expect(calls).toEqual(["a", "b"]);
  expect(await all(app.db, "select model from model_sends where outcome='held' order by model")).toEqual([{ model: "c" }, { model: "e" }]);
  expect((await decisionReport(app)).models).toHaveLength(2);
});

it("只配分级的场景用原门槛，未配置的任务和手动试用仍走原路", async () => {
  app.config.ai.decision.routes!.heartbeat = ["tiny", "small"];
  expect(await decisionReady(app, "heartbeat")).toBe(true);
  expect(await decisionReady(app, "watch")).toBe(false);
  fake({ a: 0.1, b: 0.4, c: 0.2, d: 0.8 });
  expect(await decideScene(app, "watch", "项目 A", question)).toBeNull();
  const result = await decideScene(app, "heartbeat", "项目 A", question, { ref: "batch", sources: ["s1"] });
  expect(result).toMatchObject({ taken: "no", threshold: 0.6, confidence: 0.6 });
  expect(await one(app.db, "select id,sources,ref from decisions where adopted=1")).toEqual({ id: result!.id, sources: '["s1"]', ref: "batch" });
  expect((await decisionReport(app)).scenes.find(s => s.scene === "heartbeat")).toMatchObject({ records: 1, risky: 1 });
  expect(await decide(app, "项目 A", question, { ...options, only: model("d") })).toMatchObject({ choice: "yes", confidence: null });
  expect(await one(app.db, "select count(*) n from decisions")).toEqual({ n: 3 });
});

it("分级批量问答保留各题门槛，第二级只收到未定的题，按原任务计数", async () => {
  app.config.ai.decision.routes!.progress = ["tiny", "small"];
  setDecisionFetchForTests(async (_url, init) => {
    const { model, questions } = JSON.parse(String(init!.body));
    calls.push(`${model}:${questions.map((q: { name: string }) => q.name)}`);
    return Response.json({ answers: questions.map(({ name }: { name: string }) =>
      ({ name, type: "predicate", probability: name === "a" ? 0.1 : model === "d" ? 0.9 : 0.6 })) });
  });
  const result = await decideSceneMany(app, "项目 A", {
    a: { question, scene: "watch" }, b: { question, scene: "progress" },
  }, { task: "progress" });
  expect(calls).toEqual(["a:a,b", "b:a,b", "c:a,b", "d:b"]);
  expect(result).toMatchObject({ a: { taken: "no", threshold: 0.6 }, b: { taken: "yes", threshold: 0.7 } });
  expect(await one(app.db, "select sum(sends) n from model_sends where task='progress'")).toEqual({ n: 4 });
  expect(await one(app.db, "select count(*) n, sum(adopted) used, count(distinct group_id) groups_n from decisions")).toEqual({ n: 7, used: 2, groups_n: 2 });
});

it("OpenAI 兼容接入点沿用决策请求格式与原材料", async () => {
  Object.assign(app.config.ai.providers[0], { kind: "openai-compatible", baseUrl: "https://demo.invalid/v1" });
  setDecisionFetchForTests(async (url, init) => {
    const { input } = JSON.parse(String(init!.body));
    calls.push(`${url} ${input}`);
    return response(0.1);
  });
  expect((await ask())?.choice).toBe("no");
  expect(calls).toEqual(Array(3).fill("https://demo.invalid/v1/decisions 项目 A"));
});

it("合并提问的接手人按同一任务统计，只把直接答复题算进场景报告", async () => {
  app.config.ai.decision.routes!.progress = ["small"];
  setDecisionFetchForTests(async () => Response.json({ answers: [
    { type: "choice", name: "handler", choice: "assistant", probabilities: [{ value: "assistant", probability: 1 }] },
    { type: "predicate", name: "progress", probability: 0.8 },
  ] }));
  await decideSceneMany(app, "项目 A", {
    handler: { question: { type: "choice", instructions: "谁来处理？", options: { assistant: "主助手" } } },
    progress: { question, scene: "progress" },
  }, { task: "progress" });
  const report = await decisionReport(app);
  expect(report.scenes.find(s => s.scene === "progress")?.records).toBe(1);
  expect(report.models).toMatchObject([{ task: "progress", answers: 2 }]);
});

it("组选型达到原来的门槛和领先幅度后就停，排序只写入采用行", async () => {
  app.config.ai.decision.routes!.route = ["tiny", "small"];
  setDecisionFetchForTests(async (_url, init) => {
    calls.push(JSON.parse(String(init!.body)).model);
    return Response.json({ answers: [{ name: "q", type: "choice", choice: "b",
      probabilities: [{ value: "a", probability: 0.3 }, { value: "b", probability: 0.7 }] }] });
  });
  const result = await routeGroups(app, { classId: "writing", task: "项目 A", conversation: false,
    groups: [{ id: "a", name: "甲", items: [] }, { id: "b", name: "乙", items: [] }] });
  expect(calls).toEqual(["a", "b", "c"]);
  expect(result.order).toEqual(["b", "a"]);
  expect(await all(app.db, "select adopted,taken from decisions where route is not null")).toEqual([{ adopted: 1, taken: "b" }]);
});
