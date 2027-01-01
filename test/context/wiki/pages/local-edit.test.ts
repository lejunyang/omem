import { rmSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { one, run } from "../../../../src/core/db.ts";
import { json } from "../../../../src/core/util.ts";
import { applyEdits, editTask, pageSent, reviseTask } from "../../../../src/context/wiki/local-edit.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
const body = "开头一段。\n\n退款上限是 3000 元。\n\n## 步骤\n\n1. 提交\n2. 审批\n";
const now = () => ({ title: "退款", summary: "怎么退款", body });
const writer = async (edit: boolean) => {
  const r = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: "写作", input: { brief: { slug: "refund" }, ...(edit ? { edit: true } : {}) } });
  await run(app.db, "update runs set status = 'running' where id = ?", r.id);
  return r.id;
};

it("只换指出的那几个字，别的一字不动；对不上或对上好几处就整份不收", () => {
  expect(applyEdits(body, [{ old: "3000 元", new: "$5000 元" }, { old: "2. 审批", new: "2. 主管审批" }])).toBe(body.replace("3000", "$$5000").replace("2. 审批", "2. 主管审批"));
  expect(applyEdits(body, [{ old: "退款上限是 3000 元。\n", new: "" }])).toBe("开头一段。\n\n## 步骤\n\n1. 提交\n2. 审批\n");
  expect(() => applyEdits(body, [{ old: "3000 元", new: "5000 元" }, { old: "没有这句", new: "x" }])).toThrow(/没有保存[\s\S]*第 2 处的原文在页面里没找到/);
  expect(() => applyEdits(body, [{ old: "提交", new: "x" }, { old: "。", new: "x" }])).toThrow(/第 2 处的原文在页面里有 2 处/);
});

it("读到的引用和文件里写法不同时，两种写法都找得到，只换对上的那一段", () => {
  const page = "先查渠道[依据](omem://a#L1)，两天后到账[依据](omem://a#L2)。";
  const shown = [1, 2].map(n => { const at = page.indexOf(`omem://a#L${n}`); return { at, end: at + 8, text: "src:x" }; });
  expect(applyEdits(page, [{ old: "两天后到账[依据](src:x#L2)", new: "三天后到账[依据](src:x#L2)" }, { old: "渠道[依据](omem://a", new: "单号[依据](omem://a" }], shown))
    .toBe("先查单号[依据](omem://a#L1)，三天后到账[依据](src:x#L2)。");
  // 一头落在引用中间，剩下的半截接着读到的写法。第二处接着改第一处改过的地方。
  expect(applyEdits(page, [{ old: "渠道[依据](sr", new: "单号[依据](sr" }, { old: "单号[依据](src:x#L1)", new: "单号[依据](src:y#L1)" }], shown))
    .toBe("先查单号[依据](src:y#L1)，两天后到账[依据](omem://a#L2)。");
});

it("交回去改几处的写作不收整页，改完只让核对看改过的那几段", async () => {
  const id = await writer(true);
  await expect(() => pageSent(app, id, "refund", now, { title: "退款", summary: "s", body: "整页重写" })).rejects.toThrow("只改指出的几处");
  const got = await pageSent(app, id, "refund", now, { edits: [{ old: "3000 元", new: "5000 元" }] });
  expect(got).toMatchObject({ title: "退款", summary: "怎么退款", body: body.replace("3000", "5000") });
  const only = String((await getRun(app, id)).output.checkOnly);
  expect(only).toContain("- 退款上限是 5000 元。");
  expect(only).not.toContain("开头一段");
  // 核对后再改：接着草稿改，要看的还是和发布版比出来的全部改动。
  await setRunOutput(app, id, { draft: { slug: "refund", ...got } });
  await pageSent(app, id, "refund", now, { edits: [{ old: "2. 审批", new: "2. 主管审批" }] });
  expect(String((await getRun(app, id)).output.checkOnly)).toMatch(/5000 元[\s\S]*主管审批/);
  // 顺手写别的页，或这一页已经被删了，不受这个限制。
  expect((await pageSent(app, await writer(true), "refund", () => null, { title: "退款", summary: "s", body: "重新写" })).body).toBe("重新写");
  expect((await pageSent(app, id, "refund-faq", () => null, { title: "问答", summary: "s", body: "新页" })).body).toBe("新页");
});

it("平常写页：改几处或交整页都行，不能两样都给，也不能缺", async () => {
  const id = await writer(false);
  expect((await pageSent(app, id, "refund", now, { edits: [{ old: "3000", new: "5000" }], title: "退款规则" })).title).toBe("退款规则");
  expect((await getRun(app, id)).output.checkOnly).toBeUndefined();
  await expect(() => pageSent(app, id, "refund", now, { edits: [{ old: "3000", new: "5000" }], body: "x" })).rejects.toThrow("只用一个");
  await expect(() => pageSent(app, id, "refund", now, { body: "x" })).rejects.toThrow("title、summary 和 body");
  await expect(() => pageSent(app, id, "gone", () => null, { edits: [{ old: "a", new: "b" }] })).rejects.toThrow("还没有页面 gone");
  expect(json((await one<{ input: string }>(app.db, "select input from runs where id = ?", id))!.input, {})).not.toHaveProperty("edit");
});

it("任务里写清只改几处，核对后的那轮照样", () => {
  const page = { slug: "refund", kind: "guide", ...now() }, finding = { quote: "退款上限是 3000 元。", kind: "cite", impact: "wrong" as const, problem: "材料写的是 5000", basis: "src:x#L1" };
  expect(editTask(page, "抽检发现了问题")).toContain("只改下面指出的几处");
  expect(reviseTask(page as never, [finding], 2, true)).toMatch(/3000 元[\s\S]*改完照旧用 edits 提交/);
  expect(reviseTask(page as never, [finding], 1)).toContain("改动大才用 body 重交整页");
});
