import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { definitionsNamed, listDefinitions, unsettledDefinitions } from "../../../../src/context/metrics/definitions.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import * as distill from "../../../../src/context/wiki/distill.ts";
import { decideNomination } from "../../../../src/context/wiki/distill/nominations.ts";
import { dataTask, rowsOf } from "../../../../src/context/wiki/distill/tasks.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const fresh = () => {
  const app = testApp();
  apps.push(app);
  createSpace(app, { id: "shop", name: "示例商城" });
  writePage(app, "shop", "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
  return app;
};

describe("提名的结果：不等人确认，也不因为等不到 AI 搁下", () => {
  it("没等到 AI 的写作不算没写成；真的两次没写成才先放下，材料更新后再写", () => {
    const app = fresh();
    const { id } = distill.nominate(app, { userId: "owner", origin: "sweep", space: "shop", kind: "knowledge", conclusion: "退款原路返回" });
    const fail = (error: string) => {
      const w = createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "shop", title: "写退款", input: { distill: [id], brief: { slug: "refund" } } });
      run(app.db, "update distill_nominations set write_run = ?, note = 'page:refund' where id = ?", w.id, id);
      run(app.db, "update runs set status = 'failed', error = ? where id = ?", error, w.id);
      distill.settleWrites(app);
      return one<{ status: string; tries: number; write_run: string | null; note: string }>(app.db, "select status, tries, write_run, note from distill_nominations where id = ?", id)!;
    };
    for (let i = 0; i < 3; i++) expect(fail("等待 AI 超时：写作 的 AI 范围内没有可用后端：示例")).toMatchObject({ status: "pending", tries: 0, write_run: null, note: expect.stringMatching(/^later:refund\n/) });
    expect(fail("写作结束但没有提交页面 refund")).toMatchObject({ status: "pending", tries: 1 });
    expect(fail("写作结束但没有提交页面 refund")).toMatchObject({ status: "insufficient", tries: 2, note: "页面 refund 两次都没有写成，引用的材料有更新时再写" });
  });

  it("本人可以把提名改到别的空间、否掉，或说已经在某一页了", () => {
    const app = fresh();
    const add = (conclusion: string) => distill.nominate(app, { userId: "owner", origin: "sweep", space: "shop", kind: "knowledge", conclusion, target: "page:about", detail: "补一段说明" }).id;
    const id = add("退款原路返回");
    expect(() => decideNomination(app, id, { status: "merged", page: "nope" })).toThrow("没有页面 nope");
    expect(decideNomination(app, id, { status: "pending", space: "personal" }))
      .toMatchObject({ status: "pending", space_id: "personal", target: null, detail: expect.stringContaining("（原来要改 page:shop/about。") });
    const there = add("关于页写明退款规则");
    expect(decideNomination(app, there, { status: "merged", page: "about" })).toMatchObject({ status: "merged", result: '["page:shop/about"]', target: "page:shop/about", written_at: expect.any(String) });
    expect(() => decideNomination(app, there, { status: "rejected" })).toThrow("已经有结论了");
  });

  it("口径条目的“待确认”读得出来：数据页、写作任务和精读都看得到，定下来就没有了", () => {
    const app = fresh();
    const write = (extra: string) => writeWorkFile(app, { spaceId: "shop", path: "数据/口径/埋点/退款提交.md", text: `# 退款提交\n\n- 系统：埋点\n- 别名：refund_submit\n- 最近确认：2026-12-20\n\n## 是什么\n用户点提交时上报。\n${extra}\n## 依据\n- 说明文档\n` });
    write("\n## 待确认\n- 按点击还是按成功算：报表写前者，字段说明写后者。\n  看到上报代码就能定。\n- 是否含测试账号\n");
    const points = ["按点击还是按成功算：报表写前者，字段说明写后者。", "是否含测试账号"];
    expect(listDefinitions(app, ["shop"]).map(d => d.unsettled)).toEqual([points]);
    expect(definitionsNamed(app, "shop", "refund_submit 的口径")[0].unsettled).toEqual(points);
    expect(unsettledDefinitions(app, ["shop"]).map(d => d.uri)).toEqual(["work/数据/口径/埋点/退款提交.md"]);
    expect(unsettledDefinitions(app, [])).toEqual([]);
    const { id } = distill.nominate(app, { userId: "owner", origin: "queries", space: "shop", kind: "data", object: "refund_submit", conclusion: "退款提交按成功算" });
    expect(dataTask(app, "shop", rowsOf(app, [id]))).toContain(`；待确认：${points.join("；")}`);
    write("");
    expect(unsettledDefinitions(app, null)).toEqual([]);
    expect(listDefinitions(app, ["shop"])[0].unsettled).toEqual([]);
  });
});
