import { describe, expect, it } from "vitest";
import { all, run } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { insightRecords } from "../../../src/loops/insights/insights.ts";
import { learningDigest, learningDigestDue } from "../../../src/loops/insights/learning-digest.ts";
import { testApp } from "../../helpers.ts";

const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

describe("学到了什么", () => {
  it("sends nothing when nothing changed, then one notice with counts, the lines that matter and links", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城" });
    expect(await learningDigestDue(app)).toBeNull();

    const at = ago(2);
    const nom = (id: string, kind: string, status: string, conclusion: string, result: string[] = []) =>
      run(app.db, `insert into distill_nominations(id, kind, conclusion, why, space_id, origin_space, refs, existing, status, note, origin, result, created_at, updated_at)
        values(?,?,?,'','shop','shop','[]','{}',?,'','sweep',?,?,?)`, id, kind, conclusion, status, JSON.stringify(result), at, at);
    await nom("dn1", "method", "written", "退款失败先查售后后台的单据状态", ["skill:refund-diagnosis"]);
    await nom("dn2", "experience", "merged", "退款需要先核对售后单", ["mem:m1"]);
    for (let i = 0; i < 9; i++) await nom(`dd${i}`, "data", "written", `退款表第 ${i} 个字段的口径`, [`src:s${i}`]);
    await nom("dn3", "knowledge", "pending", "退款单状态的含义");
    await nom("dn4", "case", "owner", "私聊里的一次排查");
    await remember(app, { spaceId: "shop", kind: "experience", subject: "退款排查先看售后单", content: "退款失败时先看售后单状态，再看支付回调。", sourceRefs: [] });
    await writePage(app, "shop", "cases/refund-stuck", { meta: { title: "退款卡在提交页" }, body: "正文" }, { actor: "agent" });
    await run(app.db, "insert into asks(id, user_id, kind, question, options, status, context, created_at) values('ask1', 'owner', 'choice', '技能改了', '[]', 'pending', ?, ?)",
      JSON.stringify({ handler: "behavior-change", title: "技能「refund-diagnosis」更新了", notes: [{ effect: "以前先要单号 → 现在先查售后单状态" }] }), at);

    const d = (await learningDigest(app, ago(24)))!;
    expect(d.counts).toMatchObject({ written: 11, changes: 1, pages: 1 });
    expect(d.body).toContain("查法：退款失败先查售后后台的单据状态 → [refund-diagnosis](#/agents?tab=skills&name=refund-diagnosis)");
    expect(d.body).toContain("数据口径写成或并入 9 条");
    expect(d.body).not.toContain("退款表第 3 个字段");
    expect(d.body).toContain("还在等写的：知识点 1");
    expect(d.body).toContain("[技能「refund-diagnosis」更新了](#/ui/ask1)：以前先要单号 → 现在先查售后单状态");
    expect(d.body).toContain("[退款卡在提交页](#/wiki/shop/cases/refund-stuck)");
    expect(d.body).not.toContain("等你看");
    expect(d.title).toContain("改了 1 处做法");

    const n = (await learningDigestDue(app))!;
    expect(n).toBeTruthy();
    // The next morning covers only what came after.
    expect(await learningDigestDue(app)).toBeNull();
    expect(await all(app.db, "select id from notifications where title like 'omem 学到了什么%'")).toHaveLength(1);
  });
});

it("主人关闭查看成员个人空间后，早报不再列出该空间的页面、记忆和提名", async ({ onTestFinished }) => {
  const app = await testApp();
  onTestFinished(() => app.db.close());
  const member = await createUser(app, { id: "reader", name: "小林" });
  const hidden = personalSpaceId(member.id);
  const at = ago(1);
  for (const [id, space] of [["shared", "personal"], ["hidden", hidden]]) {
    await run(app.db, "insert into memories(id,space_id,kind,content,created_by,created_at,updated_at) values(?,?,'fact',?,'agent',?,?)", id, space, id, at, at);
    await writePage(app, space, id, { meta: { title: id }, body: "示例" }, { actor: "agent" });
    await run(app.db, "insert into distill_nominations(id,kind,conclusion,why,space_id,origin_space,status,origin,created_at,updated_at) values(?,'knowledge',?,'',?,?,'written','sweep',?,?)", id, id, space, space, at, at);
  }
  await run(app.db, "insert into distill_nominations(id,kind,conclusion,space_id,origin_space,status,origin,created_at,updated_at) values('moved','knowledge','hidden-origin','personal',?,'written','sweep',?,?)", hidden, at, at);
  await run(app.db, "insert into runs(id,user_id,kind,created_at,space_id,scope,status) values('mixed',?,'ask',?,'personal',?,'done')", member.id, at, JSON.stringify(["personal", hidden]));
  await run(app.db, "insert into asks(id,user_id,kind,context,created_at) values('edit','owner','choice',?,?)",
    JSON.stringify({ handler: "behavior-change", title: "hidden-change", change: { runIds: ["mixed"] } }), at);
  await run(app.db, "insert into reply_outcomes(run_id,at,due_at,swept_at) values('mixed',?,?,?)", at, at, at);
  const digest = () => learningDigest(app, ago(24), ago(-1));
  expect((await digest())?.counts).toMatchObject({ changes: 1, swept: 1, pages: 2, memories: 2, nominated: 3, written: 3 });
  app.config.members.ownerSeesPersonal = false;
  const limited = await digest();
  expect(limited?.counts).toMatchObject({ changes: 0, swept: 0, pages: 1, memories: 1, nominated: 1, written: 1 });
  expect(limited?.body).toContain("shared");
  expect(limited?.body).not.toContain("hidden");
  expect((await insightRecords(app, "owner", {}, "distill:nominated")).records.map(r => r.id)).toEqual(["shared"]);
});
