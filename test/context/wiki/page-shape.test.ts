import { afterAll, describe, expect, it } from "vitest";
import { createSpace, relateSpaces } from "../../../src/core/spaces.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { checkPageWrite } from "../../../src/context/wiki/checks.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());
const spaceId = "project-a";
await createSpace(app, { id: spaceId, name: "项目 A" });
await createSpace(app, { id: "project-b", name: "项目 B" });
await relateSpaces(app, spaceId, "project-b", { origin: "owner" });
const source = await upsertSource(app, { spaceId, kind: "doc", uri: "rules.md", title: "规则", text: "限额百元。\n退款由客服审核。" });
const cite = `[规则](src:${source.id}#L1-L2)`;
async function check(body: string, options: { before?: string; slug?: string; title?: string; kind?: string } = {}) {
  return checkPageWrite(app, { spaceId, slug: "limits", title: "限额", body, before: null, readable: null, restoreLost: false, ...options });
}

describe("正文和出处", () => {
  it("去掉前置信息、各级标题和纯链接后，空页和空改稿都被退回", async () => {
    const links = `---\ntitle: 一份很长的标题\n---\n# 首页\n## 延伸阅读\n- [[guide|退款说明]]\n1. [手册](wiki:guide)\n2. https://example.com\n3. ${cite}`;
    expect((await check(links)).errors.map(e => e.kind)).toEqual(["empty"]);
    expect((await check("待补充。\n" + cite, { before: "限额百元。" })).errors.map(e => e.kind)).toEqual(["empty"]);
    expect((await check("- src/refund.ts:25")).errors.map(e => e.kind)).toEqual(["empty"]);
  });

  it("保留四字定义、纯表格和只有入口的目录页", async () => {
    expect((await check("限额百元。" + cite)).errors).toEqual([]);
    expect((await check("限额为" + cite.replace("规则", "100元"))).errors).toEqual([]);
    expect((await check(`| 项目 | 金额 | 依据 |\n|---|---|---|\n| 住宿 | 100 元 | ${cite} |`)).errors).toEqual([]);
    for (const options of [{ slug: "index" }, { slug: "guide/index" }, { kind: "index" }])
      expect((await check("- [[guide/budget]]", options)).errors).toEqual([]);
  });

  it("新页的出处要在正文里，页面链接和外部网址都不算", async () => {
    const r = await check("---\nref: mem:note\n---\n限额百元。[[budget]] [手册](https://example.com)");
    expect(r.errors.map(e => e.kind)).toEqual(["no-source"]);
    expect(r.errors[0].text).toContain("nominate_distill");
  });

  it("接受材料、记忆、代码位置和旧页无出处的修改", async () => {
    for (const ref of [cite, "mem:limit", "[记录](mem:limit)", "src/budget.ts:45", "budget.ts#L45-L46"])
      expect((await check("住宿限额百元。" + ref)).errors).toEqual([]);
    expect((await check("住宿限额百元。", { before: "旧的限额。" })).errors).toEqual([]);
  });
});

describe("流水账和免责话", () => {
  it.each([
    ["process-log", "## 阅读记录\n本次排查读取了日志然后查看订单状态。"],
    ["event-log", "- 2026-12-01 小王反馈退款未到账。"],
    ["hedge", "无法确认退款金额，未见回执，尚待核实。"],
    ["hedge", "退款可能三天到账，以上仅供参考。"],
  ])("改稿也查 %s", async (kind, log) => {
    expect((await check(log + cite, { before: "退款由客服审核。" })).errors.map(e => e.kind)).toEqual([kind]);
  });

  it("操作步骤、真实条件和案例表中的历史记录可以保留", async () => {
    const body = "先查看退款单，再核对支付状态。网络中断可能导致超时。\n\n| 日期 | 样本 | 结果 |\n|---|---|---|\n| 2026-12-01 | 小林反馈退款超时 | 重试成功 |";
    expect((await check(body + cite)).errors).toEqual([]);
  });
});

describe("新页查重", async () => {
  const title = "跨境订单退款审核流程";
  const body = "海外订单先核对支付流水，再由客服审核，超过三十天转财务复核。";
  await writePage(app, spaceId, "guide/refund", { meta: { title }, body: body + cite }, { commit: false });
  await writePage(app, "project-b", "guide/budget", { meta: { title: "差旅报销" }, body: "报销申请每周三截止。" }, { commit: false });

  it("标题或正文高度相似都给出本空间已有页的路径", async () => {
    const results = [
      await check("到账日期按银行通知为准。" + cite, { title: title + "图" }),
      await check("## 人工处理\n" + body.replace("三十天", "三十日") + " mem:refund", { title: "客服工作说明" }),
    ];
    for (const result of results) {
      expect(result.errors.map(e => e.kind)).toEqual(["duplicate"]);
      expect(result.errors[0].text).toContain("guide/refund");
    }
  });

  it("改已有页、相近主题的不同规则和相关空间同名页照常提交", async () => {
    expect((await check(body + cite, { title, before: body })).errors).toEqual([]);
    expect((await check("换货需要核对库存。" + cite, { title: "跨境订单换货审核流程" })).errors).toEqual([]);
    const related = await check("报销申请每周三截止。" + cite, { title: "差旅报销" });
    expect(related.errors).toEqual([]);
    expect(related.notes.join("")).toContain("project-b:guide/budget");
  });

  it("目录、近况、人物卡和案例页的标题与正文都不参与知识页查重", async () => {
    const title = "项目 A 审批权限";
    const body = "申请人提交后由项目负责人审批。";
    for (const [slug, kind] of [["guide/index", "index"], ["state/work", "topic"], ["people/wang", "page"], ["sample", "case"]]) {
      await writePage(app, spaceId, slug, { meta: { title, kind }, body }, { commit: false });
    }
    expect((await check(body + cite, { title })).errors).toEqual([]);
  });

  it("单字标题按原文查重。两页可以共用同一条短定义", async () => {
    await writePage(app, spaceId, "guide/line", { meta: { title: "线" }, body: "汇总长期任务。" }, { commit: false });
    expect((await check("汇总长期任务。" + cite, { title: "工作计划" })).errors).toEqual([]);
    expect((await check("说明几个用法。" + cite, { title: "线" })).errors[0]).toMatchObject({ kind: "duplicate" });
  });
});
