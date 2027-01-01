import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { definitionsNamed, listDefinitions, unsettledDefinitions } from "../../../../src/context/metrics/definitions.ts";
import { workBase, writeWorkFile } from "../../../../src/context/sources/work.ts";
import * as distill from "../../../../src/context/wiki/distill.ts";
import { decideNomination } from "../../../../src/context/wiki/distill/nominations.ts";
import { dataTask, rowsOf } from "../../../../src/context/wiki/distill/tasks.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { noMemberAI } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const fresh = async () => {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "shop", name: "示例商城" });
  await enableDefinitions(app, "shop");
  await writePage(app, "shop", "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
  return app;
};

describe("提名的结果：不等人确认，也不因为等不到 AI 搁下", () => {
  it("没等到 AI 的写作不算没写成；真的两次没写成才先放下，材料更新后再写", async () => {
    const app = await fresh();
    const { id } = await distill.nominate(app, { userId: "owner", origin: "sweep", space: "shop", kind: "knowledge", conclusion: "退款原路返回" });
    const fail = async (error: string) => {
      const w = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "shop", title: "写退款", input: { distill: [id], brief: { slug: "refund" } } });
      await run(app.db, "update distill_nominations set write_run = ?, note = 'page:refund' where id = ?", w.id, id);
      await run(app.db, "update runs set status = 'failed', error = ? where id = ?", error, w.id);
      await distill.settleWrites(app);
      return (await one<{ status: string; tries: number; write_run: string | null; note: string }>(app.db, "select status, tries, write_run, note from distill_nominations where id = ?", id))!;
    };
    for (const error of ["等待 AI 超时：写作 的 AI 范围内没有可用后端：示例", noMemberAI("codex：本人额度紧张（额度已用完）").message, noMemberAI("成员没登录 Codex").message]) expect(await fail(error)).toMatchObject({ status: "pending", tries: 0, write_run: null, note: expect.stringMatching(/^later:refund\n/) });
    expect(await fail("写作结束但没有提交页面 refund")).toMatchObject({ status: "pending", tries: 1 });
    expect(await fail("写作结束但没有提交页面 refund")).toMatchObject({ status: "insufficient", tries: 2, note: "页面 refund 两次都没有写成，引用的材料有更新时再写" });
  });

  it("本人可以把提名改到别的空间、否掉，或说已经在某一页了", async () => {
    const app = await fresh();
    const add = async (conclusion: string) => (await distill.nominate(app, { userId: "owner", origin: "sweep", space: "shop", kind: "knowledge", conclusion, target: "page:about", detail: "补一段说明" })).id;
    const id = await add("退款原路返回");
    await expect(() => decideNomination(app, id, { status: "merged", page: "nope" })).rejects.toThrow("没有页面 nope");
    expect(await decideNomination(app, id, { status: "pending", space: "personal" }))
      .toMatchObject({ status: "pending", space_id: "personal", target: null, detail: expect.stringContaining("（原来要改 page:shop/about。") });
    const there = await add("关于页写明退款规则");
    expect(await decideNomination(app, there, { status: "merged", page: "about" })).toMatchObject({ status: "merged", result: '["page:shop/about"]', target: "page:shop/about", written_at: expect.any(String) });
    await expect(() => decideNomination(app, there, { status: "rejected" })).rejects.toThrow("已经有结论了");
  });

  it("口径条目的“待确认”读得出来：数据页、写作任务和精读都看得到，定下来就没有了", async () => {
    const app = await fresh();
    const path = "数据/口径/埋点/退款提交.md";
    const write = async (extra: string) => writeWorkFile(app, { spaceId: "shop", path, base: await workBase(app, "shop", path), text: `# 退款提交\n\n- 系统：埋点\n- 别名：refund_submit\n- 最近确认：2026-12-20\n\n## 是什么\n用户点提交时上报。\n${extra}\n## 依据\n- 说明文档\n` });
    await write("\n## 待确认\n- 按点击还是按成功算：报表写前者，字段说明写后者。\n  看到上报代码就能定。\n- 是否含测试账号\n");
    const points = ["按点击还是按成功算：报表写前者，字段说明写后者。", "是否含测试账号"];
    expect((await listDefinitions(app, ["shop"], "owner")).map(d => d.unsettled)).toEqual([points]);
    expect((await definitionsNamed(app, "shop", "refund_submit 的口径", "owner"))[0].unsettled).toEqual(points);
    expect((await unsettledDefinitions(app, ["shop"], "owner")).map(d => d.uri)).toEqual(["work/数据/口径/埋点/退款提交.md"]);
    expect(await unsettledDefinitions(app, [], "owner")).toEqual([]);
    const { id } = await distill.nominate(app, { userId: "owner", origin: "queries", space: "shop", kind: "data", object: "refund_submit", conclusion: "退款提交按成功算" });
    expect(await dataTask(app, "shop", await rowsOf(app, [id]), "owner")).toContain(`；待确认：${points.join("；")}`);
    await write("");
    expect(await unsettledDefinitions(app, null, "owner")).toEqual([]);
    expect((await listDefinitions(app, ["shop"], "owner"))[0].unsettled).toEqual([]);
  });
});
