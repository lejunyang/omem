import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { listAnswers, saveAnswer } from "../../../../src/kernel/agent/answer/files.ts";
import { formProblem, rewrites, templatesFor, toForm, toInput, type AnswerFile } from "../../../../web/src/modules/agent/lib/answers.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
beforeEach(() => { app = testApp(); });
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
  const form = { ...toForm("templates", null), id: "weekly", name: "周报", first: "这周定了什么", bodyMax: 300, checks: [{ ask: "有日期吗", yes: "", no: "", na: "" }, { ask: "写了谁做吗", yes: "每条都有人名", no: "只写了事", na: "这段只有图" }, { ask: " ", yes: "", no: "", na: "" }], body: "先写结论，再写下周要谁做什么。" };
  expect(toInput("templates", form)).toMatchObject({ limits: { body: 300 }, checks: ["有日期吗", { ask: "写了谁做吗", yes: "每条都有人名", no: "只写了事", na: "这段只有图" }] });
  expect(formProblem("templates", form, ["answer"])).toBe("");
  expect(formProblem("templates", { ...form, id: "周报" }, [])).toContain("英文名");
  expect(formProblem("templates", { ...form, id: "answer" }, ["answer"])).toContain("已经有");
  expect(formProblem("templates", { ...form, bodyMax: 3 }, null)).toContain("字数");
  expect(formProblem("templates", { ...form, body: toForm("templates", null).body }, [])).toContain("空样子");
  expect(formProblem("audiences", { ...form, plain: "" }, null)).toContain("懂多少技术");
});

it("两种下拉各列各的；已经选着的那份改了用途也还在", () => {
  saveAnswer(app, "templates", "weekly", { name: "周报", for: "document", first: "这周定了什么", body: "先写结论。" });
  const all = listAnswers(app, "templates");
  expect(templatesFor(all, "document").map(t => t.id)).toEqual(["weekly"]);
  expect(templatesFor(all, "message").map(t => t.id)).not.toContain("weekly");
  expect(templatesFor(all, "message", "weekly").map(t => t.id)).toContain("weekly");
});
