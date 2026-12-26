import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { listAnswers, saveAnswer } from "../../../../src/kernel/agent/answer/files.ts";
import { formProblem, rewrites, templatesFor, toForm, toInput, type AnswerFile } from "../../../../web/src/modules/agent/lib/answers.ts";
import { judged, outputNow, tryHeadline, withOutput } from "../../../../web/src/modules/agent/lib/answer-check.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
beforeEach(async () => { app = await testApp(); });
afterEach(() => app.db.close());

it("从正文里取出改写前后：带问题的、不带的、写成几行的都认，没配成一对的不算", () => {
  const body = "先说结论。\n\n### 改写前后\n\n问：还能补报吗？\n改前：经过梳理，\n截止由配置控制。\n改后：能补报。\n\n改前：检查一下逻辑。\n改后：签收满 7 天就退不了。\n找客服主管处理。\n\n改后：没有改前的不算。";
  expect(rewrites(body)).toEqual([
    { ask: "还能补报吗？", before: "经过梳理，\n截止由配置控制。", after: "能补报。" },
    { ask: "", before: "检查一下逻辑。", after: "签收满 7 天就退不了。\n找客服主管处理。" },
  ]);
  expect(rewrites("1. 第一句写结论。")).toEqual([]);
});

it("每份内置的正文里都有例子，原样存回去内容不变", () => {
  for (const kind of ["audiences", "templates"] as const) for (const file of listAnswers(app, kind)) {
    expect(rewrites(file.body).length, file.name).toBeGreaterThan(1);
    const form = toForm(kind, file as AnswerFile);
    expect(formProblem(kind, form, null)).toBe("");
    expect(saveAnswer(app, kind, file.id, toInput(kind, form))).toEqual({ ...file, origin: "edited" });
  }
});

it("字数留空就是不限，空着的自查问题不存；存不了时说清楚差什么", () => {
  const form = { ...toForm("templates", null), id: "weekly", name: "周报", first: "这周定了什么", bodyMax: 300, checks: [{ ask: "有日期吗", yes: "", no: "", na: "", request: false }, { ask: "写了谁做吗", yes: "每条都有人名", no: "只写了事", na: "这段只有图", request: false }, { ask: " ", yes: "", no: "", na: "", request: false }], body: "先写结论，再写下周要谁做什么。" };
  expect(toInput("templates", form)).toMatchObject({ limits: { body: 300 }, checks: ["有日期吗", { ask: "写了谁做吗", yes: "每条都有人名", no: "只写了事", na: "这段只有图" }] });
  expect(formProblem("templates", form, ["answer"])).toBe("");
  expect(formProblem("templates", { ...form, id: "周报" }, [])).toContain("英文名");
  expect(formProblem("templates", { ...form, id: "answer" }, ["answer"])).toContain("已经有");
  expect(formProblem("templates", { ...form, bodyMax: 3 }, null)).toContain("字数");
  expect(formProblem("templates", { ...form, body: toForm("templates", null).body }, [])).toContain("空样子");
  expect(formProblem("audiences", { ...form, plain: "" }, null)).toContain("懂多少技术");
});

it("查写法的几项来回转换不丢：没过怎么办、两种问题、要不要对照对方要的", () => {
  const checks = [{ ask: "每个问题都写清楚了吗", yes: "写了是什么", no: "只有名字", na: "这段在写指标", request: true }, { ask: "数字是这周的吗" }];
  const weekly = saveAnswer(app, "templates", "weekly", { name: "周报", for: "document", first: "这周定了什么", check: "note", checks, body: "先写结论。" });
  expect(toForm("templates", weekly)).toMatchObject({ for: "document", check: "note", checks: [checks[0], { ask: "数字是这周的吗", yes: "", no: "", na: "", request: false }] });
  expect(saveAnswer(app, "templates", "weekly", toInput("templates", toForm("templates", weekly)))).toEqual(weekly);
  const finance = saveAnswer(app, "audiences", "finance", { name: "财务", plain: 2, checks, body: "先写金额。" });
  expect(toForm("audiences", finance)).toMatchObject({ checks: [checks[0], { ask: "数字是这周的吗" }] });
  expect(saveAnswer(app, "audiences", "finance", toInput("audiences", toForm("audiences", finance)))).toEqual(finance);
});

it("问题只填了一边、只写了用不上的情况、没写问题本身，都不能存，说得出差哪一处", () => {
  const form = { ...toForm("templates", null), id: "weekly", name: "周报", first: "这周定了什么", body: "先写结论。" };
  const q = { ask: "每个问题都写清楚了吗", yes: "", no: "", na: "", request: false };
  const said = (change: Partial<typeof q>) => formProblem("templates", { ...form, checks: [{ ...q, ...change }] }, []);
  expect(said({})).toBe("");
  expect(said({ yes: "写了是什么" })).toContain("没做到是什么样");
  expect(said({ no: "只有名字" })).toContain("做到了是什么样");
  expect(said({ na: "这段在写指标" })).toContain("两种样子都要写");
  expect(said({ ask: " ", yes: "写了是什么", no: "只有名字" })).toContain("写上要问什么");
  expect(said({ yes: "写了是什么", no: "只有名字" })).toBe("");
});

it("试一试：送去判的是写全了两边的那几题，顺序和回来的答案一样", () => {
  const full = { ask: "写清楚了吗", yes: "写了是什么", no: "只有名字", na: "", request: false };
  expect(judged([{ ask: "数字对吗", yes: "", no: "", na: "", request: false }, full, { ...full, ask: " " }, { ...full, no: "" }], "")).toEqual([full]);
  const compared = { ...full, request: true };
  expect([judged([full, compared], " "), judged([full, compared], "抬头能改吗")]).toEqual([[full], [full, compared]]);
  const base = { checked: true, problems: [], answers: [{ ask: "写清楚了吗", said: "做到" as const, sure: 0.9, failed: false }], ms: 620 };
  expect(tryHeadline(base)).toBe("都过了");
  expect(tryHeadline({ ...base, answers: [], missing: "没有可用的决策模型" })).toBe("没查成");
  expect(tryHeadline({ ...base, answers: [] })).toBe("没有要判的问题");
  expect(tryHeadline({ ...base, problems: [{ rule: "question", text: "没做到" }] })).toBe("1 条没过");
  expect(tryHeadline({ ...base, checked: false })).toContain("不到 40 字");
});

it("设置里每种途径现在会怎样，用一句话说清；改一项时别的途径和另一项都留着，两项都空的不留", () => {
  const doc = { id: "lark-doc", kind: "document" as const, label: "飞书文档", tools: [], set: {}, template: null, mode: null };
  const weekly = { id: "weekly", name: "周报" };
  expect(outputNow(doc)).toBe("规则、关注或档案选了文档模板才查");
  expect(outputNow({ ...doc, set: { template: "weekly" }, template: weekly, mode: "revise" })).toBe("没另选时按“周报”，没过退回改一次");
  expect(outputNow({ ...doc, set: { template: "weekly" }, template: weekly, mode: "off" })).toBe("没另选时按“周报”，它写的是不查");
  expect(outputNow({ ...doc, set: { template: "weekly", mode: "note" }, template: weekly, mode: "note" })).toBe("没另选时按“周报”，没过只记下来");
  const message = { ...doc, id: "notify", kind: "message" as const, label: "通知" };
  expect(outputNow(message)).toBe("按这一次用的消息模板，它写了查才查");
  expect(outputNow({ ...message, set: { mode: "revise" }, mode: "revise" })).toBe("按这一次用的消息模板，没过退回改一次");
  expect(outputNow({ ...message, set: { mode: "off" }, mode: "off" })).toBe("不查");

  const all = { "lark-doc": { template: "weekly", mode: "note" as const }, notify: { mode: "off" as const } };
  expect(withOutput(all, "lark-doc", { template: "" })).toEqual({ "lark-doc": { mode: "note" }, notify: { mode: "off" } });
  expect(withOutput(all, "notify", { mode: "" })).toEqual({ "lark-doc": { template: "weekly", mode: "note" } });
  expect(withOutput(undefined, "answer", { mode: "revise" })).toEqual({ answer: { mode: "revise" } });
  expect(all.notify).toEqual({ mode: "off" });
});

it("两种下拉各列各的；已经选着的那份改了用途也还在", () => {
  saveAnswer(app, "templates", "weekly", { name: "周报", for: "document", first: "这周定了什么", body: "先写结论。" });
  const all = listAnswers(app, "templates");
  expect(templatesFor(all, "document").map(t => t.id)).toEqual(["weekly"]);
  expect(templatesFor(all, "message").map(t => t.id)).not.toContain("weekly");
  expect(templatesFor(all, "message", "weekly").map(t => t.id)).toContain("weekly");
});
