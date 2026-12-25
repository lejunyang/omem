import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { answerHistory, deleteAnswer, findAnswer, listAnswers, readAnswer, saveAnswer } from "../../../../src/kernel/agent/answer/files.ts";
import { findAgentSpec, saveAgentSpec, saveRaw } from "../../../../src/kernel/agent/prompt/specs.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { vi.restoreAllMocks(); app.db.close(); return new Promise<void>(done => setImmediate(done)); });

const mine = { name: "值班同事", description: "晚上接手的人", roles: ["值班"], plain: 3, body: "先写现在还有没有影响。" };

it("内置四种读者和四份模板都能读，默认用到的三份在里面，没有多余的写法", () => {
  expect(listAnswers(app, "audiences").map(a => a.name).sort()).toEqual(["产品运营", "测试", "研发", "管理者"].sort());
  expect(listAnswers(app, "templates").map(t => t.name).sort()).toEqual(["上线监控", "报警通报", "调查结论", "问答"].sort());
  expect(readAnswer(app, "templates", "answer").name).toBe("问答");
  expect(readAnswer(app, "audiences", "product-ops").plain).toBeLessThan(readAnswer(app, "audiences", "dev").plain);
  for (const file of [...listAnswers(app, "audiences"), ...listAnswers(app, "templates")]) {
    expect(file.origin).toBe("builtin");
    // 每份带两到三组改写前后的例子；改好的那句是照着学的，不能带要避开的说法。
    const good = file.body.match(/^改后：.+$/gm) ?? [];
    expect([2, 3], file.id).toContain(good.length);
    expect(good.join("\n"), file.id).not.toMatch(/不代表|本轮|经排查|分支|提交/);
  }
});

it("存一份进 Git，能列历史；自己新增的删掉就没了，内置的删掉回到原文", () => {
  const original = readAnswer(app, "templates", "alert");
  saveAnswer(app, "templates", "alert", { name: "报警通报", first: "哪里坏了", limits: { body: 120 }, body: "第一版。" });
  saveAnswer(app, "templates", "alert", { name: "报警通报", first: "哪里坏了", limits: { body: 100 }, body: "第二版。" });
  expect(readAnswer(app, "templates", "alert")).toMatchObject({ origin: "edited", body: "第二版。", limits: { body: 100 }, fold: [], checks: [] });
  expect(answerHistory(app, "templates", "alert")).toHaveLength(2);
  expect(deleteAnswer(app, "templates", "alert").restored).toEqual(original);
  expect(() => deleteAnswer(app, "templates", "alert")).toThrow(/没有改过/);

  expect(saveAnswer(app, "audiences", "on-call", mine)).toMatchObject({ id: "on-call", origin: "own", name: "值班同事" });
  expect(deleteAnswer(app, "audiences", "on-call")).toEqual({ restored: null });
  expect(findAnswer(app, "audiences", "on-call")).toBeNull();
});

it("发出前的问题：一句话的留着自己对，写清两种样子的原样存下；只写一边的不行", () => {
  const judged = { ask: "只看第一句，知道要不要处理吗", yes: "写明了", no: "只有现象" }, compared = { ask: "长短合适吗", yes: "合适", no: "太长", request: true };
  const saved = saveAnswer(app, "templates", "weekly", { name: "周报", for: "document", first: "这周定了什么", checks: ["有日期吗", judged, compared], check: "revise", body: "先写结论。" });
  expect(saved).toMatchObject({ for: "document", checks: [{ ask: "有日期吗" }, judged, compared], check: "revise" });
  expect(readFileSync(join(app.libraryDir, "_answers", "templates", "weekly.md"), "utf8")).toContain("- 有日期吗\n");
  expect(() => saveAnswer(app, "templates", "weekly", { name: "周报", first: "结论", checks: [{ ask: "有日期吗", yes: "有" }], body: "先写结论。" })).toThrow(/checks/);
});

it("格式不对的存不进去；手改坏的文件先用内置的", () => {
  expect(() => saveAnswer(app, "audiences", "../x", mine)).toThrow(/名称不合法/);
  expect(() => saveAnswer(app, "audiences", "on-call", { ...mine, plain: undefined })).toThrow(/plain/);
  expect(() => saveAnswer(app, "audiences", "on-call", { ...mine, tone: "活泼" })).toThrow(/tone/);
  expect(() => saveAnswer(app, "audiences", "on-call", { ...mine, body: " " })).toThrow(/正文/);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const file = join(app.libraryDir, "_answers", "templates", "answer.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "---\nname: 问答\n---\n\n少了第一句的要求。\n");
  expect(readAnswer(app, "templates", "answer").origin).toBe("builtin");
  expect(warn).toHaveBeenCalled();
});

it("档案选模板：存进 frontmatter，不存在的报错，清空后回到不选；模板被删掉后还能改别的", () => {
  const profile = { name: "checker", description: "核对退款", prompt: "先看规则。", tools: ["search"] };
  expect(() => saveAgentSpec(app, { ...profile, template: "nope" } as never, "user")).toThrow(/没有这份消息模板：nope/);
  saveAgentSpec(app, { ...profile, template: "alert" } as never, "user");
  expect(readFileSync(join(app.libraryDir, "_agents", "checker.md"), "utf8")).toContain("template: alert");
  expect(() => saveRaw(app, "agent", "checker", "---\ndescription: 核对\ntemplate: nope\n---\n先看规则。")).toThrow(/没有这份消息模板：nope/);
  saveAnswer(app, "templates", "refund", { name: "退款", first: "能不能退", body: "写能不能退。" });
  saveAgentSpec(app, { name: "checker", template: "refund" } as never, "user");
  deleteAnswer(app, "templates", "refund");
  expect(saveAgentSpec(app, { name: "checker", description: "核对退款和发票" } as never, "user").template).toBe("refund");
  saveAgentSpec(app, { name: "checker", template: "" } as never, "user");
  expect(findAgentSpec(app, "checker")?.template || undefined).toBeUndefined();
});

it("关注选模板：不存在的报错，存在的记在它的设置里", async () => {
  const input = { kind: "place", name: "项目 A 值班", chats: ["oc_project"], spec: "assistant", userId: "owner" };
  await expect(() => saveContext(app, { ...input, knobs: { template: "nope" } } as never)).rejects.toThrow(/没有这份消息模板：nope/);
  expect((await saveContext(app, { ...input, knobs: { template: "alert" } } as never)).knobs.template).toBe("alert");
});

it("四处的文档模板：各只收自己那一种，报错列出能选的；存进去再读得回来", async () => {
  const profile = { name: "writer", description: "写周报", prompt: "先收材料。", tools: ["search"] };
  const input = { kind: "place", name: "项目 A 值班", chats: ["oc_project"], spec: "assistant", userId: "owner" };
  const rule = (action: Record<string, unknown>) => saveRule(app, {
    name: "周报", description: "写周报", enabled: true, trigger: { event: "message" }, conditions: { field: "chat.id", op: "equals", value: "oc_project" },
    actions: [{ type: "agent", spec: "assistant", task: "写周报", ...action }],
  } as never, "user", "owner");
  expect(() => saveAgentSpec(app, { ...profile, docTemplate: "alert" } as never, "user")).toThrow(/没有这份文档模板：alert；还没有文档模板/);
  saveAnswer(app, "templates", "weekly", { name: "周报", for: "document", first: "这周定了什么", body: "先写结论。" });
  for (const save of [
    () => saveAgentSpec(app, { ...profile, docTemplate: "alert" } as never, "user"),
    () => saveRaw(app, "agent", "writer", "---\ndescription: 写周报\ndocTemplate: alert\n---\n先收材料。"),
    () => saveContext(app, { ...input, knobs: { docTemplate: "alert" } } as never),
    () => rule({ docTemplate: "alert" }),
  ]) await expect((async () => save())()).rejects.toThrow(/没有这份文档模板：alert；可选 weekly（周报）/);
  for (const save of [
    () => saveAgentSpec(app, { ...profile, template: "weekly" } as never, "user"),
    () => saveContext(app, { ...input, knobs: { template: "weekly" } } as never),
    () => rule({ template: "weekly" }),
  ]) await expect((async () => save())()).rejects.toThrow(/没有这份消息模板：weekly；可选 (?!.*weekly（)/);

  expect(saveAgentSpec(app, { ...profile, docTemplate: "weekly" } as never, "user").docTemplate).toBe("weekly");
  expect(readFileSync(join(app.libraryDir, "_agents", "writer.md"), "utf8")).toContain("docTemplate: weekly");
  expect((await saveContext(app, { ...input, knobs: { docTemplate: "weekly" } } as never)).knobs.docTemplate).toBe("weekly");
  const saved = await rule({ docTemplate: "weekly" });
  expect(saved.actions[0]).toMatchObject({ docTemplate: "weekly" });
  // 模板删掉后，别的改动照样能存。
  deleteAnswer(app, "templates", "weekly");
  expect((await saveRule(app, { ...saved, enabled: false } as never, "user", "owner")).enabled).toBe(false);
  saveAgentSpec(app, { name: "writer", docTemplate: "" } as never, "user");
  expect(findAgentSpec(app, "writer")?.docTemplate || undefined).toBeUndefined();
});
