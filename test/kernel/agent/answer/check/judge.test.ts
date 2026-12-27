import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { all } from "../../../../../src/core/db.ts";
import { setKey } from "../../../../../src/kernel/agent/ai/ai-keys.ts";
import { judge } from "../../../../../src/kernel/agent/answer/check/judge.ts";
import type { Question } from "../../../../../src/kernel/agent/answer/files.ts";
import { setDecisionFetchForTests } from "../../../../../src/kernel/asks/decision.ts";
import { testApp } from "../../../../helpers.ts";

type Asked = { input: string; input_json?: unknown; questions: { type: string; name: string; instructions: string; choices: { value: string; description: string }[] }[] };
let app: App, asked: Asked[];
/** 决策模型按题名怎么选、把握多大；没写的都选“做到”。 */
let says: Record<string, [string, number]>;

beforeEach(async () => {
  app = await testApp();
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  asked = [];
  says = {};
  setDecisionFetchForTests((async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Asked;
    asked.push(body);
    return new Response(JSON.stringify({ answers: body.questions.map(q => {
      const [choice, sure] = says[q.name] ?? ["yes", 0.9], rest = q.choices.filter(c => c.value !== choice);
      return { type: "choice", name: q.name, choice, confidence: sure, probabilities: [{ value: choice, probability: sure }, ...rest.map(c => ({ value: c.value, probability: (1 - sure) / rest.length }))] };
    }) }));
  }) as unknown as typeof fetch);
});
afterEach(() => { setDecisionFetchForTests(null); app.db.close(); rmSync(app.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const looked = { first: "已经恢复，不用处理。", body: "已经恢复，不用处理。支付通道超时了十五分钟。" };
const manage: Question = { ask: "知道要不要管吗", yes: "写明了要不要处理", no: "只描述了现象" };
const plain: Question = { ask: "外行读得懂吗", yes: "讲的是影响", no: "全是排查细节" };
const ops = { name: "产品运营", description: "不读代码", checks: [plain] };

describe("交给决策模型的问题", () => {
  it("每题在做到和没做到两种样子里选，写了 na 的多一个；模板的在前，一次问完；没写两种样子的不问", async () => {
    const r = await judge(app, looked, { checks: [manage, { ask: "写了找谁吗" }, { ...manage, ask: "问题写清楚了吗", na: "这段在写指标" }] }, ops, "", "r1");
    expect(r).toEqual({ problems: [], answers: ["知道要不要管吗", "问题写清楚了吗", "外行读得懂吗"].map(ask => ({ ask, said: "做到", sure: 0.9, failed: false })) });
    expect(asked).toHaveLength(1);
    const [{ questions, ...material }] = asked;
    expect(questions).toEqual([
      expect.objectContaining({ type: "choice", instructions: "读的人是产品运营：不读代码。知道要不要管吗", choices: [expect.objectContaining({ description: manage.yes }), expect.objectContaining({ description: manage.no })] }),
      expect.objectContaining({ instructions: "读的人是产品运营：不读代码。问题写清楚了吗", choices: [manage.yes, manage.no, "这段在写指标"].map(description => expect.objectContaining({ description })) }),
      expect.objectContaining({ instructions: "读的人是产品运营：不读代码。外行读得懂吗" }),
    ]);
    const text = JSON.stringify(material);
    expect(text).toContain("第一句");
    expect(text).toContain("全文");
    expect(text).toContain("支付通道超时了十五分钟");
  });

  it("有七成把握没做到才算没过；把握不够、选了“不适用”的不算。记进判断记录，数据页看得到", async () => {
    says = { q1: ["no", 0.8], q2: ["no", 0.6], q3: ["na", 0.95] };
    const r = await judge(app, looked, { checks: [manage, { ...plain, ask: "把握不够的一题" }, { ...manage, ask: "用不上的一题", na: "这段在写指标" }] }, undefined, "", "r1");
    expect(r.answers).toEqual([
      { ask: "知道要不要管吗", said: "没做到", sure: 0.8, failed: true }, { ask: "把握不够的一题", said: "没做到", sure: 0.6, failed: false }, { ask: "用不上的一题", said: "不适用", sure: 0.95, failed: false },
    ]);
    expect(r.problems).toEqual([{ rule: "question", text: "知道要不要管吗：没做到，现在是“只描述了现象”，要写成“写明了要不要处理”" }]);
    expect(asked[0].questions[0].instructions).toBe("知道要不要管吗");
    expect(await all(app.db, "select scene, ref, choice, taken, threshold from decisions order by rowid")).toEqual([
      { scene: "output-check", ref: "r1", choice: "no", taken: "no", threshold: 0.7 }, { scene: "output-check", ref: "r1", choice: "no", taken: "yes", threshold: 0.7 }, { scene: "output-check", ref: "r1", choice: "na", taken: "na", threshold: 0.7 },
    ]);
    app.config.ai.decision.thresholds = { "output-check": 0.55 } as never;
    expect((await judge(app, looked, { checks: [manage, { ...plain, ask: "把握不够的一题" }] }, undefined, "", "r1")).problems).toHaveLength(2);
  });

  it("一次最多八题；全文最多给 4000 字；试一试不留判断记录", async () => {
    await judge(app, { first: "一", body: "好".repeat(5000) }, { checks: Array.from({ length: 8 }, (_, i) => ({ ...manage, ask: `第 ${i + 1} 题` })) }, ops, "", null);
    expect(asked[0].questions.map(q => q.instructions.split("。")[1])).toEqual(Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 题`));
    expect(JSON.stringify(asked[0]).match(/好/g)).toHaveLength(4000);
    expect(await all(app.db, "select 1 from decisions")).toEqual([]);
  });

  it("要对照对方要的那几题另发一次，只有那一次带上；没有对方要的就不问", async () => {
    const fits: Question = { ask: "长短合适吗", yes: "合适", no: "太长", request: true };
    says = { q2: ["no", 0.9] };
    const r = await judge(app, looked, { checks: [manage, fits] }, ops, "发票抬头还能改吗", "r1");
    expect(r.answers.map(a => [a.ask, a.failed])).toEqual([["知道要不要管吗", false], ["长短合适吗", true], ["外行读得懂吗", false]]);
    // 两次同时发，先到哪一次看查库的快慢。
    expect(asked.map(a => [a.questions.map(q => q.name).join(), JSON.stringify(a).includes("发票抬头还能改吗")]).sort()).toEqual([["q1,q3", false], ["q2", true]]);
    // 对方的话只在材料里：删材料时按材料清，问题那一栏不清。
    expect(await all(app.db, "select question from decisions where question like '%发票抬头%'")).toEqual([]);
    expect(await all(app.db, "select 1 from decisions where material like '%发票抬头%'")).toHaveLength(1);
    asked = [];
    expect((await judge(app, looked, { checks: [manage, fits] }, undefined, "", "r1")).answers.map(a => a.ask)).toEqual(["知道要不要管吗"]);
    expect(asked).toHaveLength(1);
  });

  it("没有决策模型、出错时说明没问成；没有要问的不请求", async () => {
    setDecisionFetchForTests(async () => { throw new Error("连不上"); });
    expect(await judge(app, looked, { checks: [manage] }, ops, "", "r1")).toEqual({ answers: [], problems: [], missing: expect.stringContaining("连不上") });
    app.config.ai.decision.provider = "";
    expect(await judge(app, looked, { checks: [manage] }, ops, "", "r1")).toEqual({ answers: [], problems: [], missing: "没有可用的决策模型" });
    expect(await judge(app, looked, { checks: [{ ask: "写了找谁吗" }] }, undefined, "", "r1")).toEqual({ answers: [], problems: [] });
    expect(asked).toEqual([]);
  });
});
